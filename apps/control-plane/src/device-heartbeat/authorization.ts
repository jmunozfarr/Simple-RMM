import {
  parseCanonicalUuid,
  parseHighEntropySecret,
  type CanonicalUuid,
  type HighEntropySecret,
} from "../device-registration/validation.js";

const bearerAuthorizationPattern =
  /^[Bb][Ee][Aa][Rr][Ee][Rr] ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43,171})$/;

type DeviceHeartbeatAuthorization = Readonly<{
  readonly credentialId: CanonicalUuid;
  readonly secret: HighEntropySecret;
}>;

export function parseDeviceHeartbeatAuthorization(
  candidates: readonly string[] | undefined,
): DeviceHeartbeatAuthorization | undefined {
  if (!Array.isArray(candidates) || candidates.length !== 1) {
    return undefined;
  }

  const candidate: unknown = candidates[0];
  if (typeof candidate !== "string" || candidate.length > 215) {
    return undefined;
  }

  const match = bearerAuthorizationPattern.exec(candidate);
  if (match === null || match[0] !== candidate) {
    return undefined;
  }

  const credentialId = match[1];
  const encodedSecret = match[2];
  if (credentialId === undefined || encodedSecret === undefined) {
    return undefined;
  }

  let decodedSecret: Buffer | undefined;
  try {
    const parsedCredentialId = parseCanonicalUuid(credentialId);
    decodedSecret = Buffer.from(encodedSecret, "base64url");
    if (
      decodedSecret.byteLength < 32 ||
      decodedSecret.byteLength > 128 ||
      decodedSecret.toString("base64url") !== encodedSecret
    ) {
      return undefined;
    }

    return Object.freeze({
      credentialId: parsedCredentialId,
      secret: parseHighEntropySecret(decodedSecret),
    });
  } catch {
    return undefined;
  } finally {
    decodedSecret?.fill(0);
  }
}
