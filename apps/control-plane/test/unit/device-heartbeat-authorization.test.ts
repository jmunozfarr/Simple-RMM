import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { parseDeviceHeartbeatAuthorization } from "../../src/device-heartbeat/authorization.js";
import {
  copyHighEntropySecretForVerification,
  disposeHighEntropySecret,
} from "../../src/device-registration/validation.js";

const credentialId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function authorizationValue(scheme: string, id: string, encodedSecret: string): string {
  return `${scheme} ${id}.${encodedSecret}`;
}

function createCanonicalSecret(
  byteLength: number,
  fill: number,
): Readonly<{
  bytes: Buffer;
  encoded: string;
}> {
  const bytes = Buffer.alloc(byteLength, fill);
  return { bytes, encoded: bytes.toString("base64url") };
}

function expectAcceptedAuthorization(value: string): void {
  const parsed = parseDeviceHeartbeatAuthorization([value]);

  expect(parsed).toBeDefined();
  if (parsed === undefined) {
    throw new Error("expected a valid device heartbeat authorization value");
  }

  try {
    expect(parsed.credentialId).toBe(credentialId);
  } finally {
    disposeHighEntropySecret(parsed.secret);
  }
}

describe("device heartbeat bearer authorization", () => {
  it("accepts one canonical value at the secret and field-size bounds with accepted scheme casing", () => {
    const minimumSecret = createCanonicalSecret(32, 1);
    const maximumSecret = createCanonicalSecret(128, 2);

    try {
      expect(minimumSecret.encoded).toHaveLength(43);
      expect(maximumSecret.encoded).toHaveLength(171);

      for (const scheme of ["Bearer", "bearer", "BEARER"]) {
        expectAcceptedAuthorization(
          authorizationValue(scheme, credentialId, minimumSecret.encoded),
        );
      }

      const maximumValue = authorizationValue("Bearer", credentialId, maximumSecret.encoded);
      expect(maximumValue).toHaveLength(215);
      expectAcceptedAuthorization(maximumValue);
    } finally {
      minimumSecret.bytes.fill(0);
      maximumSecret.bytes.fill(0);
    }
  });

  it("returns an opaque copied secret that can be disposed without disclosure", () => {
    const callerOwnedSecret = Buffer.alloc(32);
    callerOwnedSecret.write("synthetic-heartbeat-secret-marker", "ascii");
    const expectedBytes = Array.from(callerOwnedSecret);
    const syntheticSecretMarker = callerOwnedSecret.toString("base64url");
    const parsed = parseDeviceHeartbeatAuthorization([
      authorizationValue("Bearer", credentialId, syntheticSecretMarker),
    ]);

    try {
      expect(parsed).toBeDefined();
      if (parsed === undefined) {
        throw new Error("expected a valid device heartbeat authorization value");
      }

      callerOwnedSecret.fill(0);
      const copiedSecret = copyHighEntropySecretForVerification(parsed.secret);
      try {
        expect(Array.from(copiedSecret)).toEqual(expectedBytes);
        expect(JSON.stringify(parsed) ?? "").not.toContain(syntheticSecretMarker);
        expect(inspect(parsed)).not.toContain(syntheticSecretMarker);
      } finally {
        copiedSecret.fill(0);
      }

      disposeHighEntropySecret(parsed.secret);
      try {
        copyHighEntropySecretForVerification(parsed.secret);
        throw new Error("expected disposed high-entropy secret copying to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        const errorMessage = error instanceof Error ? error.message : "";
        expect(errorMessage).toBe("invalid registration input");
        expect(errorMessage).not.toContain(syntheticSecretMarker);
        expect(inspect(error)).not.toContain(syntheticSecretMarker);
      }
    } finally {
      if (parsed !== undefined) {
        disposeHighEntropySecret(parsed.secret);
      }
      callerOwnedSecret.fill(0);
      expectedBytes.fill(0);
    }
  });

  it("rejects missing, empty, and duplicate raw authorization value lists", () => {
    const validValue = authorizationValue("Bearer", credentialId, "A".repeat(43));

    for (const candidates of [undefined, [], [validValue, validValue]]) {
      expect(parseDeviceHeartbeatAuthorization(candidates)).toBeUndefined();
    }
  });

  it("rejects noncanonical identifiers, malformed schemes, separators, and whitespace", () => {
    const validSecret = "A".repeat(43);

    for (const value of [
      authorizationValue("Bearer", credentialId.toUpperCase(), validSecret),
      authorizationValue("Bearer", "not-a-canonical-uuid", validSecret),
      `Bearer${credentialId}.${validSecret}`,
      `Bearer  ${credentialId}.${validSecret}`,
      `Bearer\t${credentialId}.${validSecret}`,
      ` Bearer ${credentialId}.${validSecret}`,
      `Bearer ${credentialId}.${validSecret} `,
      `Bearer ${credentialId}.${validSecret}\t`,
      `Bearer ${credentialId}.${validSecret}\n`,
      `Bearer ${credentialId}.${validSecret}\r\n`,
      authorizationValue("Basic", credentialId, validSecret),
      `Bearer ${credentialId}.${validSecret}.extra`,
      `Bearer .${validSecret}`,
      `Bearer ${credentialId}.`,
    ]) {
      expect(parseDeviceHeartbeatAuthorization([value])).toBeUndefined();
    }
  });

  it("rejects invalid or noncanonical Base64URL values and secret-size violations", () => {
    for (const encodedSecret of [
      `${"A".repeat(43)}=`,
      `${"A".repeat(42)}+`,
      `${"A".repeat(42)}.`,
      `${"A".repeat(42)}é`,
      `${"A".repeat(42)}B`,
      "A".repeat(42),
      "A".repeat(172),
    ]) {
      expect(
        parseDeviceHeartbeatAuthorization([
          authorizationValue("Bearer", credentialId, encodedSecret),
        ]),
      ).toBeUndefined();
    }
  });

  it("rejects fields beyond 215 bytes without returning or exposing a supplied marker", () => {
    const syntheticSecretMarker = "synthetic-heartbeat-secret-marker";
    const oversizedValue = authorizationValue(
      "Bearer",
      credentialId,
      `${syntheticSecretMarker}${"A".repeat(172)}`,
    );
    const result = parseDeviceHeartbeatAuthorization([oversizedValue]);

    expect(result).toBeUndefined();
    expect(JSON.stringify(result) ?? "").not.toContain(syntheticSecretMarker);
    expect(inspect(result)).not.toContain(syntheticSecretMarker);
  });
});
