declare const canonicalUuidBrand: unique symbol;
declare const enrollmentAttemptIdBrand: unique symbol;
declare const highEntropySecretBrand: unique symbol;

export type CanonicalUuid = string & {
  readonly [canonicalUuidBrand]: "CanonicalUuid";
};

export type EnrollmentAttemptId = string & {
  readonly [enrollmentAttemptIdBrand]: "EnrollmentAttemptId";
};

export interface HighEntropySecret {
  readonly [highEntropySecretBrand]: "HighEntropySecret";
}

const enrollmentAttemptIdPattern = /^[A-Za-z0-9_-]{22,128}$/;
const canonicalUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const highEntropySecretValues = new WeakMap<object, Uint8Array>();

function invalidRegistrationInput(): Error {
  return new Error("invalid registration input");
}

export function parseCanonicalUuid(value: unknown): CanonicalUuid {
  if (typeof value !== "string" || value.length !== 36 || !canonicalUuidPattern.test(value)) {
    throw invalidRegistrationInput();
  }

  return value.toLowerCase() as CanonicalUuid;
}

export function parseEnrollmentAttemptId(value: unknown): EnrollmentAttemptId {
  if (
    typeof value !== "string" ||
    !enrollmentAttemptIdPattern.test(value) ||
    canonicalUuidPattern.test(value)
  ) {
    throw invalidRegistrationInput();
  }

  return value as EnrollmentAttemptId;
}

export function parseHighEntropySecret(value: unknown): HighEntropySecret {
  if (!(value instanceof Uint8Array) || value.byteLength < 32 || value.byteLength > 128) {
    throw invalidRegistrationInput();
  }

  const secret = Object.freeze({}) as HighEntropySecret;
  highEntropySecretValues.set(secret, new Uint8Array(value));
  return secret;
}

export function copyHighEntropySecretForVerification(secret: HighEntropySecret): Uint8Array {
  const value = highEntropySecretValues.get(secret);

  if (value === undefined) {
    throw invalidRegistrationInput();
  }

  return new Uint8Array(value);
}

export function disposeHighEntropySecret(secret: HighEntropySecret): void {
  const value = highEntropySecretValues.get(secret);
  if (value === undefined) {
    return;
  }

  value.fill(0);
  highEntropySecretValues.delete(secret);
}
