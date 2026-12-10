import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { FastifyInstance } from "fastify";
import type { QueryResult, QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  DevelopmentStartupRefusedError,
  loadDevelopmentConfiguration,
  requireUnexpiredCertificate,
  startDevelopmentControlPlaneServer,
} from "../../dev/server.js";
import { developmentSeedUsers } from "../../dev/seeded-users.js";
import { createDevelopmentSessions, DEVELOPMENT_SESSION_COOKIE_NAME } from "../../dev/sign-in.js";
import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { CONSOLE_CONTENT_SECURITY_POLICY } from "../../src/console/reply.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import {
  CONTROL_PLANE_TLS_CERTIFICATE_PATH,
  CONTROL_PLANE_TLS_PRIVATE_KEY_PATH,
} from "../../src/server.js";

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const origin = "https://localhost:34443";
const environment = {
  REMOTEOPS_DEVELOPMENT_ENVIRONMENT: "local",
  REMOTEOPS_DEVELOPMENT_ORIGIN: origin,
};
const morgan = "5eed0000-0000-4000-8000-000000000103";
const acmeId = "5eed0000-0000-4000-8000-0000000000a1";

class RecordingDatabase {
  readonly idleCount = 0;
  readonly queries: { readonly text: string; readonly values: readonly unknown[] }[] = [];
  readonly totalCount = 0;
  readonly waitingCount = 0;

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.queries.push({ text, values });
    const rows: QueryResultRow[] = text.includes("AS has_membership")
      ? [{ has_membership: true }]
      : [];
    return Promise.resolve({
      command: "SELECT",
      fields: [],
      oid: 0,
      rowCount: rows.length,
      rows: rows as Row[],
    });
  }

  // It opens no connection, so it has none to lose.
  on(): this {
    return this;
  }

  connect(): Promise<never> {
    return Promise.reject(new Error("the development sign-in tests run no transactions"));
  }

  end(): Promise<void> {
    return Promise.resolve();
  }
}

interface StartedServer {
  readonly app: FastifyInstance;
  readonly database: RecordingDatabase;
  readonly dependencies: ControlPlaneDependencies;
}

let certificateDirectory: string;
let serverCertificate: Buffer;

beforeAll(() => {
  certificateDirectory = mkdtempSync(join(tmpdir(), "remoteops-development-tls-"));
  const generated = spawnSync(
    "bash",
    [resolve(repositoryRoot, "tools/heartbeat-certificates/generate.sh")],
    {
      cwd: certificateDirectory,
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  if (generated.status !== 0) {
    throw new Error("the development TLS fixture could not be generated");
  }
  serverCertificate = readFileSync(join(certificateDirectory, "server-certificate"));
});

afterAll(() => {
  rmSync(certificateDirectory, { force: true, recursive: true });
});

function readTlsFile(path: string): Buffer {
  if (path === CONTROL_PLANE_TLS_CERTIFICATE_PATH) {
    return Buffer.from(serverCertificate);
  }
  if (path === CONTROL_PLANE_TLS_PRIVATE_KEY_PATH) {
    // The test never opens a TLS listener, so the key is not parsed.
    return Buffer.from("unused private key");
  }
  throw new Error(`unexpected file read: ${path}`);
}

async function startServer(
  overrides: { environment?: NodeJS.ProcessEnv } = {},
): Promise<StartedServer> {
  const database = new RecordingDatabase();
  let dependencies: ControlPlaneDependencies | undefined;
  const app = await startDevelopmentControlPlaneServer({
    appFactory: (captured) => {
      dependencies = captured;
      const application = createApp(captured);
      // Exercise routing with inject() instead of opening port 8443.
      (application as unknown as { listen: () => Promise<string> }).listen = () =>
        Promise.resolve("https://0.0.0.0:8443");
      return application;
    },
    environment: overrides.environment ?? environment,
    poolFactory: () => database,
    readFile: readTlsFile,
    verifierLoader: () => createDeviceRegistrationVerifier(new Uint8Array(32).fill(7)),
  });
  if (dependencies === undefined) {
    throw new Error("the application factory was not called");
  }
  return { app, database, dependencies };
}

function sessionCookieFrom(setCookie: string | string[] | undefined): string {
  const value = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = new RegExp(`^${DEVELOPMENT_SESSION_COOKIE_NAME}=([A-Za-z0-9_-]{43});`).exec(
    value ?? "",
  );
  if (match?.[1] === undefined) {
    throw new Error("expected a development session cookie");
  }
  return `${DEVELOPMENT_SESSION_COOKIE_NAME}=${match[1]}`;
}

function signIn(
  app: FastifyInstance,
  userId: string,
  headers: Record<string, string> = { origin },
) {
  return app.inject({
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    method: "POST",
    payload: `userId=${userId}`,
    url: "/dev/login",
  });
}

describe("development server configuration", () => {
  it("refuses to start without the explicit local environment marker", () => {
    for (const marker of [undefined, "", "production", "LOCAL", "local "]) {
      expect(() =>
        loadDevelopmentConfiguration({ ...environment, REMOTEOPS_DEVELOPMENT_ENVIRONMENT: marker }),
      ).toThrow(DevelopmentStartupRefusedError);
    }
  });

  it("refuses to start alongside operator OIDC configuration", () => {
    expect(() =>
      loadDevelopmentConfiguration({
        ...environment,
        REMOTEOPS_OPERATOR_OIDC_ISSUER: "https://issuer",
      }),
    ).toThrow("development sign-in refuses to start with operator OIDC configuration");
  });

  it("accepts only an exact https://localhost:<port> origin", () => {
    expect(loadDevelopmentConfiguration(environment)).toEqual({ origin });
    for (const candidate of [
      undefined,
      "http://localhost:34443",
      "https://127.0.0.1:34443",
      "https://localhost",
      "https://localhost:34443/",
      "https://localhost:034443",
      "https://localhost:99999",
      "https://example.com:34443",
    ]) {
      expect(() =>
        loadDevelopmentConfiguration({ ...environment, REMOTEOPS_DEVELOPMENT_ORIGIN: candidate }),
      ).toThrow("REMOTEOPS_DEVELOPMENT_ORIGIN must be https://localhost:<port>");
    }
  });

  it("refuses an expired development TLS certificate", () => {
    expect(() => requireUnexpiredCertificate(serverCertificate, new Date())).not.toThrow();
    expect(() =>
      requireUnexpiredCertificate(serverCertificate, new Date("2100-01-01T00:00:00Z")),
    ).toThrow(
      "the development TLS certificate has expired; run ./scripts/control-plane rotate-heartbeat-certificates",
    );
  });

  it("refuses before creating a pool when the marker is missing", async () => {
    let poolCreated = false;
    await expect(
      startDevelopmentControlPlaneServer({
        environment: { REMOTEOPS_DEVELOPMENT_ORIGIN: origin },
        poolFactory: () => {
          poolCreated = true;
          return new RecordingDatabase();
        },
        readFile: readTlsFile,
      }),
    ).rejects.toThrow(DevelopmentStartupRefusedError);
    expect(poolCreated).toBe(false);
  });
});

describe("development sign-in", () => {
  it("lists exactly the seeded users, as the seed fixture defines them", () => {
    const seed = readFileSync(resolve(repositoryRoot, "database/development-seed.sql"), "utf8");
    const block = (table: string): string =>
      seed.slice(
        seed.indexOf(`INSERT INTO remoteops.${table} `),
        seed.indexOf("ON CONFLICT", seed.indexOf(`INSERT INTO remoteops.${table} `)),
      );
    const organizations = new Map(
      [...block("organizations").matchAll(/\('([0-9a-f-]{36})', '([^']+)'\)/g)].map((match) => [
        match[1],
        match[2],
      ]),
    );
    const memberships = [
      ...block("organization_memberships").matchAll(
        /\('([0-9a-f-]{36})', '([0-9a-f-]{36})', '([a-z]+)'\)/g,
      ),
    ];
    const expected = [...block("users").matchAll(/\('([0-9a-f-]{36})', '([^']+)'\)/g)].map(
      (user) => ({
        displayName: user[2],
        id: user[1],
        memberships: memberships
          .filter((membership) => membership[2] === user[1])
          .map((membership) => ({
            organizationId: membership[1],
            organizationName: organizations.get(membership[1] ?? ""),
            role: membership[3],
          })),
      }),
    );

    expect(expected).toHaveLength(4);
    expect(developmentSeedUsers).toEqual(expected);
  });

  it("replaces only the principal resolver and keeps operator OIDC disabled", async () => {
    const { app, dependencies } = await startServer();
    try {
      expect(dependencies.operatorAuthentication).toBeUndefined();
      const page = await app.inject({ method: "GET", url: "/dev/login" });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(page.headers["cache-control"]).toBe("no-store");
      // ADR-008: the sign-in page is a console page, with its stylesheet.
      expect(page.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      // ADR-008: browsers keep the Origin of a same-origin form post.
      expect(page.headers["referrer-policy"]).toBe("same-origin");
      for (const user of developmentSeedUsers) {
        expect(page.body).toContain(`<input type="hidden" name="userId" value="${user.id}">`);
        expect(page.body).toContain(`Sign in as ${user.displayName}`);
      }
      expect((await app.inject({ method: "GET", url: "/auth/login" })).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("signs in as a seeded user whose memberships then decide authorization", async () => {
    const { app, database } = await startServer();
    try {
      expect((await app.inject({ method: "GET", url: "/sites" })).statusCode).toBe(401);

      const login = await signIn(app, morgan);
      expect(login.statusCode).toBe(303);
      expect(login.headers.location).toBe("/dashboard");
      expect(login.headers["set-cookie"]).toMatch(
        new RegExp(
          `^${DEVELOPMENT_SESSION_COOKIE_NAME}=[A-Za-z0-9_-]{43}; Max-Age=28800; Path=/; HttpOnly; Secure; SameSite=Strict$`,
        ),
      );
      const cookie = sessionCookieFrom(login.headers["set-cookie"]);

      const sites = await app.inject({ headers: { cookie }, method: "GET", url: "/sites" });
      expect(sites.statusCode).toBe(200);
      expect(
        database.queries.find((query) => query.text.includes("AS has_membership"))?.values,
      ).toEqual([morgan, ["administrator", "operator"]]);

      const page = await app.inject({ headers: { cookie }, method: "GET", url: "/dev/login" });
      expect(page.body).toContain("Signed in as <strong>Morgan Mixed</strong>.");
    } finally {
      await app.close();
    }
  });

  it("requires the exact development origin for unsafe requests", async () => {
    const { app } = await startServer();
    try {
      const cookie = sessionCookieFrom((await signIn(app, morgan)).headers["set-cookie"]);
      const createSite = (headers: Record<string, string>) =>
        app.inject({
          headers: { cookie, "content-type": "application/json", ...headers },
          method: "POST",
          payload: { displayName: "Created in development" },
          url: `/organizations/${acmeId}/sites`,
        });

      expect((await createSite({})).statusCode).toBe(401);
      expect((await createSite({ origin: "https://evil.example" })).statusCode).toBe(401);
      expect((await createSite({ origin: "https://127.0.0.1:34443" })).statusCode).toBe(401);

      for (const headers of [{}, { origin: "https://evil.example" }, { origin: "null" }]) {
        const login = await signIn(app, morgan, headers);
        expect(login.statusCode).toBe(403);
        expect(login.headers["set-cookie"]).toBeUndefined();
      }
      const logout = await app.inject({ headers: { cookie }, method: "POST", url: "/dev/logout" });
      expect(logout.statusCode).toBe(403);
      expect(
        (await app.inject({ headers: { cookie }, method: "GET", url: "/sites" })).statusCode,
      ).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("links the console's 401 page to the development sign-in (ADR-008)", async () => {
    const { app } = await startServer();
    try {
      const page = await app.inject({ method: "GET", url: "/dashboard/preferences" });
      expect(page.statusCode).toBe(401);
      expect(page.body).toContain('<a class="btn btn-primary" href="/dev/login">Sign in</a>');
    } finally {
      await app.close();
    }
  });

  it("saves the console preferences only from a same-origin form with a session", async () => {
    const { app } = await startServer();
    try {
      const session = sessionCookieFrom((await signIn(app, morgan)).headers["set-cookie"]);
      const save = (headers: Record<string, string>) =>
        app.inject({
          headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
          method: "POST",
          payload: "theme=dark&timeZone=Europe%2FMadrid",
          url: "/dashboard/preferences",
        });

      const saved = await save({ cookie: session, origin });
      expect(saved.statusCode).toBe(303);
      expect(saved.headers.location).toBe("/dashboard/preferences");
      expect(saved.headers["set-cookie"]).toBe(
        "__Host-remoteops-preferences=theme=dark&timeZone=Europe%2FMadrid; Max-Age=31536000; Path=/; Secure; HttpOnly; SameSite=Strict",
      );

      for (const headers of [
        { cookie: session },
        { cookie: session, origin: "null" },
        { cookie: session, origin: "https://evil.example" },
        { origin },
      ]) {
        const refused = await save(headers);
        expect(refused.statusCode).toBe(401);
        expect(refused.headers["set-cookie"]).toBeUndefined();
      }
    } finally {
      await app.close();
    }
  });

  it("accepts only one seeded user identifier per sign-in", async () => {
    const { app } = await startServer();
    try {
      for (const payload of [
        "userId=11111111-1111-4111-8111-111111111111",
        `userId=${morgan}&userId=${morgan}`,
        `userId=${morgan}&role=administrator`,
        `user=${morgan}`,
        "",
      ]) {
        const login = await app.inject({
          headers: { "content-type": "application/x-www-form-urlencoded", origin },
          method: "POST",
          payload,
          url: "/dev/login",
        });
        expect(login.statusCode, payload).toBe(400);
        expect(login.headers["set-cookie"]).toBeUndefined();
      }
      const json = await app.inject({
        headers: { origin },
        method: "POST",
        payload: { userId: morgan },
        url: "/dev/login",
      });
      expect(json.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("signs out by ending the in-memory session and clearing the cookie", async () => {
    const { app } = await startServer();
    try {
      const cookie = sessionCookieFrom((await signIn(app, morgan)).headers["set-cookie"]);
      const logout = await app.inject({
        headers: { cookie, origin },
        method: "POST",
        url: "/dev/logout",
      });
      expect(logout.statusCode).toBe(303);
      expect(logout.headers.location).toBe("/dev/login");
      expect(logout.headers["set-cookie"]).toBe(
        `${DEVELOPMENT_SESSION_COOKIE_NAME}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; Secure; SameSite=Strict`,
      );
      expect(
        (await app.inject({ headers: { cookie }, method: "GET", url: "/sites" })).statusCode,
      ).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("ends the session from the dashboards' sign-out form, with the exact origin only", async () => {
    const { app } = await startServer();
    try {
      const cookie = sessionCookieFrom((await signIn(app, morgan)).headers["set-cookie"]);
      // A browser posts the dashboards' empty sign-out form URL-encoded.
      const dashboardSignOut = (headers: Record<string, string>) =>
        app.inject({
          headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...headers },
          method: "POST",
          payload: "",
          url: "/auth/logout",
        });

      for (const headers of [{}, { origin: "null" }, { origin: "https://evil.example" }]) {
        const refused = await dashboardSignOut(headers);
        expect(refused.statusCode).toBe(403);
        expect(refused.headers["set-cookie"]).toBeUndefined();
      }
      expect(
        (await app.inject({ headers: { cookie }, method: "GET", url: "/sites" })).statusCode,
      ).toBe(200);

      const signedOut = await dashboardSignOut({ origin });
      expect(signedOut.statusCode).toBe(303);
      expect(signedOut.headers.location).toBe("/dev/login");
      expect(signedOut.headers["set-cookie"]).toBe(
        `${DEVELOPMENT_SESSION_COOKIE_NAME}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; Secure; SameSite=Strict`,
      );
      expect(
        (await app.inject({ headers: { cookie }, method: "GET", url: "/sites" })).statusCode,
      ).toBe(401);
      // Operator OIDC stays disabled: its other routes still answer 401.
      expect((await app.inject({ method: "GET", url: "/auth/login" })).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe("development sessions", () => {
  function request(cookie: string, method = "GET", headerOrigin?: string) {
    const rawHeaders = [
      "cookie",
      cookie,
      ...(headerOrigin === undefined ? [] : ["origin", headerOrigin]),
    ];
    return {
      headers: headerOrigin === undefined ? {} : { origin: headerOrigin },
      method,
      raw: { rawHeaders },
    } as unknown as Parameters<ReturnType<typeof createDevelopmentSessions>["resolvePrincipal"]>[0];
  }

  it("expires sessions after eight hours", () => {
    let now = 1_000_000;
    const sessions = createDevelopmentSessions(origin, () => now);
    const cookie = `${DEVELOPMENT_SESSION_COOKIE_NAME}=${sessions.start(morgan)}`;

    expect(sessions.resolvePrincipal(request(cookie))).toBe(morgan);
    now += 28_800 * 1000 - 1;
    expect(sessions.resolvePrincipal(request(cookie))).toBe(morgan);
    now += 1;
    expect(sessions.resolvePrincipal(request(cookie))).toBeUndefined();
  });

  it("resolves nothing for unknown, malformed or duplicated cookies", () => {
    const sessions = createDevelopmentSessions(origin);
    const value = sessions.start(morgan);

    for (const cookie of [
      `${DEVELOPMENT_SESSION_COOKIE_NAME}=${"A".repeat(43)}`,
      `${DEVELOPMENT_SESSION_COOKIE_NAME}=not-a-session`,
      `${DEVELOPMENT_SESSION_COOKIE_NAME}=${value}; ${DEVELOPMENT_SESSION_COOKIE_NAME}=${value}`,
      `__Host-remoteops-session=${value}`,
    ]) {
      expect(sessions.resolvePrincipal(request(cookie)), cookie).toBeUndefined();
    }
    expect(
      sessions.resolvePrincipal(
        request(`${DEVELOPMENT_SESSION_COOKIE_NAME}=${value}`, "POST", origin),
      ),
    ).toBe(morgan);
  });
});
