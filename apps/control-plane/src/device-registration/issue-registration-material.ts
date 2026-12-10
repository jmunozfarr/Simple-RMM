import type { QueryResultRow } from "pg";

import type { AuthorizationScope } from "../tenant-authorization/policy.js";
import {
  createGeneratedRegistrationMaterialSecret,
  encodeRegistrationMaterialSecret,
  type DeviceRegistrationVerifier,
} from "./registration-material.js";
import type { TransactionRunner } from "./transaction-runner.js";
import { disposeHighEntropySecret, type HighEntropySecret } from "./validation.js";

export interface InitialRegistrationMaterialIssuanceInput {
  readonly assetId: string;
  readonly expiresAt: string;
  readonly organizationId: string;
}

export interface InitialRegistrationMaterialIssuanceResult {
  readonly materialSecret: string;
  readonly materialSelector: string;
}

export interface InitialRegistrationMaterialIssuanceDependencies {
  readonly materialSecretFactory?: () => HighEntropySecret;
  readonly transactionRunner: TransactionRunner;
  readonly uuidFactory: () => string;
  readonly verifier: DeviceRegistrationVerifier;
}

interface IssuedRegistrationRecordRow extends QueryResultRow {
  readonly id: string | null;
  readonly is_expired: boolean;
}

export class RegistrationMaterialIssuanceExpiryConflictError extends Error {
  constructor() {
    super("registration material expiration conflicts with issuance");
    this.name = "RegistrationMaterialIssuanceExpiryConflictError";
  }
}

export function createInitialRegistrationMaterialIssuanceService(
  dependencies: InitialRegistrationMaterialIssuanceDependencies,
): {
  issue(
    scope: AuthorizationScope,
    input: InitialRegistrationMaterialIssuanceInput,
  ): Promise<InitialRegistrationMaterialIssuanceResult | undefined>;
} {
  const materialSecretFactory =
    dependencies.materialSecretFactory ?? createGeneratedRegistrationMaterialSecret;

  return {
    async issue(
      scope: AuthorizationScope,
      input: InitialRegistrationMaterialIssuanceInput,
    ): Promise<InitialRegistrationMaterialIssuanceResult | undefined> {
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

        return await dependencies.transactionRunner.run(async (database) => {
          const issued = await database.query<IssuedRegistrationRecordRow>(
            `WITH target_asset AS (
               SELECT asset.organization_id
               FROM remoteops.assets AS asset
               WHERE asset.organization_id = $2
                 AND asset.id = $3
                 AND asset.is_active = true
                 AND EXISTS (
                   SELECT 1
                   FROM remoteops.organization_memberships AS membership
                   WHERE membership.organization_id = asset.organization_id
                     AND membership.user_id = $8
                     AND membership.role = ANY($11::text[])
                 )
             ),
             request_expiry AS MATERIALIZED (
               SELECT $7::timestamptz > clock_timestamp() AS is_future
             ),
             issued_record AS (
               INSERT INTO remoteops.device_registration_records (
                 id,
                 organization_id,
                 intended_asset_id,
                 operation,
                 material_selector,
                 material_verifier,
                 verifier_key_id,
                 issuing_user_id,
                 expires_at
               )
               SELECT $1, target_asset.organization_id, $3, 'initial-device-enrollment', $4, $5, $6, $8, $7::timestamptz
               FROM target_asset
               CROSS JOIN request_expiry
               WHERE request_expiry.is_future
               RETURNING id, organization_id
             ),
             issued_audit AS (
               INSERT INTO remoteops.device_lifecycle_audit_events (
                 id,
                 organization_id,
                 actor_kind,
                 actor_user_id,
                 event_type,
                 outcome,
                 reason_code,
                 registration_record_id,
                 correlation_id
               )
               SELECT $9, record.organization_id, 'trusted-user', $8, 'registration-material-issued', 'succeeded', 'none', record.id, $10
               FROM issued_record AS record
               RETURNING registration_record_id
             )
             SELECT record.id, false AS is_expired
             FROM issued_record AS record
             JOIN issued_audit AS audit ON audit.registration_record_id = record.id
             UNION ALL
             SELECT NULL::uuid AS id, true AS is_expired
             FROM target_asset
             CROSS JOIN request_expiry
             WHERE NOT request_expiry.is_future`,
            [
              recordId,
              input.organizationId,
              input.assetId,
              materialSelector,
              materialVerifier,
              dependencies.verifier.keyId,
              input.expiresAt,
              scope.principalId,
              auditEventId,
              correlationId,
              [...scope.allowedRoles],
            ],
          );

          const issuedRecord = issued.rows[0];
          if (issuedRecord === undefined) {
            return undefined;
          }
          if (issuedRecord.is_expired) {
            throw new RegistrationMaterialIssuanceExpiryConflictError();
          }
          if (issuedRecord.id === null) {
            throw new Error("registration material issuance did not return a record");
          }

          return {
            materialSecret: encodeRegistrationMaterialSecret(materialSecret),
            materialSelector,
          };
        });
      } finally {
        materialVerifier?.fill(0);
        disposeHighEntropySecret(materialSecret);
      }
    },
  };
}
