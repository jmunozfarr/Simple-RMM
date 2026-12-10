import { randomBytes, randomUUID } from "node:crypto";

import type { FastifyInstance, InjectOptions } from "fastify";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp, type ControlPlaneAppOptions } from "../../src/app.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import type { SqlQueryable } from "../../src/database/sql-queryable.js";
import { createPgTransactionRunner } from "../../src/device-registration/transaction-runner.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import { startControlPlaneServer } from "../../src/server.js";

// PostgreSQL closes the server's connection here as it closes all of them when
// it restarts. A loss that nothing listened to would end the process, which
// Vitest reports as an unhandled error. Until the server gets a connection
// again, it refuses the devices' requests (ADR-009).

type Logger = NonNullable<ControlPlaneAppOptions["logger"]>;

const loggedStack = expect.any(Array) as unknown;

async function backendOf(queryable: SqlQueryable): Promise<number> {
  const result = await queryable.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  const [row] = result.rows;
  if (row === undefined) {
    throw new Error("expected the backend's process identifier");
  }
  return row.pid;
}

/** One valid request to each device route, from a device that does not exist. */
function deviceRequests(): InjectOptions[] {
  const secret = (): string => randomBytes(32).toString("base64url");
  const executionAttemptId = secret();
  const requests: [path: string, payload?: object][] = [
    ["enrollment", { deviceCredentialSecret: secret(), enrollmentAttemptId: secret() }],
    ["heartbeat"],
    ["health", { service: { state: "healthy" }, version: 1 }],
    ["jobs/poll"],
    [`jobs/${randomUUID()}/start`, { executionAttemptId }],
    [`jobs/${randomUUID()}/outcome`, { executionAttemptId, outcome: "ambiguous" }],
  ];
  return requests.map(([path, payload]) => ({
    headers: { authorization: `Bearer ${randomUUID()}.${secret()}` },
    method: "POST",
    url: `/v1/device/${path}`,
    ...(payload === undefined ? {} : { payload }),
  }));
}

describe("server whose database connection is lost", () => {
  let app: FastifyInstance;
  let losses: unknown[];
  /** The same role's other connections, which may close the server's. */
  let otherPool: Pool;
  let refusals: unknown[];
  let serverPool: Pool;

  function startServer(pool: Pool): Promise<FastifyInstance> {
    const ignore = (): void => undefined;
    const logger: Logger = {
      child: () => logger,
      debug: ignore,
      error: ignore,
      fatal: ignore,
      info: ignore,
      level: "info",
      trace: ignore,
      warn: (entry: unknown) => {
        const { event } = entry as { event?: unknown };
        if (event === "database-connection-lost") {
          losses.push(entry);
        } else if (event === "device-ingress-unavailable") {
          refusals.push(entry);
        }
      },
    };
    return startControlPlaneServer({
      appFactory: (dependencies) => {
        const application = createApp(dependencies, { logger });
        // Requests arrive through inject(), not through port 8443.
        (application as unknown as { listen: () => Promise<string> }).listen = () =>
          Promise.resolve("https://0.0.0.0:8443");
        return application;
      },
      environment: {},
      poolFactory: () => pool,
      readFile: () => Buffer.from("unused TLS material"),
      verifierLoader: () => createDeviceRegistrationVerifier(randomBytes(32)),
    });
  }

  beforeEach(async () => {
    losses = [];
    refusals = [];
    otherPool = createRuntimePool();
    serverPool = createRuntimePool();
    app = await startServer(serverPool);
  });

  afterEach(async () => {
    await app.close();
    await otherPool.end();
  });

  /** A heartbeat of an unknown device: the server looks it up in a transaction. */
  async function expectServerToAnswer(): Promise<void> {
    const response = await app.inject({
      headers: { authorization: `Bearer ${randomUUID()}.${randomBytes(32).toString("base64url")}` },
      method: "POST",
      url: "/v1/device/heartbeat",
    });
    expect(response.statusCode).toBe(401);
  }

  async function closeBackend(pid: number): Promise<void> {
    const result = await otherPool.query<{ closed: boolean }>(
      "SELECT pg_terminate_backend($1) AS closed",
      [pid],
    );
    expect(result.rows).toEqual([{ closed: true }]);
  }

  async function waitForLoss(): Promise<void> {
    await vi.waitFor(() => expect(losses).toHaveLength(1), { timeout: 5_000 });
  }

  it("logs the loss of an idle connection and answers with another one", async () => {
    await expectServerToAnswer();
    const closed = await backendOf(serverPool);
    expect(serverPool).toMatchObject({ idleCount: 1, totalCount: 1 });

    await closeBackend(closed);
    await waitForLoss();
    expect(losses).toEqual([
      {
        error: { code: "57P01", type: "DatabaseError" },
        event: "database-connection-lost",
        stack: loggedStack,
      },
    ]);
    expect(serverPool).toMatchObject({ idleCount: 0, totalCount: 0 });

    await expectServerToAnswer();
    expect(await backendOf(serverPool)).not.toBe(closed);
    expect(losses).toHaveLength(1);
  });

  it("fails only the transaction that loses its connection between two statements", async () => {
    const transactions = createPgTransactionRunner(serverPool);
    let closed = 0;
    await expect(
      transactions.run(async (client) => {
        closed = await backendOf(client);
        await closeBackend(closed);
        await waitForLoss();
        await client.query("SELECT 1");
      }),
    ).rejects.toThrow("not queryable");
    expect(losses).toEqual([
      {
        error: { code: "57P01", type: "DatabaseError" },
        event: "database-connection-lost",
        stack: loggedStack,
      },
    ]);
    expect(serverPool).toMatchObject({ idleCount: 0, totalCount: 0 });

    await expectServerToAnswer();
    expect(await backendOf(serverPool)).not.toBe(closed);
    expect(losses).toHaveLength(1);
  });

  it("fails only the transaction that loses its connection during a statement", async () => {
    const transactions = createPgTransactionRunner(serverPool);
    let closed = 0;
    const transaction = transactions.run(async (client) => {
      closed = await backendOf(client);
      await client.query("SELECT pg_sleep(4)");
    });
    const closeDuringStatement = async (): Promise<void> => {
      await vi.waitFor(
        async () => {
          const { rows } = await otherPool.query(
            "SELECT pid FROM pg_stat_activity WHERE pid = $1 AND wait_event = 'PgSleep'",
            [closed],
          );
          expect(rows).toEqual([{ pid: closed }]);
        },
        { timeout: 3_000 },
      );
      await closeBackend(closed);
    };
    // The statement's own error carries PostgreSQL's reason.
    await Promise.all([
      expect(transaction).rejects.toMatchObject({ code: "57P01" }),
      closeDuringStatement(),
    ]);
    expect(losses).toEqual([
      { error: { type: "Error" }, event: "database-connection-lost", stack: loggedStack },
    ]);
    expect(serverPool).toMatchObject({ idleCount: 0, totalCount: 0 });

    await expectServerToAnswer();
    expect(await backendOf(serverPool)).not.toBe(closed);
    expect(losses).toHaveLength(1);
  });

  it("refuses every device request while PostgreSQL cannot be reached", async () => {
    const unreachable = await startServer(
      createRuntimePool({ ...process.env, REMOTEOPS_RUNTIME_DATABASE_PORT: "1" }),
    );
    try {
      for (const request of deviceRequests()) {
        // With PostgreSQL the same request gets as far as its unknown credential.
        expect((await app.inject(request)).statusCode, request.url as string).toBe(401);
        expect(refusals).toEqual([]);

        const response = await unreachable.inject(request);
        expect(response.statusCode, request.url as string).toBe(503);
        expect(response.headers["retry-after"]).toBe("5");
        expect(response.json()).toEqual({ error: "service unavailable" });
        expect(refusals.splice(0)).toEqual([
          {
            error: { code: "ECONNREFUSED", type: "Error" },
            event: "device-ingress-unavailable",
            stack: loggedStack,
          },
        ]);
      }
    } finally {
      await unreachable.close();
    }
  });

  it("refuses a device request while other work holds every connection", async () => {
    const [request] = deviceRequests();
    const held = await Promise.all(Array.from({ length: 10 }, () => serverPool.connect()));
    try {
      const response = await app.inject(request as InjectOptions);
      expect(response.statusCode).toBe(503);
      expect(response.headers["retry-after"]).toBe("5");
      expect(refusals).toEqual([
        { error: { type: "Error" }, event: "device-ingress-unavailable", stack: loggedStack },
      ]);
    } finally {
      held.forEach((client) => client.release());
    }
    await expectServerToAnswer();
  });
});
