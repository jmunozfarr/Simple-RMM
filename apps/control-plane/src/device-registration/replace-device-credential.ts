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

interface RecoveryReplacementBindingLockRow extends QueryResultRow {
  readonly locked: boolean;
}

interface RecoveryReplacementPredecessorRow extends QueryResultRow {
  readonly state: string;
}

interface RecoveryReplacementMutationRow extends QueryResultRow {
  readonly id: string;
}

interface ConsumptionRow extends QueryResultRow {
  readonly consumed_at: Date;
}

interface CompletedAttemptRow extends QueryResultRow {
  readonly id: string;
}

export async function replaceDeviceCredential(
  database: SqlQueryable,
  record: RegistrationRecordRow,
  input: InitialDeviceEnrollmentInput,
  dependencies: EnrollmentOperationDependencies,
): Promise<InitialDeviceEnrollmentResult> {
  if (record.target_device_id === null || record.predecessor_credential_id === null) {
    throw denied();
  }

  const targetDeviceId = record.target_device_id;
  const predecessorCredentialId = record.predecessor_credential_id;
  const bindingLockResult = await database.query<RecoveryReplacementBindingLockRow>(
    `SELECT remoteops.lock_active_device_binding($1, $2, $3) AS locked`,
    [record.organization_id, targetDeviceId, record.intended_asset_id],
  );
  if (bindingLockResult.rows[0]?.locked !== true) {
    throw denied();
  }

  const assetResult = await database.query<AssetRow>(
    `SELECT asset.id
   FROM remoteops.assets AS asset
   WHERE asset.organization_id = $1
     AND asset.id = $2
     AND asset.is_active = true`,
    [record.organization_id, record.intended_asset_id],
  );
  if (assetResult.rows[0] === undefined) {
    throw denied();
  }

  const predecessorResult = await database.query<RecoveryReplacementPredecessorRow>(
    `SELECT credential.state
   FROM remoteops.device_credentials AS credential
   WHERE credential.id = $1
     AND credential.device_id = $2
   FOR UPDATE`,
    [predecessorCredentialId, targetDeviceId],
  );
  if (predecessorResult.rows[0]?.state !== "active") {
    throw denied();
  }

  const successorCredentialId = dependencies.uuidFactory();
  const completedAttemptId = dependencies.uuidFactory();
  const completionCorrelationId = dependencies.uuidFactory();
  const revocationAuditEventId = dependencies.uuidFactory();
  const replacementAuditEventId = dependencies.uuidFactory();
  const successorVerifier = dependencies.verifier.createDeviceCredentialVerifier(
    successorCredentialId,
    input.deviceCredentialSecret,
  );

  try {
    const revokedPredecessor = await database.query<RecoveryReplacementMutationRow>(
      `UPDATE remoteops.device_credentials AS credential
     SET state = 'revoked',
         revoked_at = clock_timestamp(),
         revoked_by_user_id = $3
     WHERE credential.id = $1
       AND credential.device_id = $2
       AND credential.state = 'active'
     RETURNING credential.id`,
      [predecessorCredentialId, targetDeviceId, record.issuing_user_id],
    );
    if (revokedPredecessor.rows[0] === undefined) {
      throw denied();
    }

    const successorCredential = await database.query<RecoveryReplacementMutationRow>(
      `INSERT INTO remoteops.device_credentials (
       id,
       device_id,
       secret_verifier,
       verifier_key_id,
       state,
       predecessor_credential_id
     )
     VALUES ($1, $2, $3, $4, 'active', $5)
     RETURNING id`,
      [
        successorCredentialId,
        targetDeviceId,
        successorVerifier,
        dependencies.verifier.keyId,
        predecessorCredentialId,
      ],
    );
    if (successorCredential.rows[0] === undefined) {
      throw denied();
    }

    const consumptionResult = await database.query<ConsumptionRow>(
      `UPDATE remoteops.device_registration_records
     SET consumed_at = clock_timestamp()
     WHERE id = $1
       AND organization_id = $2
       AND consumed_at IS NULL
     RETURNING consumed_at`,
      [record.id, record.organization_id],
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
        targetDeviceId,
        successorCredentialId,
      ],
    );
    if (completedAttemptResult.rows[0] === undefined) {
      throw new Error("credential recovery completion did not return a row");
    }

    const revocationAudit = await database.query<RecoveryReplacementMutationRow>(
      `INSERT INTO remoteops.device_lifecycle_audit_events (
       id,
       organization_id,
       actor_kind,
       actor_user_id,
       event_type,
       outcome,
       reason_code,
       registration_record_id,
       device_id,
       credential_id,
       correlation_id
     )
     VALUES ($1, $2, 'trusted-user', $3, 'credential-revoked', 'succeeded', 'none', $4, $5, $6, $7)
     RETURNING id`,
      [
        revocationAuditEventId,
        record.organization_id,
        record.issuing_user_id,
        record.id,
        targetDeviceId,
        predecessorCredentialId,
        completionCorrelationId,
      ],
    );
    if (revocationAudit.rows[0] === undefined) {
      throw denied();
    }

    const replacementAudit = await database.query<RecoveryReplacementMutationRow>(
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
     VALUES ($1, $2, 'device', 'credential-replaced', 'succeeded', 'none', $3, $4, $5, $6)
     RETURNING id`,
      [
        replacementAuditEventId,
        record.organization_id,
        record.id,
        targetDeviceId,
        successorCredentialId,
        completionCorrelationId,
      ],
    );
    if (replacementAudit.rows[0] === undefined) {
      throw denied();
    }
  } finally {
    wipeVerifier(successorVerifier);
  }

  return { credentialId: successorCredentialId, deviceId: targetDeviceId };
}
