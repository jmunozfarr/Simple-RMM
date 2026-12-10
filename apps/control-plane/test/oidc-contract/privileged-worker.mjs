import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest, createServer } from "node:https";

import { Pool } from "pg";

import { createApp } from "../../dist/app.js";
import { DevicePresenceRepository } from "../../dist/device-presence/repository.js";
import { IncidentRepository } from "../../dist/incidents/repository.js";
import { AssetRepository } from "../../dist/inventory/asset-repository.js";
import {
  disposeOperatorOidcClientSecret,
  loadOperatorAuthenticationConfiguration,
} from "../../dist/operator-authentication/configuration.js";
import { createOperatorOidcClient } from "../../dist/operator-authentication/oidc-client.js";
import { OperatorAuthenticationRepository } from "../../dist/operator-authentication/repository.js";
import { OperatorAuthenticationService } from "../../dist/operator-authentication/service.js";
import { RemoteJobRepository } from "../../dist/remote-jobs/repository.js";
import { SiteRepository } from "../../dist/inventory/site-repository.js";
import { createMembershipAuthorizationPolicy } from "../../dist/tenant-authorization/policy.js";

const certificatePath = process.argv[2];
const privateKeyPath = process.argv[3];
if (certificatePath === undefined || privateKeyPath === undefined) {
  throw new Error("operator OIDC browser-session contract input is invalid");
}
const partialLoginFault = process.env.REMOTEOPS_OIDC_CONTRACT_PARTIAL_LOGIN_FAULT;
if (
  partialLoginFault !== undefined &&
  !["wrong-status", "missing-cookie", "malformed-cookie"].includes(partialLoginFault)
) {
  throw new Error("operator OIDC browser-session partial-login fault is invalid");
}

const clientId = "remoteops-control-plane";
const clientSecret = "browser-contract-client-secret-value-123456789";
const requiredMfaAcr = "urn:example:acr:mfa";
const externalOrigin = "https://ops.example.test";
const subject = `browser-operator-${randomUUID()}`;
const userId = randomUUID();
const organizationId = randomUUID();
const { privateKey: signingKey, publicKey: verificationKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const publicJwk = {
  ...verificationKey.export({ format: "jwk" }),
  alg: "RS256",
  kid: "browser-contract-signing-key",
  use: "sig",
};

let issuer;
const authorizationCodes = new Map();
const fixtureOwnedTransactionStateDigests = [];

function requiredEnvironment(name) {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`missing required privileged integration configuration: ${name}`);
  }
  return value;
}

function createRuntimePool() {
  return new Pool({
    database: requiredEnvironment("REMOTEOPS_RUNTIME_DATABASE_NAME"),
    host: requiredEnvironment("REMOTEOPS_RUNTIME_DATABASE_HOST"),
    password: readFileSync(
      requiredEnvironment("REMOTEOPS_RUNTIME_DATABASE_SECRET_FILE"),
      "utf8",
    ).trim(),
    port: Number(requiredEnvironment("REMOTEOPS_RUNTIME_DATABASE_PORT")),
    user: requiredEnvironment("REMOTEOPS_RUNTIME_DATABASE_USER"),
  });
}

function createMigratorPool() {
  const secretPath = requiredEnvironment("REMOTEOPS_MIGRATOR_DATABASE_SECRET_FILE");
  if (secretPath !== "/run/secrets/database-migrator/password") {
    throw new Error("the migrator credential must use the dedicated mounted secret file");
  }
  return new Pool({
    database: requiredEnvironment("REMOTEOPS_MIGRATOR_DATABASE_NAME"),
    host: requiredEnvironment("REMOTEOPS_MIGRATOR_DATABASE_HOST"),
    password: readFileSync(secretPath, "utf8").trim(),
    port: Number(requiredEnvironment("REMOTEOPS_MIGRATOR_DATABASE_PORT")),
    user: requiredEnvironment("REMOTEOPS_MIGRATOR_DATABASE_USER"),
  });
}

function asError(error, fallback) {
  return error instanceof Error ? error : new Error(fallback, { cause: error });
}

function throwFailures(primaryFailure, teardownFailures, message) {
  if (primaryFailure !== undefined && teardownFailures.length > 0) {
    throw new AggregateError(
      [primaryFailure, ...teardownFailures],
      `${message} and teardown failed`,
    );
  }
  if (primaryFailure !== undefined) {
    throw primaryFailure;
  }
  if (teardownFailures.length === 1) {
    const [failure] = teardownFailures;
    if (failure !== undefined) {
      throw failure;
    }
  }
  if (teardownFailures.length > 1) {
    throw new AggregateError(teardownFailures, `${message} teardown failed`);
  }
}

function sendJson(response, statusCode, value) {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "content-type": "application/json",
  });
  response.end(body);
}

async function requestBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 16_384) {
      throw new Error("operator OIDC browser contract token request is oversized");
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function signedIdToken(nonce) {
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
      nonce,
      sub: subject,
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

function requiredParameter(parameters, name) {
  const value = parameters.get(name);
  if (value === null || value.length === 0) {
    throw new Error(`operator OIDC browser contract authorize request omitted ${name}`);
  }
  return value;
}

function parseBasicAuthorization(value) {
  if (value === undefined || !/^basic\s+/iu.test(value)) {
    return undefined;
  }
  const decoded = Buffer.from(value.replace(/^basic\s+/iu, ""), "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator === -1) {
    return undefined;
  }
  return {
    clientId: decodeURIComponent(decoded.slice(0, separator)),
    clientSecret: decodeURIComponent(decoded.slice(separator + 1)),
  };
}

function getSetCookies(response) {
  const value = response.headers["set-cookie"];
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function cookieFromSetCookies(cookies, name) {
  const cookie = cookies.find((value) => value.startsWith(`${name}=`));
  if (cookie === undefined) {
    throw new Error(`operator OIDC browser contract response omitted ${name}`);
  }
  return cookie.slice(0, cookie.indexOf(";"));
}

function applyPartialLoginFault(login, fault) {
  if (fault === undefined) {
    return login;
  }
  if (fault === "wrong-status") {
    return { ...login, statusCode: 500 };
  }

  const headers = { ...login.headers };
  const transactionCookieName = "__Host-remoteops-oidc-transaction=";
  const setCookies = getSetCookies(login);
  if (fault === "missing-cookie") {
    headers["set-cookie"] = setCookies.filter(
      (cookie) => !cookie.startsWith(transactionCookieName),
    );
  } else {
    headers["set-cookie"] = setCookies.map((cookie) =>
      cookie.startsWith(transactionCookieName)
        ? "__Host-remoteops-oidc-transaction=invalid; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax"
        : cookie,
    );
  }
  return { ...login, headers };
}

function disposeTransactionStateDigests(digests, failures, label) {
  for (const digest of digests) {
    try {
      digest.fill(0);
    } catch (error) {
      failures.push(asError(error, label));
    }
  }
  digests.length = 0;
}

async function snapshotTransactionStateDigests(client) {
  const result = await client.query(
    "SELECT state_digest FROM remoteops.operator_authentication_transactions ORDER BY encode(state_digest, 'hex')",
  );
  const digests = [];
  try {
    for (const row of result.rows) {
      if (!Buffer.isBuffer(row.state_digest) || row.state_digest.byteLength !== 32) {
        throw new Error("operator OIDC browser transaction snapshot is invalid");
      }
      digests.push(Buffer.from(row.state_digest));
    }
    return digests;
  } catch (error) {
    disposeTransactionStateDigests(
      digests,
      [],
      "operator OIDC browser transaction snapshot disposal failed",
    );
    throw error;
  }
}

async function captureFixtureOwnedTransactionStateDigests(client, beforeRequest) {
  const afterRequest = await snapshotTransactionStateDigests(client);
  const snapshotFailures = [];
  try {
    const created = afterRequest.filter(
      (candidate) => !beforeRequest.some((existing) => existing.equals(candidate)),
    );
    if (created.length !== 1) {
      throw new Error("operator OIDC browser transaction ownership is ambiguous");
    }
    return created.map((digest) => Buffer.from(digest));
  } finally {
    disposeTransactionStateDigests(
      afterRequest,
      snapshotFailures,
      "operator OIDC browser transaction snapshot disposal failed",
    );
    if (snapshotFailures.length > 0) {
      throwFailures(
        undefined,
        snapshotFailures,
        "operator OIDC browser transaction snapshot cleanup",
      );
    }
  }
}

function isExpectedPartialLoginFailure(error, fault) {
  if (!(error instanceof Error)) {
    return false;
  }
  if (fault === "wrong-status") {
    return (
      error.name === "AssertionError" &&
      error.message.includes("500") &&
      error.message.includes("303")
    );
  }
  if (fault === "missing-cookie") {
    return (
      error.message ===
      "operator OIDC browser contract response omitted __Host-remoteops-oidc-transaction"
    );
  }
  return (
    error.name === "AssertionError" &&
    error.message.includes("did not match the regular expression")
  );
}

function requestRedirect(url) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      url,
      {
        ca: readFileSync(certificatePath),
        method: "GET",
        rejectUnauthorized: true,
      },
      (response) => {
        response.resume();
        const location = response.headers.location;
        if (response.statusCode !== 303 || typeof location !== "string") {
          reject(
            new Error("operator OIDC browser contract authorization endpoint did not redirect"),
          );
          return;
        }
        resolve(location);
      },
    );
    request.once("error", reject);
    request.end();
  });
}

function requestApplication(origin, input) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      new URL(input.url, origin),
      {
        ca: readFileSync(certificatePath),
        headers: input.headers,
        method: input.method,
        rejectUnauthorized: true,
      },
      (response) => {
        response.resume();
        response.once("end", () => {
          resolve({
            headers: response.headers,
            statusCode: response.statusCode ?? 0,
          });
        });
      },
    );
    request.once("error", reject);
    request.end();
  });
}

async function cleanupFixture(client, stateDigests) {
  const failures = [];
  const remove = async (statement, values, label) => {
    try {
      await client.query(statement, values);
    } catch (error) {
      failures.push(asError(error, label));
    }
  };

  await remove(
    "DELETE FROM remoteops.operator_sessions WHERE issuer = $1 AND subject = $2",
    [issuer, subject],
    "operator session cleanup failed",
  );
  for (const stateDigest of stateDigests) {
    await remove(
      "DELETE FROM remoteops.operator_authentication_transactions WHERE state_digest = $1",
      [stateDigest],
      "operator transaction cleanup failed",
    );
  }
  await remove(
    "DELETE FROM remoteops.operator_identities WHERE issuer = $1 AND subject = $2",
    [issuer, subject],
    "operator identity cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.organization_memberships WHERE organization_id = $1 AND user_id = $2",
    [organizationId, userId],
    "operator membership cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.users WHERE id = $1",
    [userId],
    "operator user cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.organizations WHERE id = $1",
    [organizationId],
    "operator organization cleanup failed",
  );
  throwFailures(undefined, failures, "operator OIDC browser fixture cleanup");
}

async function verifyFixtureAbsent(stateDigests) {
  const failures = [];
  let verificationPool;
  let verificationClient;
  const verify = async (statement, values, label) => {
    if (verificationClient === undefined) {
      return;
    }
    try {
      const result = await verificationClient.query(statement, values);
      assert.deepEqual(result.rows, [{ count: "0" }]);
    } catch (error) {
      failures.push(asError(error, label));
    }
  };

  try {
    verificationPool = createMigratorPool();
    verificationClient = await verificationPool.connect();
  } catch (error) {
    failures.push(asError(error, "operator OIDC browser fixture verification connection failed"));
  }

  await verify(
    "SELECT count(*)::text AS count FROM remoteops.operator_sessions WHERE issuer = $1 AND subject = $2",
    [issuer, subject],
    "operator OIDC browser session absence verification failed",
  );
  for (const stateDigest of stateDigests) {
    await verify(
      "SELECT count(*)::text AS count FROM remoteops.operator_authentication_transactions WHERE state_digest = $1",
      [stateDigest],
      "operator OIDC browser transaction absence verification failed",
    );
  }
  await verify(
    "SELECT count(*)::text AS count FROM remoteops.operator_identities WHERE issuer = $1 AND subject = $2",
    [issuer, subject],
    "operator OIDC browser identity absence verification failed",
  );
  await verify(
    "SELECT count(*)::text AS count FROM remoteops.organization_memberships WHERE organization_id = $1 AND user_id = $2",
    [organizationId, userId],
    "operator OIDC browser membership absence verification failed",
  );
  await verify(
    "SELECT count(*)::text AS count FROM remoteops.users WHERE id = $1",
    [userId],
    "operator OIDC browser user absence verification failed",
  );
  await verify(
    "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = $1",
    [organizationId],
    "operator OIDC browser organization absence verification failed",
  );

  if (verificationClient !== undefined) {
    try {
      verificationClient.release();
    } catch (error) {
      failures.push(asError(error, "operator OIDC browser fixture verification release failed"));
    }
  }
  if (verificationPool !== undefined) {
    try {
      await verificationPool.end();
    } catch (error) {
      failures.push(
        asError(error, "operator OIDC browser fixture verification pool shutdown failed"),
      );
    }
  }

  throwFailures(undefined, failures, "operator OIDC browser fixture absence verification");
}

const provider = createServer(
  {
    cert: readFileSync(certificatePath),
    key: readFileSync(privateKeyPath),
    minVersion: "TLSv1.2",
  },
  async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", issuer);
      if (request.method === "GET" && url.pathname.includes(".well-known/openid-configuration")) {
        sendJson(response, 200, {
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
        sendJson(response, 200, { keys: [publicJwk] });
        return;
      }
      if (request.method === "GET" && url.pathname === "/tenant/authorize") {
        const parameters = url.searchParams;
        assert.equal(requiredParameter(parameters, "client_id"), clientId);
        assert.equal(requiredParameter(parameters, "response_type"), "code");
        assert.equal(
          requiredParameter(parameters, "redirect_uri"),
          `${externalOrigin}/auth/callback`,
        );
        assert.equal(requiredParameter(parameters, "scope"), "openid");
        assert.equal(requiredParameter(parameters, "acr_values"), requiredMfaAcr);
        assert.equal(requiredParameter(parameters, "max_age"), "300");
        assert.equal(requiredParameter(parameters, "code_challenge_method"), "S256");
        const code = `browser-contract-code-${randomUUID()}`;
        authorizationCodes.set(code, {
          codeChallenge: requiredParameter(parameters, "code_challenge"),
          nonce: requiredParameter(parameters, "nonce"),
          used: false,
        });
        const callback = new URL(requiredParameter(parameters, "redirect_uri"));
        callback.searchParams.set("code", code);
        callback.searchParams.set("state", requiredParameter(parameters, "state"));
        response.writeHead(303, { location: callback.href });
        response.end();
        return;
      }
      if (request.method === "POST" && url.pathname === "/tenant/token") {
        const body = new URLSearchParams(await requestBody(request));
        const code = body.get("code");
        const record = code === null ? undefined : authorizationCodes.get(code);
        const basic = parseBasicAuthorization(request.headers.authorization);
        const verifier = body.get("code_verifier");
        const challenge =
          verifier === null
            ? undefined
            : createHash("sha256").update(verifier).digest().toString("base64url");
        if (
          basic?.clientId !== clientId ||
          basic.clientSecret !== clientSecret ||
          body.get("grant_type") !== "authorization_code" ||
          body.get("redirect_uri") !== `${externalOrigin}/auth/callback` ||
          record === undefined ||
          record.used ||
          challenge !== record.codeChallenge
        ) {
          sendJson(response, 400, { error: "invalid_grant" });
          return;
        }
        record.used = true;
        sendJson(response, 200, {
          access_token: "browser-contract-access-token",
          expires_in: 300,
          id_token: signedIdToken(record.nonce),
          token_type: "Bearer",
        });
        return;
      }
      sendJson(response, 404, { error: "not_found" });
    } catch {
      sendJson(response, 400, { error: "invalid_request" });
    }
  },
);

await new Promise((resolve, reject) => {
  provider.once("error", reject);
  provider.listen(0, "127.0.0.1", resolve);
});

let runtimePool;
let migratorPool;
let migratorClient;
let app;
let primaryFailure;
const teardownFailures = [];

try {
  const address = provider.address();
  if (address === null || typeof address === "string") {
    throw new Error("operator OIDC browser contract listener address is invalid");
  }
  issuer = `https://127.0.0.1:${address.port}/tenant`;

  runtimePool = createRuntimePool();
  migratorPool = createMigratorPool();
  migratorClient = await migratorPool.connect();
  await migratorClient.query(
    "INSERT INTO remoteops.organizations (id, display_name) VALUES ($1, $2)",
    [organizationId, "OIDC browser contract organization"],
  );
  await migratorClient.query("INSERT INTO remoteops.users (id, display_name) VALUES ($1, $2)", [
    userId,
    "OIDC browser contract operator",
  ]);
  await migratorClient.query(
    "INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'administrator')",
    [organizationId, userId],
  );
  await migratorClient.query(
    "INSERT INTO remoteops.operator_identities (issuer, subject, user_id) VALUES ($1, $2, $3)",
    [issuer, subject, userId],
  );

  const configuration = loadOperatorAuthenticationConfiguration(
    {
      REMOTEOPS_OPERATOR_EXTERNAL_ORIGIN: externalOrigin,
      REMOTEOPS_OPERATOR_OIDC_CLIENT_ID: clientId,
      REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE: "/run/secrets/operator-oidc-client/client-secret",
      REMOTEOPS_OPERATOR_OIDC_ISSUER: issuer,
      REMOTEOPS_OPERATOR_OIDC_REQUIRED_MFA_ACR: requiredMfaAcr,
    },
    () => Buffer.from(clientSecret, "ascii"),
  );
  if (!configuration.enabled) {
    throw new Error("operator OIDC browser contract configuration is unexpectedly disabled");
  }
  let oidcClient;
  try {
    oidcClient = await createOperatorOidcClient(configuration);
  } finally {
    disposeOperatorOidcClientSecret(configuration.clientSecret);
  }
  const authenticationService = new OperatorAuthenticationService(
    new OperatorAuthenticationRepository(runtimePool),
    oidcClient,
    configuration.externalOrigin,
  );
  const unavailableRegistrationMaterialService = {
    async issue() {
      return undefined;
    },
  };
  const unavailableCredentialRevocationService = {
    async revoke() {
      return undefined;
    },
  };
  const unavailableCredentialRecoveryAuthorizationService = {
    async authorize() {
      return undefined;
    },
  };
  app = createApp(
    {
      assetRepository: new AssetRepository(runtimePool),
      authorizationPolicy: createMembershipAuthorizationPolicy(runtimePool),
      credentialRecoveryAuthorizationService: unavailableCredentialRecoveryAuthorizationService,
      credentialRevocationService: unavailableCredentialRevocationService,
      devicePresenceRepository: new DevicePresenceRepository(runtimePool),
      // ADR-008: sign-in lands on the overview, which also reads incidents and jobs.
      incidentRepository: new IncidentRepository(runtimePool),
      operatorAuthentication: {
        externalOrigin: configuration.externalOrigin,
        service: authenticationService,
      },
      registrationMaterialIssuanceService: unavailableRegistrationMaterialService,
      remoteJobRepository: new RemoteJobRepository(runtimePool, randomUUID),
      siteRepository: new SiteRepository(runtimePool),
      trustedPrincipalResolver: (request) =>
        authenticationService.resolvePrincipal({
          method: request.method,
          origin: request.headers.origin,
          rawHeaders: request.raw.rawHeaders,
        }),
    },
    {
      disableRequestLogging: true,
      https: {
        cert: readFileSync(certificatePath),
        key: readFileSync(privateKeyPath),
        minVersion: "TLSv1.2",
      },
    },
  );

  await app.listen({ host: "127.0.0.1", port: 0 });
  const applicationAddress = app.server.address();
  if (applicationAddress === null || typeof applicationAddress === "string") {
    throw new Error("operator OIDC browser contract application listener address is invalid");
  }
  const applicationOrigin = `https://127.0.0.1:${applicationAddress.port}`;

  const transactionStateDigestsBeforeLogin = await snapshotTransactionStateDigests(migratorClient);
  let login;
  try {
    login = await requestApplication(applicationOrigin, { method: "GET", url: "/auth/login" });
    fixtureOwnedTransactionStateDigests.push(
      ...(await captureFixtureOwnedTransactionStateDigests(
        migratorClient,
        transactionStateDigestsBeforeLogin,
      )),
    );
  } finally {
    disposeTransactionStateDigests(
      transactionStateDigestsBeforeLogin,
      teardownFailures,
      "operator OIDC browser pre-login transaction snapshot disposal failed",
    );
  }
  login = applyPartialLoginFault(login, partialLoginFault);
  assert.equal(login.statusCode, 303);
  assert.equal(typeof login.headers.location, "string");
  const transactionCookie = cookieFromSetCookies(
    getSetCookies(login),
    "__Host-remoteops-oidc-transaction",
  );
  assert.match(transactionCookie, /^__Host-remoteops-oidc-transaction=[A-Za-z0-9_-]{43}$/u);
  assert.ok(
    getSetCookies(login).some((cookie) =>
      /^__Host-remoteops-oidc-transaction=[A-Za-z0-9_-]{43}; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/u.test(
        cookie,
      ),
    ),
  );

  const providerCallbackLocation = await requestRedirect(new URL(login.headers.location));
  const callbackUrl = new URL(providerCallbackLocation);
  assert.equal(callbackUrl.origin, externalOrigin);
  const callback = await requestApplication(applicationOrigin, {
    headers: { cookie: transactionCookie },
    method: "GET",
    url: `${callbackUrl.pathname}${callbackUrl.search}`,
  });
  assert.equal(callback.statusCode, 303);
  assert.equal(callback.headers.location, "/dashboard");
  const sessionCookie = cookieFromSetCookies(getSetCookies(callback), "__Host-remoteops-session");
  assert.match(sessionCookie, /^__Host-remoteops-session=[A-Za-z0-9_-]{43}$/u);
  assert.ok(
    getSetCookies(callback).some((cookie) =>
      /^__Host-remoteops-session=[A-Za-z0-9_-]{43}; Max-Age=28800; Path=\/; HttpOnly; Secure; SameSite=Strict$/u.test(
        cookie,
      ),
    ),
  );
  assert.ok(
    getSetCookies(callback).some(
      (cookie) =>
        cookie.startsWith("__Host-remoteops-oidc-transaction=") && /Max-Age=0/u.test(cookie),
    ),
  );

  const persistedSession = await migratorClient.query(
    "SELECT count(*)::text AS count FROM remoteops.operator_sessions session JOIN remoteops.operator_identities identity USING (issuer, subject) WHERE identity.user_id = $1",
    [userId],
  );
  assert.deepEqual(persistedSession.rows, [{ count: "1" }]);

  const dashboard = await requestApplication(applicationOrigin, {
    headers: { cookie: sessionCookie },
    method: "GET",
    url: "/dashboard",
  });
  assert.equal(dashboard.statusCode, 200);
  assert.match(dashboard.headers["content-type"] ?? "", /^text\/html/u);

  // The dashboards' empty "Sign out" form, as a browser posts it (ADR-008).
  const logout = await requestApplication(applicationOrigin, {
    headers: {
      "content-length": "0",
      "content-type": "application/x-www-form-urlencoded",
      cookie: sessionCookie,
      origin: externalOrigin,
    },
    method: "POST",
    url: "/auth/logout",
  });
  assert.equal(logout.statusCode, 303);
  assert.equal(logout.headers.location, "/auth/login");
  assert.ok(
    getSetCookies(logout).some(
      (cookie) => cookie.startsWith("__Host-remoteops-session=") && /Max-Age=0/u.test(cookie),
    ),
  );

  const revokedSession = await migratorClient.query(
    "SELECT count(*)::text AS count FROM remoteops.operator_sessions session JOIN remoteops.operator_identities identity USING (issuer, subject) WHERE identity.user_id = $1",
    [userId],
  );
  assert.deepEqual(revokedSession.rows, [{ count: "0" }]);
  const rejectedDashboard = await requestApplication(applicationOrigin, {
    headers: { cookie: sessionCookie },
    method: "GET",
    url: "/dashboard",
  });
  assert.equal(rejectedDashboard.statusCode, 401);
} catch (error) {
  primaryFailure = asError(error, "operator OIDC browser-session contract failed");
} finally {
  if (app !== undefined) {
    try {
      await app.close();
    } catch (error) {
      teardownFailures.push(asError(error, "operator OIDC browser app shutdown failed"));
    }
  }
  if (migratorClient !== undefined) {
    try {
      await cleanupFixture(migratorClient, fixtureOwnedTransactionStateDigests);
    } catch (error) {
      teardownFailures.push(asError(error, "operator OIDC browser fixture cleanup failed"));
    }
  }
  try {
    await verifyFixtureAbsent(fixtureOwnedTransactionStateDigests);
  } catch (error) {
    teardownFailures.push(
      asError(error, "operator OIDC browser fixture absence verification failed"),
    );
  }
  if (migratorClient !== undefined) {
    try {
      migratorClient.release();
    } catch (error) {
      teardownFailures.push(asError(error, "operator OIDC browser migrator release failed"));
    }
  }
  disposeTransactionStateDigests(
    fixtureOwnedTransactionStateDigests,
    teardownFailures,
    "operator OIDC browser fixture transaction digest disposal failed",
  );
  for (const [pool, label] of [
    [runtimePool, "operator OIDC browser runtime pool shutdown failed"],
    [migratorPool, "operator OIDC browser migrator pool shutdown failed"],
  ]) {
    if (pool !== undefined) {
      try {
        await pool.end();
      } catch (error) {
        teardownFailures.push(asError(error, label));
      }
    }
  }
  try {
    await new Promise((resolve, reject) =>
      provider.close((error) => (error === undefined ? resolve() : reject(error))),
    );
  } catch (error) {
    teardownFailures.push(asError(error, "operator OIDC browser provider shutdown failed"));
  }
}

if (partialLoginFault !== undefined) {
  if (!isExpectedPartialLoginFailure(primaryFailure, partialLoginFault)) {
    throwFailures(primaryFailure, teardownFailures, "operator OIDC browser-session contract");
    throw new Error(
      "operator OIDC browser partial-login contract did not reach its expected failure",
    );
  }
  if (teardownFailures.length > 0) {
    throwFailures(primaryFailure, teardownFailures, "operator OIDC browser-session contract");
  }
  process.stdout.write(
    `operator OIDC browser-session ${partialLoginFault} partial-login cleanup contract passed\n`,
  );
} else {
  throwFailures(primaryFailure, teardownFailures, "operator OIDC browser-session contract");
  process.stdout.write("operator OIDC browser-session contract passed\n");
}
