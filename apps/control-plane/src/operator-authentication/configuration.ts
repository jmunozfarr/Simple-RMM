declare const operatorOidcClientSecretBrand: unique symbol;

export interface OperatorOidcClientSecret {
  readonly [operatorOidcClientSecretBrand]: "OperatorOidcClientSecret";
}

type ConfigurationFileReader = (path: string) => unknown;

const configurationVariableNames = [
  "REMOTEOPS_OPERATOR_OIDC_ISSUER",
  "REMOTEOPS_OPERATOR_OIDC_CLIENT_ID",
  "REMOTEOPS_OPERATOR_EXTERNAL_ORIGIN",
  "REMOTEOPS_OPERATOR_OIDC_REQUIRED_MFA_ACR",
  "REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE",
] as const;
const printableAsciiPattern = /^[\x21-\x7e]+$/;
const clientSecretValues = new WeakMap<object, Uint8Array>();
const operatorOidcClientSecretPath = "/run/secrets/operator-oidc-client/client-secret";

export interface DisabledOperatorAuthenticationConfiguration {
  readonly enabled: false;
}

export interface EnabledOperatorAuthenticationConfiguration {
  readonly callbackUri: string;
  readonly clientId: string;
  readonly clientSecret: OperatorOidcClientSecret;
  readonly enabled: true;
  readonly externalOrigin: string;
  readonly issuer: string;
  readonly requiredMfaAcr: string;
  readonly sessionTtlMs: 28_800_000;
  readonly transactionTtlMs: 600_000;
}

export type OperatorAuthenticationConfiguration =
  DisabledOperatorAuthenticationConfiguration | EnabledOperatorAuthenticationConfiguration;

function invalidConfiguration(): Error {
  return new Error("operator authentication configuration is incomplete or invalid");
}

function requiredValue(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name];
  if (value === undefined || value.length === 0) {
    throw invalidConfiguration();
  }
  return value;
}

function parseHttpsIssuer(value: string): string {
  parseBoundedPrintableAscii(value, 2_048);

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidConfiguration();
  }

  if (
    url.protocol !== "https:" ||
    url.hostname.length === 0 ||
    url.username.length !== 0 ||
    url.password.length !== 0 ||
    url.search.length !== 0 ||
    url.hash.length !== 0
  ) {
    throw invalidConfiguration();
  }

  return url.href;
}

function parseExternalOrigin(value: string): string {
  parseBoundedPrintableAscii(value, 2_048);

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidConfiguration();
  }

  if (
    url.protocol !== "https:" ||
    url.hostname.length === 0 ||
    url.username.length !== 0 ||
    url.password.length !== 0 ||
    url.pathname !== "/" ||
    url.search.length !== 0 ||
    url.hash.length !== 0
  ) {
    throw invalidConfiguration();
  }

  return url.origin;
}

function parseBoundedPrintableAscii(value: string, maximumLength: number): string {
  if (value.length > maximumLength || !printableAsciiPattern.test(value)) {
    throw invalidConfiguration();
  }
  return value;
}

function parseSecretPath(value: string): string {
  if (value !== operatorOidcClientSecretPath) {
    throw invalidConfiguration();
  }
  return value;
}

function createOperatorOidcClientSecret(value: Uint8Array): OperatorOidcClientSecret {
  if (
    value.byteLength < 32 ||
    value.byteLength > 512 ||
    !value.every((byte) => byte >= 0x21 && byte <= 0x7e)
  ) {
    throw invalidConfiguration();
  }

  const secret = Object.freeze({}) as OperatorOidcClientSecret;
  clientSecretValues.set(secret, new Uint8Array(value));
  return secret;
}

export function copyOperatorOidcClientSecret(secret: OperatorOidcClientSecret): Buffer {
  const value = clientSecretValues.get(secret);
  if (value === undefined) {
    throw invalidConfiguration();
  }
  return Buffer.from(value);
}

export function disposeOperatorOidcClientSecret(secret: OperatorOidcClientSecret): void {
  const value = clientSecretValues.get(secret);
  if (value === undefined) {
    return;
  }
  value.fill(0);
  clientSecretValues.delete(secret);
}

export function loadOperatorAuthenticationConfiguration(
  environment: NodeJS.ProcessEnv,
  readFile: ConfigurationFileReader,
): OperatorAuthenticationConfiguration {
  const configuredValues = configurationVariableNames.map((name) => environment[name]);
  if (configuredValues.every((value) => value === undefined)) {
    return { enabled: false };
  }
  if (configuredValues.some((value) => value === undefined || value.length === 0)) {
    throw invalidConfiguration();
  }

  const issuer = parseHttpsIssuer(requiredValue(environment, "REMOTEOPS_OPERATOR_OIDC_ISSUER"));
  const clientId = parseBoundedPrintableAscii(
    requiredValue(environment, "REMOTEOPS_OPERATOR_OIDC_CLIENT_ID"),
    256,
  );
  const externalOrigin = parseExternalOrigin(
    requiredValue(environment, "REMOTEOPS_OPERATOR_EXTERNAL_ORIGIN"),
  );
  const requiredMfaAcr = parseBoundedPrintableAscii(
    requiredValue(environment, "REMOTEOPS_OPERATOR_OIDC_REQUIRED_MFA_ACR"),
    512,
  );
  const secretPath = parseSecretPath(
    requiredValue(environment, "REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE"),
  );

  let secretBytes: unknown;
  try {
    secretBytes = readFile(secretPath);
    if (!(secretBytes instanceof Uint8Array)) {
      throw invalidConfiguration();
    }
    const clientSecret = createOperatorOidcClientSecret(secretBytes);
    return {
      callbackUri: `${externalOrigin}/auth/callback`,
      clientId,
      clientSecret,
      enabled: true,
      externalOrigin,
      issuer,
      requiredMfaAcr,
      sessionTtlMs: 28_800_000,
      transactionTtlMs: 600_000,
    };
  } catch {
    throw invalidConfiguration();
  } finally {
    if (secretBytes instanceof Uint8Array) {
      secretBytes.fill(0);
    }
  }
}
