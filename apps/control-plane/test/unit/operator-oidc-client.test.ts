import { describe, expect, it, vi } from "vitest";

import { loadOperatorAuthenticationConfiguration } from "../../src/operator-authentication/configuration.js";
import {
  createOperatorOidcClient,
  type OperatorOidcLibrary,
} from "../../src/operator-authentication/oidc-client.js";

function enabledConfiguration() {
  const configuration = loadOperatorAuthenticationConfiguration(
    {
      REMOTEOPS_OPERATOR_EXTERNAL_ORIGIN: "https://ops.example.test",
      REMOTEOPS_OPERATOR_OIDC_CLIENT_ID: "remoteops-control-plane",
      REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE: "/run/secrets/operator-oidc-client/client-secret",
      REMOTEOPS_OPERATOR_OIDC_ISSUER: "https://identity.example.test/tenant",
      REMOTEOPS_OPERATOR_OIDC_REQUIRED_MFA_ACR: "urn:example:acr:mfa",
    },
    () => Buffer.alloc(43, 0x78),
  );

  if (!configuration.enabled) {
    throw new Error("test authentication configuration was unexpectedly disabled");
  }
  return configuration;
}

function providerMetadata() {
  return {
    authorization_endpoint: "https://identity.example.test/tenant/authorize",
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code"],
    issuer: "https://identity.example.test/tenant",
    jwks_uri: "https://identity.example.test/tenant/jwks",
    response_types_supported: ["code"],
    scopes_supported: ["openid"],
    token_endpoint: "https://identity.example.test/tenant/token",
  };
}

describe("operator OIDC client", () => {
  it("discovers one confidential client and builds a PKCE, state, nonce, recent-MFA request", async () => {
    const discoveredConfiguration = Object.freeze({});
    const discoveryInputs: unknown[] = [];
    const authorizationInputs: unknown[] = [];
    const library: OperatorOidcLibrary = {
      async calculatePkceChallenge(verifier) {
        expect(verifier).toBe("A".repeat(43));
        return "C".repeat(43);
      },
      async discover(input) {
        discoveryInputs.push({ ...input, clientSecret: "[REDACTED]" });
        expect(input.clientSecret).toBe("x".repeat(43));
        return discoveredConfiguration;
      },
      authorizationUrl(configuration, parameters) {
        authorizationInputs.push({ configuration, parameters });
        return new URL("https://identity.example.test/tenant/authorize?request=opaque");
      },
      async exchangeAuthorizationCode() {
        throw new Error("unexpected exchange");
      },
      randomNonce: () => "B".repeat(43),
      randomPkceVerifier: () => "A".repeat(43),
      serverMetadata: () => providerMetadata(),
    };

    const client = await createOperatorOidcClient(enabledConfiguration(), library);
    const authorization = await client.beginAuthorization("S".repeat(43));

    expect(discoveryInputs).toEqual([
      {
        clientAuthMethod: "client_secret_basic",
        clientId: "remoteops-control-plane",
        clientSecret: "[REDACTED]",
        issuer: new URL("https://identity.example.test/tenant"),
        redirectUri: "https://ops.example.test/auth/callback",
        timeoutSeconds: 10,
      },
    ]);
    expect(authorization).toEqual({
      authorizationUrl: new URL("https://identity.example.test/tenant/authorize?request=opaque"),
      nonce: "B".repeat(43),
      pkceVerifier: "A".repeat(43),
    });
    expect(authorizationInputs).toEqual([
      {
        configuration: discoveredConfiguration,
        parameters: {
          acr_values: "urn:example:acr:mfa",
          code_challenge: "C".repeat(43),
          code_challenge_method: "S256",
          max_age: "300",
          nonce: "B".repeat(43),
          redirect_uri: "https://ops.example.test/auth/callback",
          response_type: "code",
          scope: "openid",
          state: "S".repeat(43),
        },
      },
    ]);
  });

  it("exchanges a trusted callback with state, nonce, PKCE, recency, and exact MFA checks", async () => {
    const discoveredConfiguration = Object.freeze({});
    const exchangeInputs: unknown[] = [];
    const library: OperatorOidcLibrary = {
      calculatePkceChallenge: async () => {
        throw new Error("unexpected challenge calculation");
      },
      async discover() {
        return discoveredConfiguration;
      },
      authorizationUrl() {
        throw new Error("unexpected authorization URL");
      },
      async exchangeAuthorizationCode(configuration, callbackUrl, checks) {
        exchangeInputs.push({ callbackUrl, checks, configuration });
        return {
          claims: () => ({
            acr: "urn:example:acr:mfa",
            aud: "remoteops-control-plane",
            auth_time: 1_785_934_800,
            iss: "https://identity.example.test/tenant",
            sub: "operator-subject",
          }),
        };
      },
      randomNonce: () => {
        throw new Error("unexpected nonce generation");
      },
      randomPkceVerifier: () => {
        throw new Error("unexpected PKCE generation");
      },
      serverMetadata: () => providerMetadata(),
    };

    const client = await createOperatorOidcClient(enabledConfiguration(), library);
    const callbackUrl = new URL(
      `https://ops.example.test/auth/callback?code=opaque-code&state=${"S".repeat(43)}`,
    );

    await expect(
      client.completeAuthorization({
        callbackUrl,
        nonce: "B".repeat(43),
        pkceVerifier: "A".repeat(43),
        state: "S".repeat(43),
      }),
    ).resolves.toEqual({
      authenticatedAt: new Date("2026-08-05T13:00:00.000Z"),
      issuer: "https://identity.example.test/tenant",
      subject: "operator-subject",
    });

    expect(exchangeInputs).toEqual([
      {
        callbackUrl,
        checks: {
          expectedNonce: "B".repeat(43),
          expectedState: "S".repeat(43),
          maxAge: 300,
          pkceCodeVerifier: "A".repeat(43),
        },
        configuration: discoveredConfiguration,
      },
    ]);
  });

  it("passes a direct callback state mismatch to the OIDC exchange validation", async () => {
    const discoveredConfiguration = Object.freeze({});
    const exchangeInputs: unknown[] = [];
    const library: OperatorOidcLibrary = {
      calculatePkceChallenge: async () => {
        throw new Error("unexpected challenge calculation");
      },
      async discover() {
        return discoveredConfiguration;
      },
      authorizationUrl() {
        throw new Error("unexpected authorization URL");
      },
      async exchangeAuthorizationCode(configuration, callbackUrl, checks) {
        exchangeInputs.push({ callbackUrl, checks, configuration });
        return {
          claims: () => ({
            acr: "urn:example:acr:mfa",
            aud: "remoteops-control-plane",
            auth_time: 1_785_934_800,
            iss: "https://identity.example.test/tenant",
            sub: "operator-subject",
          }),
        };
      },
      randomNonce: () => {
        throw new Error("unexpected nonce generation");
      },
      randomPkceVerifier: () => {
        throw new Error("unexpected PKCE generation");
      },
      serverMetadata: () => providerMetadata(),
    };
    const client = await createOperatorOidcClient(enabledConfiguration(), library);
    const expectedState = "S".repeat(43);
    const callbackUrl = new URL(
      `https://ops.example.test/auth/callback?code=opaque-code&state=${"T".repeat(43)}`,
    );

    await expect(
      client.completeAuthorization({
        callbackUrl,
        nonce: "B".repeat(43),
        pkceVerifier: "A".repeat(43),
        state: expectedState,
      }),
    ).resolves.toEqual({
      authenticatedAt: new Date("2026-08-05T13:00:00.000Z"),
      issuer: "https://identity.example.test/tenant",
      subject: "operator-subject",
    });

    expect(exchangeInputs).toEqual([
      {
        callbackUrl,
        checks: {
          expectedNonce: "B".repeat(43),
          expectedState,
          maxAge: 300,
          pkceCodeVerifier: "A".repeat(43),
        },
        configuration: discoveredConfiguration,
      },
    ]);
  });

  it.each([
    ["issuer", { issuer: "https://attacker.example.test/tenant" }],
    [
      "authorization endpoint",
      { authorization_endpoint: "http://identity.example.test/authorize" },
    ],
    ["PKCE support", { code_challenge_methods_supported: ["plain"] }],
  ])("rejects untrusted provider %s metadata", async (_name, override) => {
    const discoveredConfiguration = Object.freeze({});
    const library: OperatorOidcLibrary = {
      async calculatePkceChallenge() {
        throw new Error("unexpected challenge calculation");
      },
      async discover() {
        return discoveredConfiguration;
      },
      authorizationUrl() {
        throw new Error("unexpected authorization URL");
      },
      async exchangeAuthorizationCode() {
        throw new Error("unexpected exchange");
      },
      randomNonce: () => "B".repeat(43),
      randomPkceVerifier: () => "A".repeat(43),
      serverMetadata: () => ({ ...providerMetadata(), ...override }),
    };

    await expect(createOperatorOidcClient(enabledConfiguration(), library)).rejects.toThrowError(
      "operator OIDC configuration is invalid",
    );
  });

  it("normalizes callback tampering, provider errors, and invalid identity claims", async () => {
    const discoveredConfiguration = Object.freeze({});
    const sensitiveProviderFailure = "provider access token leaked";
    const validClaims: Readonly<Record<string, unknown>> = {
      acr: "urn:example:acr:mfa",
      aud: "remoteops-control-plane",
      auth_time: 1_785_934_800,
      iss: "https://identity.example.test/tenant",
      sub: "operator-subject",
    };
    let claims = validClaims;
    let providerFailure = false;
    const library: OperatorOidcLibrary = {
      async calculatePkceChallenge() {
        throw new Error("unexpected challenge calculation");
      },
      async discover() {
        return discoveredConfiguration;
      },
      authorizationUrl() {
        throw new Error("unexpected authorization URL");
      },
      async exchangeAuthorizationCode(_configuration, callbackUrl, checks) {
        if (providerFailure) {
          throw new Error(sensitiveProviderFailure);
        }
        if (callbackUrl.searchParams.get("state") !== checks.expectedState) {
          throw new Error("OIDC state validation failed");
        }
        return { claims: () => claims };
      },
      randomNonce: () => {
        throw new Error("unexpected nonce generation");
      },
      randomPkceVerifier: () => {
        throw new Error("unexpected PKCE generation");
      },
      serverMetadata: () => providerMetadata(),
    };
    const client = await createOperatorOidcClient(enabledConfiguration(), library);
    const completion = {
      callbackUrl: new URL(
        `https://ops.example.test/auth/callback?code=opaque&state=${"S".repeat(43)}`,
      ),
      nonce: "B".repeat(43),
      pkceVerifier: "A".repeat(43),
      state: "S".repeat(43),
    };

    for (const callbackUrl of [
      new URL(`https://attacker.example.test/auth/callback?code=opaque&state=${"S".repeat(43)}`),
      new URL(`https://ops.example.test/auth/callback?code=opaque&state=${"T".repeat(43)}`),
    ]) {
      await expect(
        client.completeAuthorization({ ...completion, callbackUrl }),
      ).rejects.toThrowError("operator OIDC callback is invalid");
    }

    for (claims of [
      { ...validClaims, iss: "https://attacker.example.test/tenant" },
      { ...validClaims, aud: "attacker-control-plane" },
      { ...validClaims, aud: undefined },
      { ...validClaims, aud: ["attacker-control-plane"] },
      { ...validClaims, aud: ["remoteops-control-plane", "attacker-control-plane"] },
      { ...validClaims, acr: "urn:example:acr:password" },
      { ...validClaims, sub: "operator subject" },
      { ...validClaims, auth_time: "1785934800" },
    ]) {
      await expect(client.completeAuthorization(completion)).rejects.toThrowError(
        "operator OIDC callback is invalid",
      );
    }

    providerFailure = true;
    await expect(client.completeAuthorization(completion)).rejects.toThrowError(
      "operator OIDC callback is invalid",
    );
    await client.completeAuthorization(completion).catch((error: unknown) => {
      expect(String(error)).not.toContain(sensitiveProviderFailure);
    });
  });

  it("rejects a materially future authentication time before a session can be created", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-05T13:00:00.000Z"));

    try {
      const discoveredConfiguration = Object.freeze({});
      const library: OperatorOidcLibrary = {
        calculatePkceChallenge: async () => {
          throw new Error("unexpected challenge calculation");
        },
        async discover() {
          return discoveredConfiguration;
        },
        authorizationUrl() {
          throw new Error("unexpected authorization URL");
        },
        async exchangeAuthorizationCode() {
          return {
            claims: () => ({
              acr: "urn:example:acr:mfa",
              aud: "remoteops-control-plane",
              auth_time: 1_785_934_920,
              iss: "https://identity.example.test/tenant",
              sub: "operator-subject",
            }),
          };
        },
        randomNonce: () => {
          throw new Error("unexpected nonce generation");
        },
        randomPkceVerifier: () => {
          throw new Error("unexpected PKCE generation");
        },
        serverMetadata: () => providerMetadata(),
      };
      const client = await createOperatorOidcClient(enabledConfiguration(), library);

      await expect(
        client.completeAuthorization({
          callbackUrl: new URL(
            `https://ops.example.test/auth/callback?code=opaque-code&state=${"S".repeat(43)}`,
          ),
          nonce: "B".repeat(43),
          pkceVerifier: "A".repeat(43),
          state: "S".repeat(43),
        }),
      ).rejects.toThrowError("operator OIDC callback is invalid");
    } finally {
      vi.useRealTimers();
    }
  });
});
