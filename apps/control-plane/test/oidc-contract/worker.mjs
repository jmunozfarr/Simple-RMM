import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

import { loadOperatorAuthenticationConfiguration } from "../../dist/operator-authentication/configuration.js";
import { createOperatorOidcClient } from "../../dist/operator-authentication/oidc-client.js";
import { OperatorAuthenticationService } from "../../dist/operator-authentication/service.js";

const certificatePath = process.argv[2];
const privateKeyPath = process.argv[3];
if (certificatePath === undefined || privateKeyPath === undefined) {
  throw new Error("operator OIDC live contract input is invalid");
}

const clientId = "remoteops-control-plane";
const clientSecret = "synthetic-client-secret-value-123456789012345";
const redirectUri = "https://ops.example.test/auth/callback";
const requiredMfaAcr = "urn:example:acr:mfa";

const { privateKey: signingKey, publicKey: verificationKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const publicJwk = {
  ...verificationKey.export({ format: "jwk" }),
  alg: "RS256",
  kid: "synthetic-signing-key",
  use: "sig",
};
let expectedCodeChallenge;
let expectedNonce;
let expectedAuthorizationCode;
let codeUsed = false;
let issuer;
let tokenClaimOverrides = {};
let tokenRequests = 0;

function json(response, statusCode, value) {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "content-type": "application/json",
  });
  response.end(body);
}

function signedIdToken() {
  const now = Math.floor(Date.now() / 1_000);
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", kid: publicJwk.kid, typ: "JWT" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      acr: requiredMfaAcr,
      aud: clientId,
      auth_time: now,
      exp: now + 300,
      iat: now,
      iss: issuer,
      nonce: expectedNonce,
      sub: "synthetic-operator-subject",
      ...tokenClaimOverrides,
    }),
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256")
    .update(signingInput)
    .end()
    .sign(signingKey)
    .toString("base64url");
  return `${signingInput}.${signature}`;
}

async function requestBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 16_384) {
      throw new Error("operator OIDC token request is oversized");
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const server = createServer(
  {
    cert: readFileSync(certificatePath),
    key: readFileSync(privateKeyPath),
    minVersion: "TLSv1.2",
  },
  async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", issuer);
      if (request.method === "GET" && url.pathname.includes(".well-known/openid-configuration")) {
        json(response, 200, {
          authorization_endpoint: `${issuer}/authorize`,
          code_challenge_methods_supported: ["S256"],
          grant_types_supported: ["authorization_code"],
          id_token_signing_alg_values_supported: ["RS256"],
          issuer,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ["code"],
          scopes_supported: ["openid"],
          subject_types_supported: ["public"],
          token_endpoint: `${issuer}/token`,
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/tenant/jwks") {
        json(response, 200, { keys: [publicJwk] });
        return;
      }
      if (request.method === "POST" && url.pathname === "/tenant/token") {
        tokenRequests += 1;
        const authorization = request.headers.authorization;
        const basicCredentials =
          authorization === undefined
            ? ""
            : Buffer.from(authorization.replace(/^basic\s+/iu, ""), "base64").toString("utf8");
        const basicSeparator = basicCredentials.indexOf(":");
        const basicClientId = new URLSearchParams(
          `value=${basicCredentials.slice(0, Math.max(basicSeparator, 0))}`,
        ).get("value");
        const basicClientSecret = new URLSearchParams(
          `value=${basicSeparator === -1 ? "" : basicCredentials.slice(basicSeparator + 1)}`,
        ).get("value");
        const body = new URLSearchParams(await requestBody(request));
        const verifier = body.get("code_verifier");
        const verifierChallenge =
          verifier === null
            ? ""
            : createHash("sha256").update(verifier).digest().toString("base64url");
        if (
          basicClientId !== clientId ||
          basicClientSecret !== clientSecret ||
          body.get("grant_type") !== "authorization_code" ||
          body.get("redirect_uri") !== redirectUri ||
          body.get("code") !== expectedAuthorizationCode ||
          verifierChallenge !== expectedCodeChallenge ||
          codeUsed
        ) {
          json(response, 400, { error: "invalid_grant" });
          return;
        }
        codeUsed = true;
        json(response, 200, {
          access_token: "synthetic-access-token",
          expires_in: 300,
          id_token: signedIdToken(),
          token_type: "Bearer",
        });
        return;
      }
      json(response, 404, { error: "not_found" });
    } catch {
      json(response, 400, { error: "invalid_request" });
    }
  },
);

await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});

try {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("operator OIDC live contract listener address is invalid");
  }
  issuer = `https://127.0.0.1:${address.port}/tenant`;
  function enabledConfiguration() {
    const configuration = loadOperatorAuthenticationConfiguration(
      {
        REMOTEOPS_OPERATOR_EXTERNAL_ORIGIN: "https://ops.example.test",
        REMOTEOPS_OPERATOR_OIDC_CLIENT_ID: clientId,
        REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE:
          "/run/secrets/operator-oidc-client/client-secret",
        REMOTEOPS_OPERATOR_OIDC_ISSUER: issuer,
        REMOTEOPS_OPERATOR_OIDC_REQUIRED_MFA_ACR: requiredMfaAcr,
      },
      () => Buffer.from(clientSecret, "ascii"),
    );
    if (!configuration.enabled) {
      throw new Error("operator OIDC live contract configuration is disabled");
    }
    return configuration;
  }

  async function startJourney(label, overrides = {}) {
    tokenClaimOverrides = overrides.claims ?? {};
    tokenRequests = 0;
    codeUsed = false;
    expectedAuthorizationCode = `synthetic-authorization-code-${label}`;

    const client = await createOperatorOidcClient(enabledConfiguration());
    const state = "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s";
    const authorization = await client.beginAuthorization(state);
    expectedCodeChallenge = authorization.authorizationUrl.searchParams.get("code_challenge");
    expectedNonce = authorization.nonce;
    assert.ok(expectedCodeChallenge);

    let createdSessions = 0;
    let transactionConsumed = false;
    const repository = {
      async consumeTransaction() {
        if (transactionConsumed) {
          return undefined;
        }
        transactionConsumed = true;
        return {
          nonce: authorization.nonce,
          pkceVerifier: overrides.pkceVerifier ?? authorization.pkceVerifier,
        };
      },
      async createSession() {
        createdSessions += 1;
        return true;
      },
    };
    const service = new OperatorAuthenticationService(
      repository,
      client,
      "https://ops.example.test",
    );
    const callbackUrl = new URL(redirectUri);
    callbackUrl.searchParams.set("code", expectedAuthorizationCode);
    callbackUrl.searchParams.set("state", overrides.callbackState ?? state);
    return {
      authorization,
      callbackUrl,
      client,
      complete: () =>
        service.completeLogin({
          callbackUrl,
          rawHeaders: ["Cookie", `__Host-remoteops-oidc-transaction=${state}`],
        }),
      createdSessions: () => createdSessions,
      service,
    };
  }

  const positive = await startJourney("positive");
  assert.equal(positive.authorization.authorizationUrl.origin, new URL(issuer).origin);
  assert.equal(positive.authorization.authorizationUrl.pathname, "/tenant/authorize");
  assert.equal(
    positive.authorization.authorizationUrl.searchParams.get("state"),
    "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s",
  );
  assert.equal(
    positive.authorization.authorizationUrl.searchParams.get("nonce"),
    positive.authorization.nonce,
  );
  assert.equal(
    positive.authorization.authorizationUrl.searchParams.get("code_challenge_method"),
    "S256",
  );
  assert.equal(
    positive.authorization.authorizationUrl.searchParams.get("acr_values"),
    requiredMfaAcr,
  );
  assert.equal(positive.authorization.authorizationUrl.searchParams.get("max_age"), "300");
  const identity = await positive.complete();
  assert.equal(identity.sessionCookie.name, "__Host-remoteops-session");
  assert.equal(positive.createdSessions(), 1);
  assert.equal(tokenRequests, 1);
  await assert.rejects(positive.complete(), /operator authentication failed/);
  assert.equal(positive.createdSessions(), 1);
  assert.equal(tokenRequests, 1);

  const failures = [
    ["wrong issuer", { claims: { iss: `${issuer}/attacker` } }],
    ["wrong audience", { claims: { aud: "attacker-control-plane" } }],
    ["missing audience", { claims: { aud: undefined } }],
    ["wrong array audience", { claims: { aud: ["attacker-control-plane"] } }],
    ["mixed audience", { claims: { aud: [clientId, "attacker-control-plane"] } }],
    ["wrong state", { callbackState: "zc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc0" }],
    ["wrong nonce", { claims: { nonce: "N".repeat(43) } }],
    ["wrong MFA ACR", { claims: { acr: "urn:example:acr:password" } }],
    ["missing MFA ACR", { claims: { acr: undefined } }],
    ["stale authentication", { claims: { auth_time: Math.floor(Date.now() / 1_000) - 3_600 } }],
    ["missing authentication freshness", { claims: { auth_time: undefined } }],
    [
      "materially future authentication",
      { claims: { auth_time: Math.floor(Date.now() / 1_000) + 3_600 } },
    ],
  ];

  for (const [label, overrides] of failures) {
    const journey = await startJourney(label, overrides);
    await assert.rejects(journey.complete(), (error) => {
      assert.equal(error instanceof Error ? error.message : "", "operator authentication failed");
      return true;
    });
    assert.equal(journey.createdSessions(), 0);
    assert.equal(tokenRequests, label === "wrong state" ? 0 : 1);
  }

  const directWrongState = await startJourney("direct-wrong-state");
  const directWrongStateCallback = new URL(directWrongState.callbackUrl);
  directWrongStateCallback.searchParams.set("state", "zc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc0");
  await assert.rejects(
    directWrongState.client.completeAuthorization({
      callbackUrl: directWrongStateCallback,
      nonce: directWrongState.authorization.nonce,
      pkceVerifier: directWrongState.authorization.pkceVerifier,
      state: "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s",
    }),
    /operator OIDC callback is invalid/,
  );
  assert.equal(directWrongState.createdSessions(), 0);
  assert.equal(tokenRequests, 0);

  const invalidPkce = await startJourney("invalid-pkce", { pkceVerifier: "A".repeat(43) });
  await assert.rejects(invalidPkce.complete(), /operator authentication failed/);
  assert.equal(invalidPkce.createdSessions(), 0);
  assert.equal(tokenRequests, 1);

  process.stdout.write("operator OIDC live contract passed\n");
} finally {
  await new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}
