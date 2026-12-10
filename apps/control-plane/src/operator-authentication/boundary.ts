import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

declare const opaqueAuthenticationBearerBrand: unique symbol;

export interface OpaqueAuthenticationBearer {
  readonly [opaqueAuthenticationBearerBrand]: "OpaqueAuthenticationBearer";
}

export type AuthenticationRandomBytes = (size: number) => unknown;

const opaqueAuthenticationBearerValues = new WeakMap<object, Uint8Array>();
const cookieNamePattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

export const OPERATOR_TRANSACTION_COOKIE_NAME = "__Host-remoteops-oidc-transaction";
export const OPERATOR_SESSION_COOKIE_NAME = "__Host-remoteops-session";

function invalidBearer(): Error {
  return new Error("invalid operator authentication bearer");
}

export function createOpaqueAuthenticationBearer(
  randomBytesFactory: AuthenticationRandomBytes = randomBytes,
): OpaqueAuthenticationBearer {
  let generated: unknown;

  try {
    generated = randomBytesFactory(32);
    if (!(generated instanceof Uint8Array) || generated.byteLength !== 32) {
      throw invalidBearer();
    }

    const bearer = Object.freeze({}) as OpaqueAuthenticationBearer;
    opaqueAuthenticationBearerValues.set(bearer, new Uint8Array(generated));
    return bearer;
  } finally {
    if (generated instanceof Uint8Array) {
      generated.fill(0);
    }
  }
}

function bearerBytes(bearer: OpaqueAuthenticationBearer): Uint8Array {
  const value = opaqueAuthenticationBearerValues.get(bearer);
  if (value === undefined) {
    throw invalidBearer();
  }
  return value;
}

export function encodeOpaqueAuthenticationBearer(bearer: OpaqueAuthenticationBearer): string {
  const copy = Buffer.from(bearerBytes(bearer));
  try {
    return copy.toString("base64url");
  } finally {
    copy.fill(0);
  }
}

export function parseOpaqueAuthenticationBearer(value: unknown): OpaqueAuthenticationBearer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw invalidBearer();
  }

  const decoded = Buffer.from(value, "base64url");
  try {
    if (decoded.byteLength !== 32 || decoded.toString("base64url") !== value) {
      throw invalidBearer();
    }

    const bearer = Object.freeze({}) as OpaqueAuthenticationBearer;
    opaqueAuthenticationBearerValues.set(bearer, new Uint8Array(decoded));
    return bearer;
  } finally {
    decoded.fill(0);
  }
}

export function opaqueAuthenticationBearersMatch(
  left: OpaqueAuthenticationBearer,
  right: OpaqueAuthenticationBearer,
): boolean {
  return timingSafeEqual(bearerBytes(left), bearerBytes(right));
}

export function digestOpaqueAuthenticationBearer(bearer: OpaqueAuthenticationBearer): Buffer {
  return createHash("sha256").update(bearerBytes(bearer)).digest();
}

function invalidCookie(): Error {
  return new Error("invalid operator authentication cookie");
}

export function extractOpaqueAuthenticationCookie(
  rawHeaders: readonly string[],
  cookieName: string,
): OpaqueAuthenticationBearer | undefined {
  if (rawHeaders.length % 2 !== 0 || !cookieNamePattern.test(cookieName)) {
    throw invalidCookie();
  }

  const cookieFields: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name === undefined || value === undefined) {
      throw invalidCookie();
    }
    if (name.toLowerCase() === "cookie") {
      cookieFields.push(value);
    }
  }

  if (cookieFields.length === 0) {
    return undefined;
  }
  if (cookieFields.length !== 1) {
    throw invalidCookie();
  }

  const cookieField = cookieFields[0];
  if (cookieField === undefined || cookieField.length === 0) {
    throw invalidCookie();
  }

  let trustedValue: string | undefined;
  const seenNames = new Set<string>();
  for (const segment of cookieField.split("; ")) {
    const separator = segment.indexOf("=");
    if (separator <= 0) {
      throw invalidCookie();
    }

    const name = segment.slice(0, separator);
    const value = segment.slice(separator + 1);
    if (
      !cookieNamePattern.test(name) ||
      !/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/.test(value) ||
      seenNames.has(name)
    ) {
      throw invalidCookie();
    }
    seenNames.add(name);
    if (name !== cookieName) {
      continue;
    }
    if (trustedValue !== undefined) {
      throw invalidCookie();
    }
    trustedValue = value;
  }

  if (trustedValue === undefined) {
    return undefined;
  }

  try {
    return parseOpaqueAuthenticationBearer(trustedValue);
  } catch {
    throw invalidCookie();
  }
}

export interface OperatorAuthenticationCookieDescriptor {
  readonly name: string;
  readonly options: {
    readonly expires?: Date;
    readonly httpOnly: true;
    readonly maxAge: number;
    readonly path: "/";
    readonly sameSite: "lax" | "strict";
    readonly secure: true;
  };
  readonly value: string;
}

function bearerCookieDescriptor(
  name: string,
  bearer: OpaqueAuthenticationBearer,
  maximumAgeSeconds: number,
  sameSite: "lax" | "strict",
): OperatorAuthenticationCookieDescriptor {
  return Object.freeze({
    name,
    options: Object.freeze({
      httpOnly: true as const,
      maxAge: maximumAgeSeconds,
      path: "/" as const,
      sameSite,
      secure: true as const,
    }),
    value: encodeOpaqueAuthenticationBearer(bearer),
  });
}

function clearedBearerCookieDescriptor(
  name: string,
  sameSite: "lax" | "strict",
): OperatorAuthenticationCookieDescriptor {
  return Object.freeze({
    name,
    options: Object.freeze({
      expires: new Date(0),
      httpOnly: true as const,
      maxAge: 0,
      path: "/" as const,
      sameSite,
      secure: true as const,
    }),
    value: "",
  });
}

export function operatorTransactionCookie(
  bearer: OpaqueAuthenticationBearer,
): OperatorAuthenticationCookieDescriptor {
  return bearerCookieDescriptor(OPERATOR_TRANSACTION_COOKIE_NAME, bearer, 600, "lax");
}

export function operatorSessionCookie(
  bearer: OpaqueAuthenticationBearer,
): OperatorAuthenticationCookieDescriptor {
  return bearerCookieDescriptor(OPERATOR_SESSION_COOKIE_NAME, bearer, 28_800, "strict");
}

export function clearedOperatorTransactionCookie(): OperatorAuthenticationCookieDescriptor {
  return clearedBearerCookieDescriptor(OPERATOR_TRANSACTION_COOKIE_NAME, "lax");
}

export function clearedOperatorSessionCookie(): OperatorAuthenticationCookieDescriptor {
  return clearedBearerCookieDescriptor(OPERATOR_SESSION_COOKIE_NAME, "strict");
}

export function requireTrustedOriginForUnsafeRequest(
  method: string,
  origin: unknown,
  trustedOrigin: string,
  rawHeaders?: readonly string[],
): void {
  if (safeMethods.has(method.toUpperCase())) {
    return;
  }
  if (typeof origin !== "string" || origin !== trustedOrigin) {
    throw new Error("operator authentication request origin is invalid");
  }

  if (rawHeaders === undefined || rawHeaders.length % 2 !== 0) {
    throw new Error("operator authentication request origin is invalid");
  }

  const originFields: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name === undefined || value === undefined) {
      throw new Error("operator authentication request origin is invalid");
    }
    if (name.toLowerCase() === "origin") {
      originFields.push(value);
    }
  }

  if (originFields.length !== 1 || originFields[0] !== trustedOrigin) {
    throw new Error("operator authentication request origin is invalid");
  }
}

export function disposeOpaqueAuthenticationBearer(bearer: OpaqueAuthenticationBearer): void {
  const value = opaqueAuthenticationBearerValues.get(bearer);
  if (value === undefined) {
    return;
  }
  value.fill(0);
  opaqueAuthenticationBearerValues.delete(bearer);
}
