import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

import { copyHighEntropySecretForVerification, type HighEntropySecret } from "./validation.js";

export const DEVICE_VERIFIER_KEY_ID = "v1";
// ADR-011: a directory mount of the pepper volume, or the contract fixture file.
export const DEVICE_VERIFIER_PEPPER_PATH = "/run/secrets/device-verifier-pepper/pepper-v1";

type PepperReader = (path: string) => unknown;

const registrationMaterialDomain = "remoteops/device-registration/registration-material/v1";
const deviceCredentialDomain = "remoteops/device-registration/device-credential/v1";
const canonicalUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function invalidRegistrationInput(): Error {
  return new Error("invalid registration input");
}

function normalizeCanonicalUuid(value: unknown): string {
  if (typeof value !== "string" || !canonicalUuidPattern.test(value)) {
    throw invalidRegistrationInput();
  }

  return value.toLowerCase();
}

function updateLengthPrefixedVerifierField(
  hmac: ReturnType<typeof createHmac>,
  length: Buffer,
  field: string | Uint8Array,
): void {
  const fieldByteLength =
    typeof field === "string" ? Buffer.byteLength(field, "ascii") : field.byteLength;

  if (fieldByteLength > 0xffff) {
    throw invalidRegistrationInput();
  }

  length.writeUInt16BE(fieldByteLength);
  hmac.update(length);
  if (typeof field === "string") {
    hmac.update(field, "ascii");
  } else {
    hmac.update(field);
  }
}

function createVerifier(
  pepper: Uint8Array,
  domain: string,
  publicId: unknown,
  opaqueSecret: HighEntropySecret,
): Buffer {
  const secret = copyHighEntropySecretForVerification(opaqueSecret);
  const length = Buffer.alloc(2);

  try {
    const hmac = createHmac("sha256", pepper);
    updateLengthPrefixedVerifierField(hmac, length, domain);
    updateLengthPrefixedVerifierField(hmac, length, normalizeCanonicalUuid(publicId));
    updateLengthPrefixedVerifierField(hmac, length, secret);
    return hmac.digest();
  } finally {
    length.fill(0);
    secret.fill(0);
  }
}

function normalizeExpectedVerifier(expectedVerifier: unknown): {
  readonly isValid: boolean;
  readonly value: Buffer;
} {
  if (expectedVerifier instanceof Uint8Array && expectedVerifier.byteLength === 32) {
    return { isValid: true, value: Buffer.from(expectedVerifier) };
  }

  return { isValid: false, value: Buffer.alloc(32) };
}

function verifyVerifier(
  pepper: Uint8Array,
  domain: string,
  publicId: unknown,
  opaqueSecret: HighEntropySecret,
  expectedVerifier: unknown,
): boolean {
  const actualVerifier = createVerifier(pepper, domain, publicId, opaqueSecret);
  const normalizedExpectedVerifier = normalizeExpectedVerifier(expectedVerifier);

  try {
    return (
      timingSafeEqual(actualVerifier, normalizedExpectedVerifier.value) &&
      normalizedExpectedVerifier.isValid
    );
  } finally {
    actualVerifier.fill(0);
    normalizedExpectedVerifier.value.fill(0);
  }
}

function verifyUnknownPublicId(
  pepper: Uint8Array,
  domain: string,
  publicId: unknown,
  opaqueSecret: HighEntropySecret,
): false {
  const actualVerifier = createVerifier(pepper, domain, publicId, opaqueSecret);
  const dummyVerifier = Buffer.alloc(32);

  try {
    timingSafeEqual(actualVerifier, dummyVerifier);
    return false;
  } finally {
    actualVerifier.fill(0);
    dummyVerifier.fill(0);
  }
}

export function createDeviceRegistrationVerifier(pepper: Uint8Array) {
  if (!(pepper instanceof Uint8Array) || pepper.byteLength !== 32) {
    throw invalidRegistrationInput();
  }

  const copiedPepper = Buffer.from(pepper);

  return {
    keyId: DEVICE_VERIFIER_KEY_ID,
    createRegistrationMaterialVerifier(
      materialSelector: unknown,
      secret: HighEntropySecret,
    ): Buffer {
      return createVerifier(copiedPepper, registrationMaterialDomain, materialSelector, secret);
    },
    createDeviceCredentialVerifier(credentialId: unknown, secret: HighEntropySecret): Buffer {
      return createVerifier(copiedPepper, deviceCredentialDomain, credentialId, secret);
    },
    verifyRegistrationMaterialVerifier(
      materialSelector: unknown,
      secret: HighEntropySecret,
      expectedVerifier: unknown,
    ): boolean {
      return verifyVerifier(
        copiedPepper,
        registrationMaterialDomain,
        materialSelector,
        secret,
        expectedVerifier,
      );
    },
    verifyDeviceCredentialVerifier(
      credentialId: unknown,
      secret: HighEntropySecret,
      expectedVerifier: unknown,
    ): boolean {
      return verifyVerifier(
        copiedPepper,
        deviceCredentialDomain,
        credentialId,
        secret,
        expectedVerifier,
      );
    },
    verifyUnknownRegistrationMaterialSelector(
      materialSelector: unknown,
      secret: HighEntropySecret,
    ): false {
      return verifyUnknownPublicId(
        copiedPepper,
        registrationMaterialDomain,
        materialSelector,
        secret,
      );
    },
    verifyUnknownDeviceCredentialId(credentialId: unknown, secret: HighEntropySecret): false {
      return verifyUnknownPublicId(copiedPepper, deviceCredentialDomain, credentialId, secret);
    },
  };
}

export function loadDeviceRegistrationVerifier(
  readPepper: PepperReader = () => readFileSync(DEVICE_VERIFIER_PEPPER_PATH),
) {
  let pepper: unknown;

  try {
    pepper = readPepper(DEVICE_VERIFIER_PEPPER_PATH);
    return createDeviceRegistrationVerifier(pepper as Uint8Array);
  } catch {
    throw new Error("device verifier unavailable");
  } finally {
    if (pepper instanceof Uint8Array) {
      pepper.fill(0);
    }
  }
}
