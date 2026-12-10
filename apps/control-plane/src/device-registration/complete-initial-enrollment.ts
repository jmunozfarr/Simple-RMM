import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import {
  denied,
  wipeVerifier,
  type EnrollmentOperationDependencies,
  type InitialDeviceEnrollmentInput,
  type InitialDeviceEnrollmentResult,
  type RegistrationRecordRow,
} from "./enrollment-types.js";

interface AssetRow extends QueryResultRow {
  readonly id: string;
}

interface ConsumptionRow extends QueryResultRow {
  readonly consumed_at: Date;
}

interface CompletedAttemptRow extends QueryResultRow {
  readonly id: string;
}

export async function completeInitialEnrollment(
  database: SqlQueryable,
  record: RegistrationRecordRow,
  input: InitialDeviceEnrollmentInput,
  dependencies: EnrollmentOperationDependencies,
): Promise<InitialDeviceEnrollmentResult> {
  const assetResult = await database.query<AssetRow>(
    `SELECT asset.id
   FROM remoteops.assets AS asset
   WHERE asset.organization_id = $1
     AND asset.id = $2
     AND asset.is_active = true
   FOR UPDATE`,
    [record.organization_id, record.intended_asset_id],
  );
  if (assetResult.rows[0] === undefined) {
    throw denied();
  }

  const deviceId = dependencies.uuidFactory();
  const bindingId = dependencies.uuidFactory();
  const credentialId = dependencies.uuidFactory();
  const completedAttemptId = dependencies.uuidFactory();
  const correlationId = dependencies.uuidFactory();
  const completionAuditEventId = dependencies.uuidFactory();
  const credentialAuditEventId = dependencies.uuidFactory();
  const credentialVerifier = dependencies.verifier.createDeviceCredentialVerifier(
    credentialId,
    input.deviceCredentialSecret,
  );

  try {
    await database.query(
      `INSERT INTO remoteops.devices (id, organization_id, state)
     VALUES ($1, $2, 'active')`,
      [deviceId, record.organization_id],
    );
    await database.query(
      `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
     VALUES ($1, $2, $3, $4)`,
      [bindingId, record.organization_id, deviceId, record.intended_asset_id],
    );
    await database.query(
      `INSERT INTO remoteops.device_credentials (
       id,
       device_id,
       secret_verifier,
       verifier_key_id,
       state,
       predecessor_credential_id
     )
     VALUES ($1, $2, $3, $4, 'active', NULL)`,
      [credentialId, deviceId, credentialVerifier, dependencies.verifier.keyId],
    );
  } finally {
    wipeVerifier(credentialVerifier);
  }

  const consumptionResult = await database.query<ConsumptionRow>(
    `UPDATE remoteops.device_registration_records
   SET consumed_at = clock_timestamp()
   WHERE id = $1
     AND consumed_at IS NULL
   RETURNING consumed_at`,
    [record.id],
  );
  if (consumptionResult.rows[0] === undefined) {
    throw denied();
  }

  const completedAttemptResult = await database.query<CompletedAttemptRow>(
    `WITH completion AS (SELECT clock_timestamp() AS completed_at)
   INSERT INTO remoteops.completed_registration_attempts (
     id,
     organization_id,
     registration_record_id,
     enrollment_attempt_id,
     resulting_device_id,
     resulting_credential_id,
     completed_at,
     recovery_expires_at
   )
   SELECT $1, $2, $3, $4, $5, $6, completion.completed_at, completion.completed_at + INTERVAL '7 days'
   FROM completion
   RETURNING id`,
    [
      completedAttemptId,
      record.organization_id,
      record.id,
      input.enrollmentAttemptId,
      deviceId,
      credentialId,
    ],
  );
  if (completedAttemptResult.rows[0] === undefined) {
    throw new Error("initial enrollment completion did not return a row");
  }

  await database.query(
    `INSERT INTO remoteops.device_lifecycle_audit_events (
     id,
     organization_id,
     actor_kind,
     event_type,
     outcome,
     reason_code,
     registration_record_id,
     device_id,
     credential_id,
     completed_registration_attempt_id,
     correlation_id
   )
   VALUES ($1, $2, 'device', 'initial-enrollment-completed', 'succeeded', 'none', $3, $4, $5, $6, $7)`,
    [
      completionAuditEventId,
      record.organization_id,
      record.id,
      deviceId,
      credentialId,
      completedAttemptId,
      correlationId,
    ],
  );
  await database.query(
    `INSERT INTO remoteops.device_lifecycle_audit_events (
     id,
     organization_id,
     actor_kind,
     event_type,
     outcome,
     reason_code,
     registration_record_id,
     device_id,
     credential_id,
     correlation_id
   )
   VALUES ($1, $2, 'system', 'credential-issued', 'succeeded', 'none', $3, $4, $5, $6)`,
    [
      credentialAuditEventId,
      record.organization_id,
      record.id,
      deviceId,
      credentialId,
      correlationId,
    ],
  );

  return { credentialId, deviceId };
}
