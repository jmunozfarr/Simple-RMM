import { readFileSync } from "node:fs";

import { Pool, type PoolConfig } from "pg";
import { z } from "zod";

const runtimeDatabaseEnvironmentSchema = z.object({
  REMOTEOPS_RUNTIME_DATABASE_HOST: z.string().min(1),
  REMOTEOPS_RUNTIME_DATABASE_NAME: z.string().min(1),
  REMOTEOPS_RUNTIME_DATABASE_PORT: z.coerce.number().int().min(1).max(65_535),
  REMOTEOPS_RUNTIME_DATABASE_SECRET_FILE: z.string().min(1),
  REMOTEOPS_RUNTIME_DATABASE_USER: z.string().min(1),
});

export type RuntimeDatabaseConfiguration = Pick<
  PoolConfig,
  "database" | "host" | "password" | "port" | "user"
>;

export function loadRuntimeDatabaseConfiguration(
  environment: NodeJS.ProcessEnv,
): RuntimeDatabaseConfiguration {
  const values = runtimeDatabaseEnvironmentSchema.parse(environment);
  const password = readFileSync(values.REMOTEOPS_RUNTIME_DATABASE_SECRET_FILE, "utf8");

  if (password.length === 0) {
    throw new Error("the runtime database credential file is empty");
  }

  return {
    database: values.REMOTEOPS_RUNTIME_DATABASE_NAME,
    host: values.REMOTEOPS_RUNTIME_DATABASE_HOST,
    password,
    port: values.REMOTEOPS_RUNTIME_DATABASE_PORT,
    user: values.REMOTEOPS_RUNTIME_DATABASE_USER,
  };
}

/**
 * ADR-009: a connection request waits at most 2 seconds, and a
 * statement at most 5 seconds, so that a stuck transaction rolls back instead
 * of holding a connection.
 */
export const RUNTIME_POOL_CONNECTION_TIMEOUT_MILLISECONDS = 2_000;
export const RUNTIME_STATEMENT_TIMEOUT_MILLISECONDS = 5_000;

export function createRuntimePool(environment: NodeJS.ProcessEnv = process.env): Pool {
  return new Pool({
    ...loadRuntimeDatabaseConfiguration(environment),
    connectionTimeoutMillis: RUNTIME_POOL_CONNECTION_TIMEOUT_MILLISECONDS,
    statement_timeout: RUNTIME_STATEMENT_TIMEOUT_MILLISECONDS,
  });
}

/**
 * Reports each connection that is lost while it is idle or in a transaction,
 * for example because PostgreSQL restarts. During a `pool.query`, the query's
 * own error tells it. The pool opens another connection when it needs one.
 *
 * pg emits the loss as an `error` event, on the connection's client and, if the
 * connection was idle, on the pool too. Node.js ends the process on an `error`
 * event that nothing listens to, so both need a listener.
 */
export function reportLostConnections(pool: Pool, report: (error: unknown) => void): void {
  pool.on("connect", (client) => {
    let reported = false;
    client.on("error", (error) => {
      // PostgreSQL's reason and the end of the connection can be two events.
      if (!reported) {
        reported = true;
        report(error);
      }
    });
  });
  pool.on("error", () => {
    // The client has already reported it.
  });
}
