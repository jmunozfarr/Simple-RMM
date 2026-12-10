import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import type { CanonicalUuid, HighEntropySecret } from "../device-registration/validation.js";
import type { createDeviceRegistrationVerifier } from "../device-registration/verifier.js";

// Device credential authentication shared by every device-facing route
// (ADR-005). Moved unchanged from the heartbeat and health services.

const canonicalUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type DeviceCredentialVerifier = Pick<
  ReturnType<typeof createDeviceRegistrationVerifier>,
  "keyId" | "verifyDeviceCredentialVerifier" | "verifyUnknownDeviceCredentialId"
>;

export interface DeviceCredentialInput {
  readonly credentialId: CanonicalUuid;
  readonly secret: HighEntropySecret;
}

interface CandidateContextRow extends QueryResultRow {
  readonly asset_id: unknown;
  readonly binding_id: unknown;
  readonly device_id: unknown;
  readonly organization_id: unknown;
}

export interface AuthenticatedDeviceContext {
  readonly assetId: string;
  readonly bindingId: string;
  readonly deviceId: string;
  readonly organizationId: string;
}

interface LockedContextRow extends QueryResultRow {
  readonly locked: unknown;
}

interface CredentialVerifierRow extends QueryResultRow {
  readonly secret_verifier: unknown;
  readonly verifier_key_id: unknown;
}

function isCanonicalUuid(value: unknown): value is string {
  return typeof value === "string" && canonicalUuidPattern.test(value);
}

function contextFromRow(row: CandidateContextRow): AuthenticatedDeviceContext | undefined {
  if (
    !isCanonicalUuid(row.organization_id) ||
    !isCanonicalUuid(row.device_id) ||
    !isCanonicalUuid(row.asset_id) ||
    !isCanonicalUuid(row.binding_id)
  ) {
    return undefined;
  }

  return {
    assetId: row.asset_id,
    bindingId: row.binding_id,
    deviceId: row.device_id,
    organizationId: row.organization_id,
  };
}

function denyWithDummyVerification(
  verifier: DeviceCredentialVerifier,
  credentialId: CanonicalUuid,
  secret: HighEntropySecret,
): undefined {
  verifier.verifyUnknownDeviceCredentialId(credentialId, secret);
  return undefined;
}

function verifyCredentialRow(
  row: CredentialVerifierRow,
  hasExactlyOneRow: boolean,
  verifier: DeviceCredentialVerifier,
  input: DeviceCredentialInput,
): boolean {
  const databaseVerifier = row.secret_verifier;
  let localVerifier: Buffer | undefined;
  let normalizedExpectedVerifier: Buffer | undefined;

  try {
    if (databaseVerifier instanceof Uint8Array) {
      localVerifier = Buffer.from(databaseVerifier);
    }

    const expectedVerifierIsValid = localVerifier?.byteLength === 32;
    normalizedExpectedVerifier = expectedVerifierIsValid ? localVerifier : Buffer.alloc(32);

    const verified = verifier.verifyDeviceCredentialVerifier(
      input.credentialId,
      input.secret,
      normalizedExpectedVerifier,
    );
    const usesActiveVerifierKey =
      typeof row.verifier_key_id === "string" && row.verifier_key_id === verifier.keyId;

    return hasExactlyOneRow && expectedVerifierIsValid && usesActiveVerifierKey && verified;
  } finally {
    normalizedExpectedVerifier?.fill(0);
    if (localVerifier !== normalizedExpectedVerifier) {
      localVerifier?.fill(0);
    }
    if (databaseVerifier instanceof Uint8Array) {
      databaseVerifier.fill(0);
    }
  }
}

/**
 * Authenticates a device credential inside the caller's transaction. It finds
 * the device's active binding, locks that context for the rest of the
 * transaction, and verifies the secret against the stored verifier. Failures
 * before the verifier check still perform a dummy verification, so timing does
 * not reveal which step failed. The caller keeps ownership of the secret.
 */
export async function authenticateDeviceCredential(
  client: SqlQueryable,
  verifier: DeviceCredentialVerifier,
  input: DeviceCredentialInput,
): Promise<AuthenticatedDeviceContext | undefined> {
  const candidateResult = await client.query<CandidateContextRow>(
    `SELECT device.organization_id AS organization_id,
                device.id AS device_id,
                binding.asset_id AS asset_id,
                binding.id AS binding_id
         FROM remoteops.device_credentials AS credential
         JOIN remoteops.devices AS device ON device.id = credential.device_id
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
          AND binding.ended_at IS NULL
         JOIN remoteops.assets AS asset
           ON asset.organization_id = device.organization_id
          AND asset.id = binding.asset_id
          AND asset.is_active = true
         WHERE credential.id = $1
           AND device.state = 'active'`,
    [input.credentialId],
  );
  const candidateRow =
    candidateResult.rowCount === 1 && candidateResult.rows.length === 1
      ? candidateResult.rows[0]
      : undefined;
  const context = candidateRow === undefined ? undefined : contextFromRow(candidateRow);

  if (context === undefined) {
    return denyWithDummyVerification(verifier, input.credentialId, input.secret);
  }

  const lockResult = await client.query<LockedContextRow>(
    "SELECT remoteops.lock_active_heartbeat_context($1, $2, $3, $4, $5) AS locked",
    [
      context.organizationId,
      context.deviceId,
      context.assetId,
      context.bindingId,
      input.credentialId,
    ],
  );
  const contextIsLocked =
    lockResult.rowCount === 1 &&
    lockResult.rows.length === 1 &&
    lockResult.rows[0]?.locked === true;

  if (!contextIsLocked) {
    return denyWithDummyVerification(verifier, input.credentialId, input.secret);
  }

  const credentialResult = await client.query<CredentialVerifierRow>(
    `SELECT credential.verifier_key_id AS verifier_key_id,
                credential.secret_verifier AS secret_verifier
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2
           AND credential.state = 'active'
           AND credential.verifier_retired_at IS NULL`,
    [input.credentialId, context.deviceId],
  );
  const credentialRow = credentialResult.rows[0];

  if (credentialRow === undefined) {
    return denyWithDummyVerification(verifier, input.credentialId, input.secret);
  }

  const isVerified = verifyCredentialRow(
    credentialRow,
    credentialResult.rowCount === 1 && credentialResult.rows.length === 1,
    verifier,
    input,
  );
  if (!isVerified) {
    return undefined;
  }

  return context;
}
