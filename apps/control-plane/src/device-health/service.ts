import { requireDeviceAllowance, type TokenBucketLimiter } from "../device-ingress/rate-limit.js";
import type { TransactionRunner } from "../device-registration/service.js";
import { disposeHighEntropySecret } from "../device-registration/validation.js";
import {
  authenticateDeviceCredential,
  type DeviceCredentialInput,
  type DeviceCredentialVerifier,
} from "../device-authentication/credential-context.js";

interface DeviceHealthDependencies {
  // ADR-009: spent after the credential is verified. The server always sets it.
  readonly deviceRateLimiter?: TokenBucketLimiter;
  readonly transactionRunner: TransactionRunner;
  readonly verifier: DeviceCredentialVerifier;
}

export type DeviceHealthCredentialInput = DeviceCredentialInput;

export interface DeviceHealthSnapshotInput {
  readonly schemaVersion: 1;
  readonly serviceState: "healthy" | "degraded" | "unhealthy";
}

export interface DeviceHealthService {
  record(
    credential: DeviceHealthCredentialInput,
    snapshot: DeviceHealthSnapshotInput,
  ): Promise<boolean>;
}

function createDeviceHealthService(dependencies: DeviceHealthDependencies): DeviceHealthService {
  return {
    async record(
      input: DeviceHealthCredentialInput,
      snapshot: DeviceHealthSnapshotInput,
    ): Promise<boolean> {
      try {
        const result = await dependencies.transactionRunner.run(async (client) => {
          const context = await authenticateDeviceCredential(client, dependencies.verifier, input);
          if (context === undefined) {
            return false;
          }
          requireDeviceAllowance(dependencies.deviceRateLimiter, context.deviceId);

          const upsertResult = await client.query(
            `INSERT INTO remoteops.device_health_snapshots (
               organization_id,
               device_id,
               asset_id,
               device_asset_binding_id,
               schema_version,
               service_state
             )
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (device_id) DO UPDATE
             SET asset_id = EXCLUDED.asset_id,
                 device_asset_binding_id = EXCLUDED.device_asset_binding_id,
                 schema_version = EXCLUDED.schema_version,
                 service_state = EXCLUDED.service_state,
                 received_at = clock_timestamp()`,
            [
              context.organizationId,
              context.deviceId,
              context.assetId,
              context.bindingId,
              snapshot.schemaVersion,
              snapshot.serviceState,
            ],
          );
          if (upsertResult.rowCount !== 1) {
            throw new Error("device health snapshot upsert failed");
          }

          return true;
        });

        return result;
      } finally {
        disposeHighEntropySecret(input.secret);
      }
    },
  };
}

export default createDeviceHealthService;
