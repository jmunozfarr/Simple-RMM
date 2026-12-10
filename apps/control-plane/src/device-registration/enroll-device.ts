import { completeInitialEnrollment } from "./complete-initial-enrollment.js";
import {
  denied,
  wipeVerifier,
  type InitialDeviceEnrollmentDependencies,
  type InitialDeviceEnrollmentInput,
  type InitialDeviceEnrollmentResult,
  type RegistrationRecordRow,
} from "./enrollment-types.js";
import { replaceDeviceCredential } from "./replace-device-credential.js";
import {
  expiredRevokedCredentialVerifierRetired,
  retrieveCompletedEnrollment,
} from "./retrieve-completed-enrollment.js";
import { disposeHighEntropySecret } from "./validation.js";

export { InitialDeviceEnrollmentDeniedError } from "./enrollment-types.js";
export type {
  InitialDeviceEnrollmentDependencies,
  InitialDeviceEnrollmentInput,
  InitialDeviceEnrollmentResult,
} from "./enrollment-types.js";

/**
 * `completed` is a first successful enrollment or credential recovery;
 * `retrieved` returns the result of an attempt that was already completed.
 */
export type DeviceEnrollmentOutcome = "completed" | "retrieved";

export interface DeviceEnrollmentCompletion {
  readonly outcome: DeviceEnrollmentOutcome;
  readonly result: InitialDeviceEnrollmentResult;
}

export function createInitialDeviceEnrollmentService(
  dependencies: InitialDeviceEnrollmentDependencies,
): {
  complete(input: InitialDeviceEnrollmentInput): Promise<InitialDeviceEnrollmentResult>;
  completeWithOutcome(input: InitialDeviceEnrollmentInput): Promise<DeviceEnrollmentCompletion>;
} {
  async function completeWithOutcome(
    input: InitialDeviceEnrollmentInput,
  ): Promise<DeviceEnrollmentCompletion> {
    try {
      const completion = await dependencies.transactionRunner.run<
        DeviceEnrollmentCompletion | typeof expiredRevokedCredentialVerifierRetired
      >(async (database) => {
        const recordResult = await database.query<RegistrationRecordRow>(
          `SELECT
             record.id,
             record.organization_id,
             record.intended_asset_id,
             record.operation,
             record.target_device_id,
             record.predecessor_credential_id,
             record.material_verifier,
             record.verifier_key_id,
             record.issuing_user_id,
             record.consumed_at,
             record.expires_at > clock_timestamp() AS is_unexpired
           FROM remoteops.device_registration_records AS record
           WHERE record.material_selector = $1
           FOR UPDATE`,
          [input.materialSelector],
        );
        const record = recordResult.rows[0];

        if (record === undefined) {
          dependencies.verifier.verifyUnknownRegistrationMaterialSelector(
            input.materialSelector,
            input.registrationSecret,
          );
          throw denied();
        }

        const materialVerifier = Buffer.from(record.material_verifier);
        let materialMatches: boolean;
        try {
          if (record.verifier_key_id === dependencies.verifier.keyId) {
            materialMatches = dependencies.verifier.verifyRegistrationMaterialVerifier(
              input.materialSelector,
              input.registrationSecret,
              materialVerifier,
            );
          } else {
            dependencies.verifier.verifyUnknownRegistrationMaterialSelector(
              input.materialSelector,
              input.registrationSecret,
            );
            materialMatches = false;
          }
        } finally {
          wipeVerifier(materialVerifier);
          wipeVerifier(record.material_verifier);
        }

        if (
          !materialMatches ||
          (record.operation !== "initial-device-enrollment" &&
            record.operation !== "credential-recovery") ||
          (input.assetIdHint !== undefined && input.assetIdHint !== record.intended_asset_id)
        ) {
          throw denied();
        }

        if (record.consumed_at !== null) {
          const retrieved = await retrieveCompletedEnrollment(
            database,
            record,
            input,
            dependencies,
          );
          return retrieved === expiredRevokedCredentialVerifierRetired
            ? retrieved
            : { outcome: "retrieved", result: retrieved };
        }

        if (!record.is_unexpired) {
          throw denied();
        }

        if (record.operation === "credential-recovery") {
          return {
            outcome: "completed",
            result: await replaceDeviceCredential(database, record, input, dependencies),
          };
        }

        return {
          outcome: "completed",
          result: await completeInitialEnrollment(database, record, input, dependencies),
        };
      });
      if (completion === expiredRevokedCredentialVerifierRetired) {
        throw denied();
      }
      return completion;
    } finally {
      disposeHighEntropySecret(input.registrationSecret);
      disposeHighEntropySecret(input.deviceCredentialSecret);
    }
  }

  return {
    async complete(input: InitialDeviceEnrollmentInput): Promise<InitialDeviceEnrollmentResult> {
      return (await completeWithOutcome(input)).result;
    },
    completeWithOutcome,
  };
}
