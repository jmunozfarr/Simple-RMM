import type { QueryResultRow } from "pg";

import type { AuthorizationScope } from "../tenant-authorization/policy.js";
import {
  createGeneratedRegistrationMaterialSecret,
  encodeRegistrationMaterialSecret,
  type DeviceRegistrationVerifier,
} from "./registration-material.js";
import type { TransactionRunner } from "./transaction-runner.js";
import { disposeHighEntropySecret, type HighEntropySecret } from "./validation.js";

export class CredentialRecoveryAuthorizationConflictError extends Error {
  constructor() {
    super("credential recovery authorization conflict");
    this.name = "CredentialRecoveryAuthorizationConflictError";
  }
}

export interface CredentialRecoveryAuthorizationInput {
  readonly credentialId: string;
  readonly deviceId: string;
  readonly expiresAt: string;
  readonly organizationId: string;
}

export interface CredentialRecoveryAuthorizationResult {
  readonly materialSecret: string;
  readonly materialSelector: string;
}

export interface CredentialRecoveryAuthorizationDependencies {
  readonly materialSecretFactory?: () => HighEntropySecret;
  readonly transactionRunner: TransactionRunner;
  readonly uuidFactory: () => string;
  readonly verifier: DeviceRegistrationVerifier;
}

interface CredentialRecoveryActiveBindingRow extends QueryResultRow {
  readonly asset_id: string;
}

interface CredentialRecoveryBindingLockRow extends QueryResultRow {
  readonly locked: boolean;
}

interface CredentialRecoveryPredecessorRow extends QueryResultRow {
  readonly state: string;
}

interface CredentialRecoveryAuthorizationRecordRow extends QueryResultRow {
  readonly id: string | null;
  readonly is_expired: boolean;
}

interface CredentialRecoveryDeniedAuditRow extends QueryResultRow {
  readonly id: string;
}

const committedCredentialRecoveryAuthorizationConflict = Symbol(
  "committed credential recovery authorization conflict",
);

export function createCredentialRecoveryAuthorizationService(
  dependencies: CredentialRecoveryAuthorizationDependencies,
): {
  authorize(
    scope: AuthorizationScope,
    input: CredentialRecoveryAuthorizationInput,
  ): Promise<CredentialRecoveryAuthorizationResult | undefined>;
} {
  const materialSecretFactory =
    dependencies.materialSecretFactory ?? createGeneratedRegistrationMaterialSecret;

  return {
    async authorize(
      scope: AuthorizationScope,
      input: CredentialRecoveryAuthorizationInput,
    ): Promise<CredentialRecoveryAuthorizationResult | undefined> {
      const authorization = await dependencies.transactionRunner.run<
        | CredentialRecoveryAuthorizationResult
        | undefined
        | typeof committedCredentialRecoveryAuthorizationConflict
      >(async (database) => {
        const activeBindingResult = await database.query<CredentialRecoveryActiveBindingRow>(
          `SELECT binding.asset_id
           FROM remoteops.devices AS device
           JOIN remoteops.device_asset_bindings AS binding
             ON binding.organization_id = device.organization_id
            AND binding.device_id = device.id
            AND binding.ended_at IS NULL
           JOIN remoteops.assets AS asset
             ON asset.organization_id = binding.organization_id
            AND asset.id = binding.asset_id
            AND asset.is_active = true
           WHERE device.organization_id = $1
             AND device.id = $2
             AND device.state = 'active'
             AND EXISTS (
               SELECT 1
               FROM remoteops.organization_memberships AS membership
               WHERE membership.organization_id = device.organization_id
                 AND membership.user_id = $3
                 AND membership.role = ANY($4::text[])
             )`,
          [input.organizationId, input.deviceId, scope.principalId, [...scope.allowedRoles]],
        );
        const activeBinding = activeBindingResult.rows[0];
        if (activeBinding === undefined) {
          return undefined;
        }

        const bindingLockResult = await database.query<CredentialRecoveryBindingLockRow>(
          `SELECT remoteops.lock_active_device_binding($1, $2, $3) AS locked`,
          [input.organizationId, input.deviceId, activeBinding.asset_id],
        );
        if (bindingLockResult.rows[0]?.locked !== true) {
          return undefined;
        }

        const predecessorResult = await database.query<CredentialRecoveryPredecessorRow>(
          `SELECT credential.state
           FROM remoteops.device_credentials AS credential
           WHERE credential.id = $1
             AND credential.device_id = $2
           FOR UPDATE`,
          [input.credentialId, input.deviceId],
        );
        const predecessor = predecessorResult.rows[0];
        if (predecessor === undefined) {
          return undefined;
        }
        if (predecessor.state === "revoked") {
          const auditEventId = dependencies.uuidFactory();
          const correlationId = dependencies.uuidFactory();
          const deniedAudit = await database.query<CredentialRecoveryDeniedAuditRow>(
            `INSERT INTO remoteops.device_lifecycle_audit_events (
               id,
               organization_id,
               actor_kind,
               actor_user_id,
               event_type,
               outcome,
               reason_code,
               device_id,
               credential_id,
               correlation_id
             )
             SELECT
               $6,
               device.organization_id,
               'trusted-user',
               $4,
               'privileged-lifecycle-transition-denied',
               'denied',
               'precondition-failed',
               device.id,
               credential.id,
               $7
             FROM remoteops.device_credentials AS credential
             JOIN remoteops.devices AS device ON device.id = credential.device_id
             JOIN remoteops.device_asset_bindings AS binding
               ON binding.organization_id = device.organization_id
              AND binding.device_id = device.id
              AND binding.asset_id = $5
              AND binding.ended_at IS NULL
             JOIN remoteops.assets AS asset
               ON asset.organization_id = binding.organization_id
              AND asset.id = binding.asset_id
              AND asset.is_active = true
             WHERE credential.id = $1
               AND credential.device_id = $2
               AND credential.state = 'revoked'
               AND device.organization_id = $3
               AND device.id = $2
               AND device.state = 'active'
               AND EXISTS (
                 SELECT 1
                 FROM remoteops.organization_memberships AS membership
                 WHERE membership.organization_id = device.organization_id
                   AND membership.user_id = $4
                   AND membership.role = ANY($8::text[])
               )
             RETURNING id`,
            [
              input.credentialId,
              input.deviceId,
              input.organizationId,
              scope.principalId,
              activeBinding.asset_id,
              auditEventId,
              correlationId,
              [...scope.allowedRoles],
            ],
          );
          if (deniedAudit.rows[0] === undefined) {
            return undefined;
          }
          return committedCredentialRecoveryAuthorizationConflict;
        }
        if (predecessor.state !== "active") {
          return undefined;
        }

        const recordId = dependencies.uuidFactory();
        const materialSelector = dependencies.uuidFactory();
        const auditEventId = dependencies.uuidFactory();
        const correlationId = dependencies.uuidFactory();
        const materialSecret = materialSecretFactory();
        let materialVerifier: Buffer | undefined;

        try {
          const createdMaterialVerifier = dependencies.verifier.createRegistrationMaterialVerifier(
            materialSelector,
            materialSecret,
          );
          materialVerifier = createdMaterialVerifier;

          const authorized = await database.query<CredentialRecoveryAuthorizationRecordRow>(
            `WITH target_device AS (
               SELECT
                 device.organization_id,
                 device.id AS device_id,
                 binding.asset_id,
                 credential.id AS credential_id
               FROM remoteops.devices AS device
               JOIN remoteops.device_asset_bindings AS binding
                 ON binding.organization_id = device.organization_id
                AND binding.device_id = device.id
                AND binding.asset_id = $10
                AND binding.ended_at IS NULL
               JOIN remoteops.assets AS asset
                 ON asset.organization_id = binding.organization_id
                AND asset.id = binding.asset_id
                AND asset.is_active = true
               JOIN remoteops.device_credentials AS credential
                 ON credential.id = $9
                AND credential.device_id = device.id
                AND credential.state = 'active'
               WHERE device.organization_id = $7
                 AND device.id = $8
                 AND device.state = 'active'
                 AND EXISTS (
                   SELECT 1
                   FROM remoteops.organization_memberships AS membership
                   WHERE membership.organization_id = device.organization_id
                     AND membership.user_id = $6
                     AND membership.role = ANY($13::text[])
                 )
             ),
             request_expiry AS MATERIALIZED (
               SELECT $5::timestamptz > clock_timestamp() AS is_future
             ),
             recovery_record AS (
               INSERT INTO remoteops.device_registration_records (
                 id,
                 organization_id,
                 intended_asset_id,
                 operation,
                 target_device_id,
                 predecessor_credential_id,
                 material_selector,
                 material_verifier,
                 verifier_key_id,
                 issuing_user_id,
                 expires_at
               )
               SELECT
                 $1,
                 target_device.organization_id,
                 target_device.asset_id,
                 'credential-recovery',
                 target_device.device_id,
                 target_device.credential_id,
                 $2,
                 $3,
                 $4,
                 $6,
                 $5::timestamptz
               FROM target_device
               CROSS JOIN request_expiry
               WHERE request_expiry.is_future
               RETURNING id, organization_id, target_device_id, predecessor_credential_id
             ),
             recovery_audit AS (
               INSERT INTO remoteops.device_lifecycle_audit_events (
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
               SELECT
                 $11,
                 record.organization_id,
                 'trusted-user',
                 $6,
                 'credential-recovery-authorized',
                 'succeeded',
                 'none',
                 record.id,
                 record.target_device_id,
                 record.predecessor_credential_id,
                 $12
               FROM recovery_record AS record
               RETURNING registration_record_id, device_id, credential_id
             )
             SELECT record.id, false AS is_expired
             FROM recovery_record AS record
             JOIN recovery_audit AS audit
               ON audit.registration_record_id = record.id
              AND audit.device_id = record.target_device_id
              AND audit.credential_id = record.predecessor_credential_id
             UNION ALL
             SELECT NULL::uuid AS id, true AS is_expired
             FROM target_device
             CROSS JOIN request_expiry
             WHERE NOT request_expiry.is_future`,
            [
              recordId,
              materialSelector,
              materialVerifier,
              dependencies.verifier.keyId,
              input.expiresAt,
              scope.principalId,
              input.organizationId,
              input.deviceId,
              input.credentialId,
              activeBinding.asset_id,
              auditEventId,
              correlationId,
              [...scope.allowedRoles],
            ],
          );
          const authorizedRecord = authorized.rows[0];
          if (authorizedRecord === undefined) {
            return undefined;
          }
          if (authorizedRecord.is_expired) {
            throw new CredentialRecoveryAuthorizationConflictError();
          }
          if (authorizedRecord.id === null) {
            throw new Error("credential recovery authorization did not return a record");
          }

          return {
            materialSecret: encodeRegistrationMaterialSecret(materialSecret),
            materialSelector,
          };
        } finally {
          materialVerifier?.fill(0);
          disposeHighEntropySecret(materialSecret);
        }
      });
      if (authorization === committedCredentialRecoveryAuthorizationConflict) {
        throw new CredentialRecoveryAuthorizationConflictError();
      }
      return authorization;
    },
  };
}
