import { requireDeviceAllowance, type TokenBucketLimiter } from "../device-ingress/rate-limit.js";
import type { TransactionRunner } from "../device-registration/service.js";
import { disposeHighEntropySecret } from "../device-registration/validation.js";
import {
  authenticateDeviceCredential,
  type DeviceCredentialInput,
  type DeviceCredentialVerifier,
} from "../device-authentication/credential-context.js";

interface DeviceHeartbeatDependencies {
  // ADR-009: spent after the credential is verified. The server always sets it.
  readonly deviceRateLimiter?: TokenBucketLimiter;
  readonly transactionRunner: TransactionRunner;
  readonly uuidFactory: () => string;
  readonly verifier: DeviceCredentialVerifier;
}

type DeviceHeartbeatInput = DeviceCredentialInput;

interface DeviceHeartbeatService {
  record(input: DeviceHeartbeatInput): Promise<boolean>;
}

function createDeviceHeartbeatService(
  dependencies: DeviceHeartbeatDependencies,
): DeviceHeartbeatService {
  return {
    async record(input: DeviceHeartbeatInput): Promise<boolean> {
      try {
        const result = await dependencies.transactionRunner.run(async (client) => {
          const context = await authenticateDeviceCredential(client, dependencies.verifier, input);
          if (context === undefined) {
            return false;
          }
          requireDeviceAllowance(dependencies.deviceRateLimiter, context.deviceId);

          const receiptId = dependencies.uuidFactory();
          const receiptResult = await client.query(
            `INSERT INTO remoteops.device_heartbeat_receipts (id,
               organization_id,
               device_id,
               asset_id,
               device_asset_binding_id,
               credential_id)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              receiptId,
              context.organizationId,
              context.deviceId,
              context.assetId,
              context.bindingId,
              input.credentialId,
            ],
          );
          if (receiptResult.rowCount !== 1) {
            throw new Error("heartbeat receipt insertion failed");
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

export default createDeviceHeartbeatService;
