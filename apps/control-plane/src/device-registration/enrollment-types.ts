import type { QueryResultRow } from "pg";

import type { DeviceRegistrationVerifier } from "./registration-material.js";
import type { TransactionRunner } from "./transaction-runner.js";
import type { CanonicalUuid, EnrollmentAttemptId, HighEntropySecret } from "./validation.js";

export interface InitialDeviceEnrollmentInput {
  readonly assetIdHint?: CanonicalUuid;
  readonly deviceCredentialSecret: HighEntropySecret;
  readonly enrollmentAttemptId: EnrollmentAttemptId;
  readonly materialSelector: CanonicalUuid;
  readonly registrationSecret: HighEntropySecret;
}

export interface InitialDeviceEnrollmentResult {
  readonly credentialId: string;
  readonly deviceId: string;
}

export interface EnrollmentOperationDependencies {
  readonly uuidFactory: () => string;
  readonly verifier: DeviceRegistrationVerifier;
}

export interface InitialDeviceEnrollmentDependencies extends EnrollmentOperationDependencies {
  readonly transactionRunner: TransactionRunner;
}

export interface RegistrationRecordRow extends QueryResultRow {
  readonly consumed_at: Date | null;
  readonly id: string;
  readonly intended_asset_id: string;
  readonly is_unexpired: boolean;
  readonly issuing_user_id: string;
  readonly material_verifier: Buffer;
  readonly operation: string;
  readonly organization_id: string;
  readonly predecessor_credential_id: string | null;
  readonly target_device_id: string | null;
  readonly verifier_key_id: string;
}

export class InitialDeviceEnrollmentDeniedError extends Error {
  constructor() {
    super("initial enrollment denied");
    this.name = "InitialDeviceEnrollmentDeniedError";
  }
}

export function denied(): InitialDeviceEnrollmentDeniedError {
  return new InitialDeviceEnrollmentDeniedError();
}

export function wipeVerifier(value: Uint8Array): void {
  value.fill(0);
}
