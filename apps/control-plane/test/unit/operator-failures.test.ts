import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import {
  createApp,
  type ControlPlaneAppOptions,
  type ControlPlaneDependencies,
} from "../../src/app.js";
import { describeFailure } from "../../src/http/operator-failures.js";
import type { OperatorOidcClient } from "../../src/operator-authentication/oidc-client.js";
import type { OperatorAuthenticationRepository } from "../../src/operator-authentication/repository.js";
import { OperatorAuthenticationService } from "../../src/operator-authentication/service.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

const principalId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const deviceId = "33333333-3333-4333-8333-333333333333";
const origin = "https://ops.example.test";
const sessionValue = Buffer.alloc(32, 0x5a).toString("base64url");
const sessionCookie = `__Host-remoteops-session=${sessionValue}`;
const customerText = "Boiler 7, 12 Harbour Street";

// The shape that pg gives to PostgreSQL's errors: the class is DatabaseError,
// and its name is "error".
class DatabaseError extends Error {
  constructor(message: string, fields: Readonly<Record<string, string>>) {
    super(message);
    Object.assign(this, { name: "error" }, fields);
  }
}

function refusedSummary(): DatabaseError {
  return new DatabaseError(`refused value: ${customerText}`, {
    code: "23514",
    constraint: "incidents_summary_check",
    detail: `Failing row contains (${organizationId}, ${customerText}, open).`,
    hint: customerText,
    internalQuery: `SELECT '${customerText}'`,
    severity: "ERROR",
    table: "incidents",
    where: `unnamed portal parameter $6 = '${customerText}'`,
  });
}

type Logger = NonNullable<ControlPlaneAppOptions["logger"]>;

function recordingLogger(): { readonly logger: Logger; readonly records: unknown[][] } {
  const records: unknown[][] = [];
  const record = (...arguments_: unknown[]): void => {
    records.push(arguments_);
  };
  const logger: Logger = {
    child: () => logger,
    debug: record,
    error: record,
    fatal: record,
    info: record,
    level: "info",
    trace: record,
    warn: record,
  };
  return { logger, records };
}

/** An app whose device reads fail, for a signed-in member unless told otherwise. */
function createOperatorApp(options: {
  readonly failure?: Error;
  readonly hasMembership?: boolean;
  readonly logger: Logger;
  readonly resolver?: ControlPlaneDependencies["trustedPrincipalResolver"];
}) {
  const fail = () => Promise.reject(options.failure ?? refusedSummary());
  const membership = {
    query<Row extends QueryResultRow>(): Promise<QueryResult<Row>> {
      const rows = [{ has_membership: options.hasMembership ?? true }] as unknown as Row[];
      return Promise.resolve({ command: "SELECT", fields: [], oid: 0, rowCount: 1, rows });
    },
  };
  return createApp(
    {
      assetRepository: {} as ControlPlaneDependencies["assetRepository"],
      authorizationPolicy: createMembershipAuthorizationPolicy(membership),
      credentialRecoveryAuthorizationService:
        {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
      credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
      devicePresenceRepository: {
        findByDeviceId: fail,
        findWithNames: fail,
        list: fail,
        listViewerOrganizations: fail,
        listWithNames: fail,
      },
      registrationMaterialIssuanceService:
        {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
      siteRepository: {} as ControlPlaneDependencies["siteRepository"],
      trustedPrincipalResolver: options.resolver ?? (() => principalId),
    },
    { logger: options.logger },
  );
}

const loggedReference = expect.stringMatching(/^[0-9a-f]{12}$/) as unknown;
const loggedStack = expect.arrayContaining([
  expect.stringMatching(/^at .*operator-failures\.test\.ts:\d+:\d+\)?$/),
]) as unknown;

/** Nothing of the customer, the operator or the request may reach the log. */
function expectNothingPrivate(records: unknown[][]): void {
  const logged = JSON.stringify(records);
  for (const value of [
    customerText,
    "Boiler",
    "Harbour",
    organizationId,
    deviceId,
    principalId,
    sessionValue,
  ]) {
    expect(logged).not.toContain(value);
  }
}

describe("failure description", () => {
  it("keeps a database error's code and schema names, and none of its texts", () => {
    const description = describeFailure(refusedSummary());
    expect(description).toEqual({
      error: {
        code: "23514",
        constraint: "incidents_summary_check",
        table: "incidents",
        type: "DatabaseError",
      },
      stack: loggedStack,
    });
    expectNothingPrivate([[description]]);
  });

  it("names the column of a missing value, whose error names no constraint", () => {
    const missing = new DatabaseError("null value in a column", {
      code: "23502",
      column: "summary",
      table: "incidents",
    });
    expect(describeFailure(missing).error).toEqual({
      code: "23502",
      column: "summary",
      table: "incidents",
      type: "DatabaseError",
    });
  });

  it("names the database function and the line that raised an error", () => {
    const raised = new DatabaseError("incidents must be created open", {
      code: "P0001",
      where:
        "PL/pgSQL function remoteops.enforce_incident_lifecycle() line 5 at RAISE\n" +
        `SQL statement "SELECT '${customerText}'"`,
    });
    expect(describeFailure(raised).error).toEqual({
      code: "P0001",
      raisedBy: "remoteops.enforce_incident_lifecycle() line 5",
      type: "DatabaseError",
    });

    // A value that PostgreSQL quotes cannot pass for a function.
    const quoted = new DatabaseError("invalid input syntax", {
      code: "22P02",
      where: "unnamed portal parameter $1 = 'x\nPL/pgSQL function boiler_7() line 5 at RAISE'",
    });
    expect(describeFailure(quoted).error).toEqual({ code: "22P02", type: "DatabaseError" });
  });

  it("keeps the positions of the trace, not the message that starts it", () => {
    // The message imitates a position, on a line of its own.
    const message = `refused: ${customerText}\n    at harbour (/customer/boiler.js:7:12)`;
    const failure = new Error(message);
    expect(failure.stack).toContain("/customer/boiler.js");
    const { stack } = describeFailure(failure);
    expect(stack).toEqual(loggedStack);
    expect(stack.join("\n")).not.toMatch(/boiler|harbour|customer/i);

    // Without its message, the trace cannot be told from it.
    failure.message = "changed later";
    expect(describeFailure(failure).stack).toEqual([]);
  });

  it("keeps the code of a connection that PostgreSQL refused", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 172.18.0.2:5432"), {
      address: "172.18.0.2",
      code: "ECONNREFUSED",
    });
    const description = describeFailure(refused);
    expect(description.error).toEqual({ code: "ECONNREFUSED", type: "Error" });
    expect(JSON.stringify(description)).not.toContain("172.18.0.2");
  });

  it("leaves out a code or a name of another shape", () => {
    const failure = Object.assign(new TypeError("x"), {
      code: customerText,
      column: "Harbour Street",
      constraint: 7,
      table: null,
      where: undefined,
    });
    expect(describeFailure(failure).error).toEqual({ type: "TypeError" });
  });

  it("describes a thrown value that is not an error by its type", () => {
    expect(describeFailure(customerText)).toEqual({ error: { type: "string" }, stack: [] });
    expect(describeFailure(undefined)).toEqual({ error: { type: "undefined" }, stack: [] });
  });
});

describe("failed operator requests", () => {
  const failure = {
    code: "23514",
    constraint: "incidents_summary_check",
    table: "incidents",
    type: "DatabaseError",
  };

  it("logs a failed page by its route and shows the log's reference on it", async () => {
    const { logger, records } = recordingLogger();
    const app = createOperatorApp({ logger });
    try {
      const response = await app.inject({
        headers: { cookie: sessionCookie },
        method: "GET",
        url: `/dashboard/devices?organization=${organizationId}`,
      });
      expect(response.statusCode).toBe(500);
      expect(records).toEqual([
        [
          {
            error: failure,
            event: "operator-request-failed",
            method: "GET",
            reference: loggedReference,
            route: "/dashboard/devices",
            stack: loggedStack,
          },
          "operator request failed",
        ],
      ]);
      expectNothingPrivate(records);
      const { reference } = records[0]?.[0] as { reference: string };
      expect(response.body).toContain("<h1>Something went wrong</h1>");
      expect(response.body).toContain(`<code>${reference}</code>`);
      expect(response.body).not.toContain("incidents_summary_check");
    } finally {
      await app.close();
    }
  });

  it("answers a failed JSON request with a new reference each time, and no detail", async () => {
    const { logger, records } = recordingLogger();
    const app = createOperatorApp({ logger });
    try {
      const url = `/device-presences/${deviceId}`;
      const first = await app.inject({ headers: { cookie: sessionCookie }, method: "GET", url });
      const second = await app.inject({ headers: { cookie: sessionCookie }, method: "GET", url });
      const references = records.map(([entry]) => (entry as { reference: string }).reference);
      expect(references).toEqual([loggedReference, loggedReference]);
      expect(references[0]).not.toBe(references[1]);
      for (const [index, response] of [first, second].entries()) {
        expect(response.statusCode).toBe(500);
        expect(response.json()).toEqual({
          error: "internal server error",
          reference: references[index],
        });
      }
      expect(records[0]?.[0]).toMatchObject({
        error: failure,
        method: "GET",
        route: "/device-presences/:deviceId",
      });
      expectNothingPrivate(records);
    } finally {
      await app.close();
    }
  });

  it("logs no refusal, and gives it no reference", async () => {
    const { logger, records } = recordingLogger();
    const member = createOperatorApp({ logger });
    const outsider = createOperatorApp({ hasMembership: false, logger });
    const anonymous = createOperatorApp({ logger, resolver: () => undefined });
    try {
      const malformed = await member.inject({
        headers: { "content-type": "application/json" },
        method: "PATCH",
        payload: '{"displayName":',
        url: `/sites/${deviceId}`,
      });
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json()).toEqual({ error: "invalid request" });
      const unsupported = await member.inject({
        headers: { "content-type": "text/csv" },
        method: "POST",
        payload: "theme",
        url: "/dashboard/preferences",
      });
      expect(unsupported.statusCode).toBe(415);
      expect(unsupported.body).not.toContain("its reference");
      const forbidden = await outsider.inject({ method: "GET", url: "/dashboard/devices" });
      expect(forbidden.statusCode).toBe(403);
      const unauthenticated = await anonymous.inject({ method: "GET", url: "/dashboard/devices" });
      expect(unauthenticated.statusCode).toBe(401);
      const unknown = await member.inject({ method: "GET", url: "/dashboard/unknown" });
      expect(unknown.statusCode).toBe(404);
      expect(records).toEqual([]);
    } finally {
      await Promise.all([member.close(), outsider.close(), anonymous.close()]);
    }
  });
});

describe("operator sessions that cannot be read", () => {
  /** An app that reads its sessions as the production server does (ADR-007). */
  function createSessionApp(logger: Logger, resolveSession: () => Promise<string | undefined>) {
    const service = new OperatorAuthenticationService(
      { resolveSession } as unknown as OperatorAuthenticationRepository,
      {} as OperatorOidcClient,
      origin,
    );
    return createOperatorApp({
      logger,
      resolver: (request) =>
        service.resolvePrincipal({
          method: request.method,
          origin: request.headers.origin,
          rawHeaders: request.raw.rawHeaders,
        }),
    });
  }

  it("logs the failure and answers as without a session", async () => {
    const { logger, records } = recordingLogger();
    const app = createSessionApp(logger, () => Promise.reject(refusedSummary()));
    try {
      for (const [url, route] of [
        [`/dashboard/devices?organization=${organizationId}`, "/dashboard/devices"],
        [`/device-presences/${deviceId}`, "/device-presences/:deviceId"],
      ] as const) {
        const withoutSession = await app.inject({ method: "GET", url });
        expect(withoutSession.statusCode).toBe(401);
        expect(records).toEqual([]);

        const unreadable = await app.inject({
          headers: { cookie: sessionCookie },
          method: "GET",
          url,
        });
        expect(unreadable.statusCode).toBe(401);
        expect(unreadable.body).toBe(withoutSession.body);
        expect(records).toEqual([
          [
            {
              error: {
                code: "23514",
                constraint: "incidents_summary_check",
                table: "incidents",
                type: "DatabaseError",
              },
              event: "operator-session-read-failed",
              method: "GET",
              route,
              stack: loggedStack,
            },
            "operator session read failed",
          ],
        ]);
        expectNothingPrivate(records);
        records.length = 0;
      }
    } finally {
      await app.close();
    }
  });

  it("logs nothing for a session that is absent, malformed, unknown or from another origin", async () => {
    const { logger, records } = recordingLogger();
    let reads = 0;
    const app = createSessionApp(logger, () => {
      reads += 1;
      return Promise.resolve(undefined);
    });
    try {
      for (const headers of [{}, { cookie: "__Host-remoteops-session=short" }]) {
        const response = await app.inject({ headers, method: "GET", url: "/dashboard/devices" });
        expect(response.statusCode).toBe(401);
      }
      const foreign = await app.inject({
        headers: { cookie: sessionCookie, origin: "https://elsewhere.example.test" },
        method: "POST",
        url: "/dashboard/preferences",
      });
      expect(foreign.statusCode).toBe(401);
      expect(reads).toBe(0);

      const unknown = await app.inject({
        headers: { cookie: sessionCookie },
        method: "GET",
        url: "/dashboard/devices",
      });
      expect(unknown.statusCode).toBe(401);
      expect(reads).toBe(1);
      expect(records).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
