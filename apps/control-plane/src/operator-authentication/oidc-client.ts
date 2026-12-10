import * as openidClient from "openid-client";

import {
  copyOperatorOidcClientSecret,
  disposeOperatorOidcClientSecret,
  type EnabledOperatorAuthenticationConfiguration,
} from "./configuration.js";

const base64Url43Pattern = /^[A-Za-z0-9_-]{43}$/;
const pkceVerifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const maximumFutureAuthenticationSkewMilliseconds = 60_000;

export interface OperatorOidcDiscoveryInput {
  readonly clientAuthMethod: "client_secret_basic";
  readonly clientId: string;
  readonly clientSecret: string;
  readonly issuer: URL;
  readonly redirectUri: string;
  readonly timeoutSeconds: number;
}

export interface OperatorOidcAuthorizationChecks {
  readonly expectedNonce: string;
  readonly expectedState: string;
  readonly maxAge: number;
  readonly pkceCodeVerifier: string;
}

export interface OperatorOidcTokenResponse {
  claims(): unknown;
}

export interface OperatorOidcLibrary {
  calculatePkceChallenge(verifier: string): Promise<string>;
  discover(input: OperatorOidcDiscoveryInput): Promise<object>;
  authorizationUrl(configuration: object, parameters: Readonly<Record<string, string>>): URL;
  exchangeAuthorizationCode(
    configuration: object,
    callbackUrl: URL,
    checks: OperatorOidcAuthorizationChecks,
  ): Promise<OperatorOidcTokenResponse>;
  randomNonce(): string;
  randomPkceVerifier(): string;
  serverMetadata(configuration: object): unknown;
}

export interface OperatorOidcAuthorizationRequest {
  readonly authorizationUrl: URL;
  readonly nonce: string;
  readonly pkceVerifier: string;
}

export interface OperatorOidcAuthorizationCompletion {
  readonly callbackUrl: URL;
  readonly nonce: string;
  readonly pkceVerifier: string;
  readonly state: string;
}

export interface AuthenticatedOperatorIdentity {
  readonly authenticatedAt: Date;
  readonly issuer: string;
  readonly subject: string;
}

export interface OperatorOidcClient {
  beginAuthorization(state: string): Promise<OperatorOidcAuthorizationRequest>;
  completeAuthorization(
    completion: OperatorOidcAuthorizationCompletion,
  ): Promise<AuthenticatedOperatorIdentity>;
}

function asOpenidConfiguration(configuration: object): openidClient.Configuration {
  return configuration as openidClient.Configuration;
}

const productionOperatorOidcLibrary: OperatorOidcLibrary = {
  calculatePkceChallenge: openidClient.calculatePKCECodeChallenge,
  async discover(input) {
    return openidClient.discovery(
      input.issuer,
      input.clientId,
      {
        redirect_uris: [input.redirectUri],
        response_types: ["code"],
        token_endpoint_auth_method: input.clientAuthMethod,
      },
      openidClient.ClientSecretBasic(input.clientSecret),
      { timeout: input.timeoutSeconds },
    );
  },
  authorizationUrl(configuration, parameters) {
    return openidClient.buildAuthorizationUrl(asOpenidConfiguration(configuration), parameters);
  },
  async exchangeAuthorizationCode(configuration, callbackUrl, checks) {
    const tokens = await openidClient.authorizationCodeGrant(
      asOpenidConfiguration(configuration),
      callbackUrl,
      {
        expectedNonce: checks.expectedNonce,
        expectedState: checks.expectedState,
        idTokenExpected: true,
        maxAge: checks.maxAge,
        pkceCodeVerifier: checks.pkceCodeVerifier,
      },
    );
    return { claims: () => tokens.claims() };
  },
  randomNonce: openidClient.randomNonce,
  randomPkceVerifier: openidClient.randomPKCECodeVerifier,
  serverMetadata(configuration) {
    return asOpenidConfiguration(configuration).serverMetadata();
  },
};

function invalidOidcConfiguration(): Error {
  return new Error("operator OIDC configuration is invalid");
}

function metadataRecord(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidOidcConfiguration();
  }
  return value as Readonly<Record<string, unknown>>;
}

function validatedHttpsEndpoint(value: unknown): URL {
  if (typeof value !== "string") {
    throw invalidOidcConfiguration();
  }

  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      url.href !== value
    ) {
      throw invalidOidcConfiguration();
    }
    return url;
  } catch {
    throw invalidOidcConfiguration();
  }
}

function optionalStringArrayIncludes(
  metadata: Readonly<Record<string, unknown>>,
  name: string,
  requiredValue: string,
): boolean {
  const value = metadata[name];
  return value === undefined || (Array.isArray(value) && value.includes(requiredValue));
}

function validateProviderMetadata(
  value: unknown,
  expectedIssuer: string,
): { readonly authorizationEndpoint: URL } {
  const metadata = metadataRecord(value);
  if (
    metadata.issuer !== expectedIssuer ||
    !optionalStringArrayIncludes(metadata, "grant_types_supported", "authorization_code") ||
    !optionalStringArrayIncludes(metadata, "response_types_supported", "code") ||
    !optionalStringArrayIncludes(metadata, "scopes_supported", "openid") ||
    !optionalStringArrayIncludes(
      metadata,
      "token_endpoint_auth_methods_supported",
      "client_secret_basic",
    ) ||
    !Array.isArray(metadata.code_challenge_methods_supported) ||
    !metadata.code_challenge_methods_supported.includes("S256")
  ) {
    throw invalidOidcConfiguration();
  }

  const authorizationEndpoint = validatedHttpsEndpoint(metadata.authorization_endpoint);
  validatedHttpsEndpoint(metadata.token_endpoint);
  validatedHttpsEndpoint(metadata.jwks_uri);
  return { authorizationEndpoint };
}

function decodeClientSecret(configuration: EnabledOperatorAuthenticationConfiguration): string {
  const copy = copyOperatorOidcClientSecret(configuration.clientSecret);
  try {
    return copy.toString("ascii");
  } finally {
    copy.fill(0);
    disposeOperatorOidcClientSecret(configuration.clientSecret);
  }
}

function invalidOidcCallback(): Error {
  return new Error("operator OIDC callback is invalid");
}

function validateCallbackUrl(
  callbackUrl: URL,
  configuration: EnabledOperatorAuthenticationConfiguration,
): void {
  const expectedCallback = new URL(configuration.callbackUri);
  const states = callbackUrl.searchParams.getAll("state");
  if (
    callbackUrl.protocol !== "https:" ||
    callbackUrl.username !== "" ||
    callbackUrl.password !== "" ||
    callbackUrl.hash !== "" ||
    callbackUrl.origin !== expectedCallback.origin ||
    callbackUrl.pathname !== expectedCallback.pathname ||
    states.length !== 1
  ) {
    throw invalidOidcCallback();
  }
}

function parseAuthenticatedIdentity(
  claimsValue: unknown,
  configuration: EnabledOperatorAuthenticationConfiguration,
): AuthenticatedOperatorIdentity {
  if (typeof claimsValue !== "object" || claimsValue === null || Array.isArray(claimsValue)) {
    throw invalidOidcCallback();
  }

  const claims = claimsValue as Readonly<Record<string, unknown>>;
  if (
    claims.iss !== configuration.issuer ||
    claims.aud !== configuration.clientId ||
    typeof claims.sub !== "string" ||
    !/^[\x21-\x7e]{1,255}$/.test(claims.sub) ||
    claims.acr !== configuration.requiredMfaAcr ||
    typeof claims.auth_time !== "number" ||
    !Number.isSafeInteger(claims.auth_time) ||
    claims.auth_time <= 0
  ) {
    throw invalidOidcCallback();
  }

  const authenticatedAt = new Date(claims.auth_time * 1_000);
  if (
    Number.isNaN(authenticatedAt.getTime()) ||
    authenticatedAt.getTime() > Date.now() + maximumFutureAuthenticationSkewMilliseconds
  ) {
    throw invalidOidcCallback();
  }

  return {
    authenticatedAt,
    issuer: claims.iss,
    subject: claims.sub,
  };
}

export async function createOperatorOidcClient(
  configuration: EnabledOperatorAuthenticationConfiguration,
  library: OperatorOidcLibrary = productionOperatorOidcLibrary,
): Promise<OperatorOidcClient> {
  let discoveredConfiguration: object;
  try {
    discoveredConfiguration = await library.discover({
      clientAuthMethod: "client_secret_basic",
      clientId: configuration.clientId,
      clientSecret: decodeClientSecret(configuration),
      issuer: new URL(configuration.issuer),
      redirectUri: configuration.callbackUri,
      timeoutSeconds: 10,
    });
  } catch {
    disposeOperatorOidcClientSecret(configuration.clientSecret);
    throw invalidOidcConfiguration();
  }

  const { authorizationEndpoint } = validateProviderMetadata(
    library.serverMetadata(discoveredConfiguration),
    configuration.issuer,
  );

  return {
    async beginAuthorization(state): Promise<OperatorOidcAuthorizationRequest> {
      if (!base64Url43Pattern.test(state)) {
        throw new Error("operator OIDC authorization request is invalid");
      }

      const pkceVerifier = library.randomPkceVerifier();
      const nonce = library.randomNonce();
      if (!pkceVerifierPattern.test(pkceVerifier) || !base64Url43Pattern.test(nonce)) {
        throw new Error("operator OIDC authorization request is invalid");
      }

      const codeChallenge = await library.calculatePkceChallenge(pkceVerifier);
      if (!base64Url43Pattern.test(codeChallenge)) {
        throw new Error("operator OIDC authorization request is invalid");
      }

      const authorizationUrl = library.authorizationUrl(discoveredConfiguration, {
        acr_values: configuration.requiredMfaAcr,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        max_age: "300",
        nonce,
        redirect_uri: configuration.callbackUri,
        response_type: "code",
        scope: "openid",
        state,
      });

      if (
        authorizationUrl.protocol !== "https:" ||
        authorizationUrl.username !== "" ||
        authorizationUrl.password !== "" ||
        authorizationUrl.hash !== "" ||
        authorizationUrl.origin !== authorizationEndpoint.origin ||
        authorizationUrl.pathname !== authorizationEndpoint.pathname
      ) {
        throw new Error("operator OIDC authorization request is invalid");
      }

      return {
        authorizationUrl: new URL(authorizationUrl.href),
        nonce,
        pkceVerifier,
      };
    },

    async completeAuthorization(completion): Promise<AuthenticatedOperatorIdentity> {
      if (
        !base64Url43Pattern.test(completion.state) ||
        !base64Url43Pattern.test(completion.nonce) ||
        !pkceVerifierPattern.test(completion.pkceVerifier)
      ) {
        throw invalidOidcCallback();
      }

      validateCallbackUrl(completion.callbackUrl, configuration);

      try {
        const tokens = await library.exchangeAuthorizationCode(
          discoveredConfiguration,
          completion.callbackUrl,
          {
            expectedNonce: completion.nonce,
            expectedState: completion.state,
            maxAge: 300,
            pkceCodeVerifier: completion.pkceVerifier,
          },
        );
        return parseAuthenticatedIdentity(tokens.claims(), configuration);
      } catch {
        throw invalidOidcCallback();
      }
    },
  };
}
