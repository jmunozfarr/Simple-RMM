import { randomBytes } from "node:crypto";

import {
  copyHighEntropySecretForVerification,
  parseHighEntropySecret,
  type HighEntropySecret,
} from "./validation.js";
import type { createDeviceRegistrationVerifier } from "./verifier.js";

export type DeviceRegistrationVerifier = ReturnType<typeof createDeviceRegistrationVerifier>;

export function createGeneratedRegistrationMaterialSecret(): HighEntropySecret {
  const materialSecret = randomBytes(32);

  try {
    return parseHighEntropySecret(materialSecret);
  } finally {
    materialSecret.fill(0);
  }
}

export function encodeRegistrationMaterialSecret(materialSecret: HighEntropySecret): string {
  const secretBytes = copyHighEntropySecretForVerification(materialSecret);

  try {
    return Buffer.from(secretBytes.buffer, secretBytes.byteOffset, secretBytes.byteLength).toString(
      "base64url",
    );
  } finally {
    secretBytes.fill(0);
  }
}
