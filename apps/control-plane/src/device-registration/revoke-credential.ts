import type { QueryResultRow } from "pg";

import type { AuthorizationScope } from "../tenant-authorization/policy.js";
import type { TransactionRunner } from "./transaction-runner.js";

export class CredentialRevocationConflictError extends Error {
  constructor() {
    super("credential revocation conflict");
    this.name = "CredentialRevocationConflictError";
  }
}

export interface CredentialRevocationDependencies {
  readonly transactionRunner: TransactionRunner;
  readonly uuidFactory: () => string;
}

interface RevocationActiveBindingRow extends QueryResultRow {
  readonly asset_id: string;
}

interface RevocationBindingLockRow extends QueryResultRow {
  readonly locked: boolean;
}

interface RevocationCredentialRow extends QueryResultRow {
  readonly state: string;
}

interface RevocationUpdateRow extends QueryResultRow {
  readonly id: string;
}

const committedCredentialRevocationConflict = Symbol("committed credential revocation conflict");

export function createCredentialRevocationService(dependencies: CredentialRevocationDependencies): {
  revoke(
    scope: AuthorizationScope,
    input: {
      readonly credentialId: string;
      readonly deviceId: string;
      readonly organizationId: string;
    },
  ): Promise<"revoked" | undefined>;
} {
  return {
    async revoke(
      scope: AuthorizationScope,
      input: {
        readonly credentialId: string;
        readonly deviceId: string;
        readonly organizationId: string;
      },
    ): Promise<"revoked" | undefined> {
      const revocation = await dependencies.transactionRunner.run<
        "revoked" | undefined | typeof committedCredentialRevocationConflict
      >(async (database) => {
        const activeBindingResult = await database.query<RevocationActiveBindingRow>(
          `SELECT binding.asset_id
           FROM remoteops.devices AS device
           JOIN remoteops.device_asset_bindings AS binding
             ON binding.organization_id = device.organization_id
            AND binding.device_id = device.id
            AND binding.ended_at IS NULL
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

        const bindingLockResult = await database.query<RevocationBindingLockRow>(
          `SELECT remoteops.lock_active_device_binding($1, $2, $3) AS locked`,
          [input.organizationId, input.deviceId, activeBinding.asset_id],
        );
        if (bindingLockResult.rows[0]?.locked !== true) {
          return undefined;
        }

        const credentialResult = await database.query<RevocationCredentialRow>(
          `SELECT credential.state
           FROM remoteops.device_credentials AS credential
           WHERE credential.id = $1
             AND credential.device_id = $2
           FOR UPDATE`,
          [input.credentialId, input.deviceId],
        );
        const credential = credentialResult.rows[0];
        if (credential === undefined) {
          return undefined;
        }
        if (credential.state === "revoked") {
          const auditEventId = dependencies.uuidFactory();
          const correlationId = dependencies.uuidFactory();
          const deniedAudit = await database.query<RevocationUpdateRow>(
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
          return committedCredentialRevocationConflict;
        }
        if (credential.state !== "active") {
          return undefined;
        }

        const auditEventId = dependencies.uuidFactory();
        const correlationId = dependencies.uuidFactory();
        const revokedCredential = await database.query<RevocationUpdateRow>(
          `WITH revoked_credential AS (
             UPDATE remoteops.device_credentials AS credential
             SET state = 'revoked',
                 revoked_at = clock_timestamp(),
                 revoked_by_user_id = $4
             FROM remoteops.devices AS device
             JOIN remoteops.device_asset_bindings AS binding
               ON binding.organization_id = device.organization_id
              AND binding.device_id = device.id
              AND binding.asset_id = $5
              AND binding.ended_at IS NULL
             WHERE credential.id = $1
               AND credential.device_id = $2
               AND credential.state = 'active'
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
             RETURNING credential.id, credential.device_id, device.organization_id
           ),
           revocation_audit AS (
             INSERT INTO remoteops.device_lifecycle_audit_events (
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
               credential.organization_id,
               'trusted-user',
               $4,
               'credential-revoked',
               'succeeded',
               'none',
               credential.device_id,
               credential.id,
               $7
             FROM revoked_credential AS credential
             RETURNING credential_id
           )
           SELECT credential.id
           FROM revoked_credential AS credential
           JOIN revocation_audit AS audit ON audit.credential_id = credential.id`,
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
        if (revokedCredential.rows[0] === undefined) {
          return undefined;
        }

        return "revoked";
      });
      if (revocation === committedCredentialRevocationConflict) {
        throw new CredentialRevocationConflictError();
      }
      return revocation;
    },
  };
}
