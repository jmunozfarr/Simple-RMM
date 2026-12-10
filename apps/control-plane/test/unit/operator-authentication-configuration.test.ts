import { describe, expect, it } from "vitest";

import {
  copyOperatorOidcClientSecret,
  disposeOperatorOidcClientSecret,
  loadOperatorAuthenticationConfiguration,
} from "../../src/operator-authentication/configuration.js";

describe("operator authentication configuration", () => {
  const completeEnvironment = {
    REMOTEOPS_OPERATOR_EXTERNAL_ORIGIN: "https://ops.example.test",
    REMOTEOPS_OPERATOR_OIDC_CLIENT_ID: "remoteops-control-plane",
    REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE: "/run/secrets/operator-oidc-client/client-secret",
    REMOTEOPS_OPERATOR_OIDC_ISSUER: "https://identity.example.test/tenant",
    REMOTEOPS_OPERATOR_OIDC_REQUIRED_MFA_ACR: "urn:example:acr:mfa",
  } as const;

  it("keeps operator authentication disabled when every OIDC variable is absent", () => {
    let readCalls = 0;

    const configuration = loadOperatorAuthenticationConfiguration({}, () => {
      readCalls += 1;
      throw new Error("disabled configuration must not read a client secret");
    });

    expect(configuration).toEqual({ enabled: false });
    expect(readCalls).toBe(0);
  });

  it("fails generically when authentication configuration is partial", () => {
    let readCalls = 0;

    expect(() =>
      loadOperatorAuthenticationConfiguration(
        {
          REMOTEOPS_OPERATOR_OIDC_ISSUER: "https://identity.example.test",
        },
        () => {
          readCalls += 1;
          return Buffer.from("must-not-be-read", "utf8");
        },
      ),
    ).toThrowError("operator authentication configuration is incomplete or invalid");
    expect(readCalls).toBe(0);
  });

  it("loads one complete HTTPS OIDC configuration through an opaque secret handle", () => {
    const readerOwnedSecret = Buffer.alloc(43, 0x78);
    const readPaths: string[] = [];

    const configuration = loadOperatorAuthenticationConfiguration(completeEnvironment, (path) => {
      readPaths.push(path);
      return readerOwnedSecret;
    });

    expect(configuration).toMatchObject({
      callbackUri: "https://ops.example.test/auth/callback",
      clientId: "remoteops-control-plane",
      enabled: true,
      externalOrigin: "https://ops.example.test",
      issuer: "https://identity.example.test/tenant",
      requiredMfaAcr: "urn:example:acr:mfa",
      sessionTtlMs: 28_800_000,
      transactionTtlMs: 600_000,
    });
    expect(readPaths).toEqual(["/run/secrets/operator-oidc-client/client-secret"]);
    expect(readerOwnedSecret.every((byte) => byte === 0)).toBe(true);

    if (!configuration.enabled) {
      throw new Error("complete configuration was unexpectedly disabled");
    }

    const copiedSecret = copyOperatorOidcClientSecret(configuration.clientSecret);
    try {
      expect(copiedSecret).toEqual(Buffer.alloc(43, 0x78));
      expect(JSON.stringify(configuration.clientSecret)).toBe("{}");
    } finally {
      copiedSecret.fill(0);
      disposeOperatorOidcClientSecret(configuration.clientSecret);
    }
  });

  it.each([
    [
      "leading issuer whitespace",
      { REMOTEOPS_OPERATOR_OIDC_ISSUER: " https://identity.example.test" },
    ],
    ["non-HTTPS issuer", { REMOTEOPS_OPERATOR_OIDC_ISSUER: "http://identity.example.test" }],
    ["issuer query", { REMOTEOPS_OPERATOR_OIDC_ISSUER: "https://identity.example.test?tenant=a" }],
    [
      "external-origin path",
      { REMOTEOPS_OPERATOR_EXTERNAL_ORIGIN: "https://ops.example.test/path" },
    ],
    [
      "non-HTTPS external origin",
      { REMOTEOPS_OPERATOR_EXTERNAL_ORIGIN: "http://ops.example.test" },
    ],
    ["client identifier whitespace", { REMOTEOPS_OPERATOR_OIDC_CLIENT_ID: "remoteops client" }],
    ["MFA ACR whitespace", { REMOTEOPS_OPERATOR_OIDC_REQUIRED_MFA_ACR: "urn:example:acr mfa" }],
    ["relative secret path", { REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE: "client-secret" }],
    [
      "non-normal secret path",
      {
        REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE:
          "/run/secrets/operator-oidc-client/../operator-oidc-client/client-secret",
      },
    ],
    [
      "alternate normalized secret path",
      {
        REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE:
          "/run/secrets/operator-oidc-client/alternate-client-secret",
      },
    ],
    [
      "former Compose secret path",
      { REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE: "/run/secrets/operator-oidc-client-secret" },
    ],
  ])("rejects %s before reading a client secret", (_name, override) => {
    let readCalls = 0;

    expect(() =>
      loadOperatorAuthenticationConfiguration({ ...completeEnvironment, ...override }, () => {
        readCalls += 1;
        return Buffer.alloc(43, 0x78);
      }),
    ).toThrowError("operator authentication configuration is incomplete or invalid");
    expect(readCalls).toBe(0);
  });

  it.each([
    ["short secret", Buffer.alloc(31, 0x78)],
    ["non-ASCII secret", Buffer.alloc(43, 0xa1)],
    ["line-terminated secret", Buffer.concat([Buffer.alloc(43, 0x78), Buffer.from("\n")])],
  ])("rejects and wipes a %s", (_name, readerOwnedSecret) => {
    expect(() =>
      loadOperatorAuthenticationConfiguration(completeEnvironment, () => readerOwnedSecret),
    ).toThrowError("operator authentication configuration is incomplete or invalid");
    expect(readerOwnedSecret.every((byte) => byte === 0)).toBe(true);
  });

  it("does not expose a secret-file reader failure", () => {
    const sensitiveFailureMarker = "synthetic-provider-client-secret-read-marker";

    expect(() =>
      loadOperatorAuthenticationConfiguration(completeEnvironment, () => {
        throw new Error(sensitiveFailureMarker);
      }),
    ).toThrowError("operator authentication configuration is incomplete or invalid");

    try {
      loadOperatorAuthenticationConfiguration(completeEnvironment, () => {
        throw new Error(sensitiveFailureMarker);
      });
    } catch (error) {
      expect(String(error)).not.toContain(sensitiveFailureMarker);
    }
  });
});
