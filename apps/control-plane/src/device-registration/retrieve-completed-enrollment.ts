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

interface RecoveryCompletedAttemptRow extends QueryResultRow {
  readonly enrollment_attempt_id: string;
  readonly id: string;
  readonly is_recovery_unexpired: boolean;
  readonly resulting_credential_id: string;
  readonly resulting_device_id: string;
}

interface ActiveDeviceBindingLockRow extends QueryResultRow {
  readonly locked: boolean;
}

interface RecoveryCredentialRow extends QueryResultRow {
  readonly secret_verifier: Buffer | null;
  readonly state: string;
  readonly verifier_key_id: string | null;
}

interface RecoveryVerifierRetirementRow extends QueryResultRow {
  readonly id: string;
}

interface RecoveryConfirmationAuditRow extends QueryResultRow {
  readonly id: string;
}

export const expiredRevokedCredentialVerifierRetired = Symbol(
  "expired revoked credential verifier retired",
);

export async function retrieveCompletedEnrollment(
  database: SqlQueryable,
  record: RegistrationRecordRow,
  input: InitialDeviceEnrollmentInput,
  dependencies: EnrollmentOperationDependencies,
): Promise<InitialDeviceEnrollmentResult | typeof expiredRevokedCredentialVerifierRetired> {
  const completedAttemptResult = await database.query<RecoveryCompletedAttemptRow>(
    `SELECT
     attempt.id,
     attempt.enrollment_attempt_id,
     attempt.resulting_device_id,
     attempt.resulting_credential_id,
     attempt.recovery_expires_at > clock_timestamp() AS is_recovery_unexpired
   FROM remoteops.completed_registration_attempts AS attempt
   WHERE attempt.organization_id = $1
     AND attempt.registration_record_id = $2`,
    [record.organization_id, record.id],
  );
  const completedAttempt = completedAttemptResult.rows[0];
  if (
    completedAttempt === undefined ||
    completedAttempt.enrollment_attempt_id !== input.enrollmentAttemptId
  ) {
    throw denied();
  }

  const activeBindingLockResult = await database.query<ActiveDeviceBindingLockRow>(
    `SELECT remoteops.lock_active_device_binding($1, $2, $3) AS locked`,
    [record.organization_id, completedAttempt.resulting_device_id, record.intended_asset_id],
  );
  if (activeBindingLockResult.rows[0]?.locked !== true) {
    throw denied();
  }

  const credentialResult = await database.query<RecoveryCredentialRow>(
    `SELECT
     credential.state,
     credential.secret_verifier,
     credential.verifier_key_id
   FROM remoteops.device_credentials AS credential
   WHERE credential.id = $1
     AND credential.device_id = $2
   FOR UPDATE`,
    [completedAttempt.resulting_credential_id, completedAttempt.resulting_device_id],
  );
  const credential = credentialResult.rows[0];
  const credentialVerifier = Buffer.from(credential?.secret_verifier ?? Buffer.alloc(32));
  const dummyCredentialVerifier = Buffer.alloc(32);
  const credentialHasCurrentRetainedVerifier =
    credential !== undefined &&
    credential.secret_verifier !== null &&
    credential.verifier_key_id === dependencies.verifier.keyId;
  let deviceCredentialMatches: boolean;
  try {
    deviceCredentialMatches = dependencies.verifier.verifyDeviceCredentialVerifier(
      completedAttempt.resulting_credential_id,
      input.deviceCredentialSecret,
      credentialHasCurrentRetainedVerifier ? credentialVerifier : dummyCredentialVerifier,
    );
  } finally {
    wipeVerifier(credentialVerifier);
    wipeVerifier(dummyCredentialVerifier);
    if (credential !== undefined && credential.secret_verifier !== null) {
      wipeVerifier(credential.secret_verifier);
    }
  }
  if (!credentialHasCurrentRetainedVerifier || !deviceCredentialMatches) {
    throw denied();
  }

  if (!completedAttempt.is_recovery_unexpired) {
    const verifierRetirementResult = await database.query<RecoveryVerifierRetirementRow>(
      `UPDATE remoteops.device_credentials AS credential
     SET secret_verifier = NULL,
         verifier_key_id = NULL,
         verifier_retired_at = clock_timestamp()
     WHERE credential.id = $1
       AND credential.device_id = $2
       AND credential.state = 'revoked'
       AND credential.secret_verifier IS NOT NULL
       AND credential.verifier_key_id IS NOT NULL
       AND credential.verifier_retired_at IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM remoteops.completed_registration_attempts AS associated_attempt
         WHERE associated_attempt.resulting_credential_id = credential.id
           AND associated_attempt.recovery_expires_at > clock_timestamp()
       )
     RETURNING credential.id`,
      [completedAttempt.resulting_credential_id, completedAttempt.resulting_device_id],
    );
    if (verifierRetirementResult.rows[0] !== undefined) {
      return expiredRevokedCredentialVerifierRetired;
    }
    throw denied();
  }

  if (credential.state !== "active") {
    throw denied();
  }

  const recoveryConfirmationAuditResult = await database.query<RecoveryConfirmationAuditRow>(
    `SELECT audit.id
   FROM remoteops.device_lifecycle_audit_events AS audit
   WHERE audit.organization_id = $1
     AND audit.completed_registration_attempt_id = $2
     AND audit.event_type = 'idempotent-recovery-confirmed'`,
    [record.organization_id, completedAttempt.id],
  );
  if (recoveryConfirmationAuditResult.rows[0] === undefined) {
    const recoveryConfirmationAuditEventId = dependencies.uuidFactory();
    const recoveryConfirmationCorrelationId = dependencies.uuidFactory();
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
     VALUES ($1, $2, 'device', 'idempotent-recovery-confirmed', 'succeeded', 'none', $3, $4, $5, $6, $7)`,
      [
        recoveryConfirmationAuditEventId,
        record.organization_id,
        record.id,
        completedAttempt.resulting_device_id,
        completedAttempt.resulting_credential_id,
        completedAttempt.id,
        recoveryConfirmationCorrelationId,
      ],
    );
  }

  return {
    credentialId: completedAttempt.resulting_credential_id,
    deviceId: completedAttempt.resulting_device_id,
  };
}
