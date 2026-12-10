import { randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createApp,
  type ControlPlaneAppOptions,
  type ControlPlaneDependencies,
} from "../../src/app.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";

// What the log keeps of PostgreSQL's own errors, whose texts quote the data of
// the statement. Every statement here fails, so none leaves a row.

const customerText = "Boiler 7, 12 Harbour Street";
const insertIncident = `INSERT INTO remoteops.incidents (
   id, organization_id, asset_id, summary, state, created_by_user_id
 ) VALUES ($1, $2, $3, $4, $5, $6)`;

type Logger = NonNullable<ControlPlaneAppOptions["logger"]>;

interface PostgresqlError extends Error {
  readonly detail?: string;
  readonly where?: string;
}

describe("operator failure log with PostgreSQL's errors", () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createRuntimePool();
  });

  afterAll(async () => {
    await pool.end();
  });

  /** Runs the statement as an operator page's read, and returns its error and the log. */
  async function failWith(statement: string, values: unknown[]) {
    const errors: PostgresqlError[] = [];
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
    const read = async (): Promise<never> => {
      try {
        await pool.query(statement, values);
      } catch (error) {
        errors.push(error as PostgresqlError);
        throw error;
      }
      throw new Error("the statement did not fail");
    };
    const app = createApp(
      {
        assetRepository: {} as ControlPlaneDependencies["assetRepository"],
        authorizationPolicy: {
          authorize: () => Promise.resolve({} as never),
        },
        credentialRecoveryAuthorizationService:
          {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
        credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
        devicePresenceRepository: {
          findByDeviceId: read,
          findWithNames: read,
          list: read,
          listViewerOrganizations: read,
          listWithNames: read,
        },
        registrationMaterialIssuanceService:
          {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
        siteRepository: {} as ControlPlaneDependencies["siteRepository"],
        trustedPrincipalResolver: () => randomUUID(),
      },
      { logger },
    );
    try {
      const response = await app.inject({ method: "GET", url: "/dashboard/devices" });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain("Harbour");
    } finally {
      await app.close();
    }
    const [error] = errors;
    const [entry] = records[0] ?? [];
    if (error === undefined || entry === undefined || records.length !== 1) {
      throw new Error("expected one PostgreSQL error and one log record");
    }
    return { entry, error };
  }

  function expectNothingOf(entry: unknown, values: readonly string[]): void {
    const logged = JSON.stringify(entry);
    expect(logged).not.toMatch(/boiler|harbour/i);
    for (const value of values) {
      expect(logged).not.toContain(value);
    }
  }

  it("names the constraint, not the row that PostgreSQL quotes", async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
    const { entry, error } = await failWith(insertIncident, [
      ids[0],
      ids[1],
      ids[2],
      `${customerText} `,
      "open",
      ids[3],
    ]);
    // The risk is real: the error repeats the customer's text and identifiers.
    expect(error.detail).toContain(customerText);
    expect(error.detail).toContain(ids[1]);
    expect(entry).toMatchObject({
      error: {
        code: "23514",
        constraint: "incidents_summary_check",
        table: "incidents",
        type: "DatabaseError",
      },
      event: "operator-request-failed",
      route: "/dashboard/devices",
    });
    // pg points the trace at the code that made the query.
    expect((entry as { stack: string[] }).stack).toContainEqual(
      expect.stringMatching(/^at .*operator-failure-log\.test\.ts:\d+:\d+\)?$/),
    );
    expectNothingOf(entry, ids);
  });

  it("names the code, not the value that PostgreSQL's message quotes", async () => {
    const { entry, error } = await failWith("SELECT $1::uuid", [customerText]);
    expect(error.message).toContain(customerText);
    expect(entry).toMatchObject({ error: { code: "22P02", type: "DatabaseError" } });
    expectNothingOf(entry, []);
  });

  it("names the database function and the line that raised the error", async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
    const { entry, error } = await failWith(insertIncident, [
      ids[0],
      ids[1],
      ids[2],
      customerText,
      "resolved",
      ids[3],
    ]);
    expect(error.where).toMatch(/^PL\/pgSQL function /);
    expect(entry).toMatchObject({
      error: {
        code: "P0001",
        raisedBy: "remoteops.enforce_incident_lifecycle() line 5",
        type: "DatabaseError",
      },
    });
    expectNothingOf(entry, ids);
  });
});
