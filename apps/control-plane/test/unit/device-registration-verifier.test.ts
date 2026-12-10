import { createHmac } from "node:crypto";
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import {
  DEVICE_VERIFIER_KEY_ID,
  DEVICE_VERIFIER_PEPPER_PATH,
  createDeviceRegistrationVerifier,
  loadDeviceRegistrationVerifier,
} from "../../src/device-registration/verifier.js";
import {
  copyHighEntropySecretForVerification,
  disposeHighEntropySecret,
  parseCanonicalUuid,
  parseEnrollmentAttemptId,
  parseHighEntropySecret,
} from "../../src/device-registration/validation.js";

function encodeVerifierFields(...fields: readonly Uint8Array[]): Buffer {
  return Buffer.concat(
    fields.map((field) => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(field.byteLength);
      return Buffer.concat([length, Buffer.from(field)]);
    }),
  );
}

function expectedHmacVerifier(domain: string, publicId: string, secret: Uint8Array): Buffer {
  const payload = encodeVerifierFields(
    Buffer.from(domain, "ascii"),
    Buffer.from(publicId, "ascii"),
    secret,
  );

  return createHmac("sha256", Buffer.alloc(32, 23)).update(payload).digest();
}

describe("device registration validation", () => {
  it("normalizes only canonical UUID values for direct service boundaries", () => {
    expect(parseCanonicalUuid("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA")).toBe(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    for (const invalidUuid of [
      "not-a-uuid",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\r\n",
    ]) {
      expect(() => parseCanonicalUuid(invalidUuid)).toThrow("invalid registration input");
    }
  });

  it("accepts only bounded base64url enrollment attempt IDs and rejects canonical UUIDs", () => {
    const validAttemptId = "abcdefghijklmnopqrstuv";
    const shortestValidAttemptIdWithUrlSymbols = "abcdefghijklmnopqr-_st";
    const longestValidAttemptIdWithUrlSymbols = `${"a".repeat(126)}-_`;

    expect(shortestValidAttemptIdWithUrlSymbols).toHaveLength(22);
    expect(longestValidAttemptIdWithUrlSymbols).toHaveLength(128);
    expect(parseEnrollmentAttemptId(validAttemptId)).toBe(validAttemptId);
    expect(parseEnrollmentAttemptId(shortestValidAttemptIdWithUrlSymbols)).toBe(
      shortestValidAttemptIdWithUrlSymbols,
    );
    expect(parseEnrollmentAttemptId(longestValidAttemptIdWithUrlSymbols)).toBe(
      longestValidAttemptIdWithUrlSymbols,
    );

    for (const input of [
      undefined,
      null,
      1,
      {},
      "abcdefghijklmnopqrstu",
      "a".repeat(129),
      "abcdefghijklmnopqrstuv=",
      "abcdefghijklmnopqrstuv/",
      "abcdefghijklmnopqrstuv ",
      "åbcdefghijklmnopqrstuv",
      "11111111-1111-4111-8111-111111111111",
    ]) {
      expect(() => parseEnrollmentAttemptId(input)).toThrow("invalid registration input");
    }
  });

  it("accepts only raw 32-to-128-byte secret inputs without exposing their values", () => {
    const input = new Uint8Array(32).fill(42);
    const secret = parseHighEntropySecret(input);

    expect(secret).not.toBe(input);
    expect(Object.keys(secret)).toEqual([]);
    expect(JSON.stringify(secret)).toBe("{}");
    expect(inspect(secret)).not.toContain("42");
    expect(parseHighEntropySecret(Buffer.alloc(128))).toBeDefined();

    for (const value of [undefined, "not raw bytes", new Uint8Array(31), new Uint8Array(129)]) {
      expect(() => parseHighEntropySecret(value)).toThrow("invalid registration input");
    }

    const inputThatMustNotAppearInErrors = "credential-secret-must-not-appear";
    try {
      parseHighEntropySecret(inputThatMustNotAppearInErrors);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("invalid registration input");
      expect((error as Error).message).not.toContain(inputThatMustNotAppearInErrors);
    }
  });

  it("disposes parsed high-entropy secret state deterministically and rejects further copies generically", () => {
    const secretBytes = Buffer.alloc(32, 42);
    const secretMarker = secretBytes.toString("base64url");
    const secret = parseHighEntropySecret(secretBytes);

    try {
      secretBytes.fill(0);
      const copiedSecretBytes = copyHighEntropySecretForVerification(secret);
      try {
        expect(Buffer.from(copiedSecretBytes)).toEqual(Buffer.alloc(32, 42));
      } finally {
        copiedSecretBytes.fill(0);
      }

      disposeHighEntropySecret(secret);
      expect(() => disposeHighEntropySecret(secret)).not.toThrow();
      expect(() => copyHighEntropySecretForVerification(secret)).toThrow(
        "invalid registration input",
      );

      try {
        copyHighEntropySecretForVerification(secret);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe("invalid registration input");
        expect((error as Error).message).not.toContain(secretMarker);
      }
    } finally {
      secretBytes.fill(0);
    }
  });

  it("creates 32-byte HMAC-SHA-256 verifiers bound to their domain and public ID", () => {
    const secretBytes = Buffer.alloc(32, 11);
    const secret = parseHighEntropySecret(secretBytes);
    const materialSelector = "11111111-1111-4111-8111-111111111111";
    const credentialId = "22222222-2222-4222-8222-222222222222";
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 23));
    const materialVerifier = verifier.createRegistrationMaterialVerifier(materialSelector, secret);
    const credentialVerifier = verifier.createDeviceCredentialVerifier(credentialId, secret);

    expect(verifier.keyId).toBe(DEVICE_VERIFIER_KEY_ID);
    expect(DEVICE_VERIFIER_KEY_ID).toBe("v1");
    expect(materialVerifier).toHaveLength(32);
    expect(credentialVerifier).toHaveLength(32);
    expect(Buffer.from(materialVerifier)).toEqual(
      expectedHmacVerifier(
        "remoteops/device-registration/registration-material/v1",
        materialSelector,
        secretBytes,
      ),
    );
    expect(Buffer.from(credentialVerifier)).toEqual(
      expectedHmacVerifier(
        "remoteops/device-registration/device-credential/v1",
        credentialId,
        secretBytes,
      ),
    );
    expect(Buffer.from(materialVerifier)).not.toEqual(Buffer.from(credentialVerifier));
    expect(Buffer.from(materialVerifier)).not.toEqual(
      Buffer.from(
        verifier.createRegistrationMaterialVerifier("33333333-3333-4333-8333-333333333333", secret),
      ),
    );
  });

  it("copies caller bytes and rejects non-exact pepper material without echoing it", () => {
    const pepper = Buffer.alloc(32, 23);
    const secretBytes = Buffer.alloc(32, 11);
    const secret = parseHighEntropySecret(secretBytes);
    const verifier = createDeviceRegistrationVerifier(pepper);
    const selector = "11111111-1111-4111-8111-111111111111";
    const verifierBeforeMutation = verifier.createRegistrationMaterialVerifier(selector, secret);

    pepper.fill(0);
    secretBytes.fill(0);

    expect(verifier.createRegistrationMaterialVerifier(selector, secret)).toEqual(
      verifierBeforeMutation,
    );

    const pepperThatMustNotAppearInErrors = "pepper-must-not-appear";
    for (const invalidPepper of [
      undefined,
      pepperThatMustNotAppearInErrors,
      new Uint8Array(31),
      new Uint8Array(33),
    ]) {
      try {
        createDeviceRegistrationVerifier(invalidPepper as Uint8Array);
        throw new Error("expected invalid pepper to be rejected");
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe("invalid registration input");
        expect((error as Error).message).not.toContain(pepperThatMustNotAppearInErrors);
      }
    }
  });

  it("verifies registration and credential verifiers only for their matching secret, ID, and domain", () => {
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 23));
    const registrationSecret = parseHighEntropySecret(Buffer.alloc(32, 11));
    const wrongSecret = parseHighEntropySecret(Buffer.alloc(32, 12));
    const materialSelector = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const wrongMaterialSelector = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const credentialId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const materialVerifier = verifier.createRegistrationMaterialVerifier(
      materialSelector,
      registrationSecret,
    );
    const credentialVerifier = verifier.createDeviceCredentialVerifier(
      credentialId,
      registrationSecret,
    );

    expect(
      verifier.verifyRegistrationMaterialVerifier(
        materialSelector,
        registrationSecret,
        materialVerifier,
      ),
    ).toBe(true);
    expect(
      verifier.verifyDeviceCredentialVerifier(credentialId, registrationSecret, credentialVerifier),
    ).toBe(true);
    expect(
      verifier.verifyRegistrationMaterialVerifier(materialSelector, wrongSecret, materialVerifier),
    ).toBe(false);
    expect(
      verifier.verifyRegistrationMaterialVerifier(
        wrongMaterialSelector,
        registrationSecret,
        materialVerifier,
      ),
    ).toBe(false);
    expect(
      verifier.verifyDeviceCredentialVerifier(credentialId, registrationSecret, materialVerifier),
    ).toBe(false);
    expect(
      verifier.createRegistrationMaterialVerifier(
        materialSelector.toUpperCase(),
        registrationSecret,
      ),
    ).toEqual(materialVerifier);
    expect(() =>
      verifier.createRegistrationMaterialVerifier("not-a-selector", registrationSecret),
    ).toThrow("invalid registration input");
  });

  it("normalizes invalid expected verifiers and performs an unknown-selector dummy verification", () => {
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 23));
    const secret = parseHighEntropySecret(Buffer.alloc(32, 11));
    const selector = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    for (const malformedExpected of [
      undefined,
      null,
      "not-verifier-bytes",
      new Uint8Array(31),
      new Uint8Array(33),
    ]) {
      expect(
        verifier.verifyRegistrationMaterialVerifier(
          selector,
          secret,
          malformedExpected as Uint8Array,
        ),
      ).toBe(false);
    }

    const forgedOpaqueSecret = Object.freeze({});
    expect(() =>
      verifier.verifyRegistrationMaterialVerifier(
        selector,
        forgedOpaqueSecret as never,
        undefined as never,
      ),
    ).toThrow("invalid registration input");
    expect(verifier.verifyUnknownRegistrationMaterialSelector(selector, secret)).toBe(false);
    expect(() =>
      verifier.verifyUnknownRegistrationMaterialSelector(selector, forgedOpaqueSecret as never),
    ).toThrow("invalid registration input");
  });

  it("returns false after dummy verification for an unknown device credential", () => {
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 23));
    const callerOwnedSecretBytes = Buffer.alloc(32);
    const secretMarker = "unknown-device-secret-marker";
    const identifierMarker = "unknown-device-credential-marker";
    callerOwnedSecretBytes.write(secretMarker, "ascii");
    const secret = parseHighEntropySecret(callerOwnedSecretBytes);
    const credentialId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const uppercaseCredentialId = credentialId.toUpperCase();
    const forgedOpaqueSecret = Object.freeze({});

    try {
      callerOwnedSecretBytes.fill(0);
      expect(verifier.verifyUnknownDeviceCredentialId(credentialId, secret)).toBe(false);
      expect(verifier.verifyUnknownDeviceCredentialId(uppercaseCredentialId, secret)).toBe(false);

      let forgedSecretError: unknown;
      try {
        verifier.verifyUnknownDeviceCredentialId(credentialId, forgedOpaqueSecret as never);
        throw new Error("expected unknown credential input rejection");
      } catch (error) {
        forgedSecretError = error;
      }
      if (!(forgedSecretError instanceof Error)) {
        throw new Error("expected unknown credential input rejection");
      }
      expect(forgedSecretError.message).toBe("invalid registration input");
      expect(forgedSecretError.message).not.toContain(secretMarker);
      expect(forgedSecretError.message).not.toContain(identifierMarker);
      expect(inspect(forgedSecretError)).not.toContain(secretMarker);
      expect(inspect(forgedSecretError)).not.toContain(identifierMarker);

      let invalidCredentialIdError: unknown;
      try {
        verifier.verifyUnknownDeviceCredentialId(identifierMarker, secret);
        throw new Error("expected unknown credential input rejection");
      } catch (error) {
        invalidCredentialIdError = error;
      }
      if (!(invalidCredentialIdError instanceof Error)) {
        throw new Error("expected unknown credential input rejection");
      }
      expect(invalidCredentialIdError.message).toBe("invalid registration input");
      expect(invalidCredentialIdError.message).not.toContain(secretMarker);
      expect(invalidCredentialIdError.message).not.toContain(identifierMarker);
      expect(inspect(invalidCredentialIdError)).not.toContain(secretMarker);
      expect(inspect(invalidCredentialIdError)).not.toContain(identifierMarker);
    } finally {
      disposeHighEntropySecret(secret);
      callerOwnedSecretBytes.fill(0);
    }
  });

  it("loads only the exact pepper path and fails closed without exposing reader failures", () => {
    const readPaths: string[] = [];
    const verifier = loadDeviceRegistrationVerifier((path) => {
      readPaths.push(path);
      return Buffer.alloc(32, 23);
    });

    expect(DEVICE_VERIFIER_PEPPER_PATH).toBe("/run/secrets/device-verifier-pepper/pepper-v1");
    expect(readPaths).toEqual([DEVICE_VERIFIER_PEPPER_PATH]);
    expect(verifier.keyId).toBe("v1");

    const sensitiveReaderFailure = "reader failure at /not-an-approved-pepper-path";
    const failingReaders: Array<(path: string) => Uint8Array> = [
      () => {
        throw new Error(sensitiveReaderFailure);
      },
      () => new Uint8Array(31),
    ];

    for (const readPepper of failingReaders) {
      try {
        loadDeviceRegistrationVerifier(readPepper);
        throw new Error("expected pepper loader failure");
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe("device verifier unavailable");
        expect((error as Error).message).not.toContain(sensitiveReaderFailure);
        expect((error as Error).message).not.toContain(DEVICE_VERIFIER_PEPPER_PATH);
      }
    }
  });
});
