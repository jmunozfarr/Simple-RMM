import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { Pool, type PoolClient } from "pg";
import { expect } from "vitest";

import { loadRuntimeDatabaseConfiguration } from "../../src/database/runtime-pool.js";

// Helpers of more than one privileged test. The runtime role's ordinary pool is
// the server's own, `createRuntimePool`.

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`missing required privileged integration configuration: ${name}`);
  }
  return value;
}

export function createMigratorPool(options: { readonly max?: number } = {}): Pool {
  const secretFile = requiredEnvironment("REMOTEOPS_MIGRATOR_DATABASE_SECRET_FILE");
  if (secretFile !== "/run/secrets/database-migrator/password") {
    throw new Error("the migrator credential must use the dedicated mounted secret file");
  }
  const password = readFileSync(secretFile, "utf8");
  if (password.length === 0) {
    throw new Error("the migrator database credential file is empty");
  }

  return new Pool({
    ...options,
    database: requiredEnvironment("REMOTEOPS_MIGRATOR_DATABASE_NAME"),
    host: requiredEnvironment("REMOTEOPS_MIGRATOR_DATABASE_HOST"),
    password,
    port: Number(requiredEnvironment("REMOTEOPS_MIGRATOR_DATABASE_PORT")),
    user: requiredEnvironment("REMOTEOPS_MIGRATOR_DATABASE_USER"),
  });
}

export function createSingleConnectionRuntimePool(): Pool {
  const configuration = { ...loadRuntimeDatabaseConfiguration(process.env), max: 1 };
  return new Pool(configuration);
}

/** Keeps an Error. Any other thrown value could hold a secret, so only the text stays. */
export function asError(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback);
}

/** Throws a test's failure together with those of its teardown, so that none hides another. */
export function throwFailures(
  primaryFailure: Error | undefined,
  teardownFailures: readonly Error[],
  message: string,
): void {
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

export async function rollbackIfOpen(
  client: PoolClient | undefined,
  transactionOpen: boolean,
): Promise<void> {
  if (client !== undefined && transactionOpen) {
    await client.query("ROLLBACK");
  }
}

/** Closes the connection, instead of returning it to its pool, if the rollback fails. */
export async function rollbackAndRelease(
  client: PoolClient | undefined,
  transactionOpen: boolean,
  teardownFailures: Error[],
): Promise<void> {
  if (client === undefined) {
    return;
  }

  let destroyConnection = false;
  if (transactionOpen) {
    try {
      await client.query("ROLLBACK");
    } catch (error) {
      teardownFailures.push(asError(error, "transaction rollback failed"));
      destroyConnection = true;
    }
  }

  try {
    if (destroyConnection) {
      (client as unknown as { release(error?: Error | boolean): void }).release(true);
    } else {
      client.release();
    }
  } catch (error) {
    teardownFailures.push(asError(error, "connection release failed"));
  }
}

export function databaseErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }

  return typeof error.code === "string" ? error.code : undefined;
}

export function databaseConstraint(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("constraint" in error)) {
    return undefined;
  }

  return typeof error.constraint === "string" ? error.constraint : undefined;
}

/** A failed statement aborts its transaction, so the check always goes back to a savepoint. */
async function checkWithinSavepoint(
  client: PoolClient,
  savepoint: string,
  check: () => Promise<void>,
): Promise<void> {
  await client.query(`SAVEPOINT ${savepoint}`);

  let primaryFailure: Error | undefined;
  try {
    await check();
  } catch (error) {
    primaryFailure = asError(error, "savepoint check failed");
  }

  const teardownFailures: Error[] = [];
  try {
    await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
  } catch (error) {
    teardownFailures.push(asError(error, "savepoint rollback failed"));
  }
  try {
    await client.query(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (error) {
    teardownFailures.push(asError(error, "savepoint release failed"));
  }
  throwFailures(primaryFailure, teardownFailures, "savepoint check");
}

export async function expectRejectedWithinSavepoint(
  client: PoolClient,
  statement: () => Promise<unknown>,
): Promise<void> {
  await checkWithinSavepoint(client, "expected_rejection", async () => {
    await expect(statement()).rejects.toThrow();
  });
}

export async function expectDatabaseFailureWithinSavepoint(
  client: PoolClient,
  savepoint: string,
  expectedCode: string,
  statement: () => Promise<unknown>,
  expectedConstraint?: string,
): Promise<void> {
  await checkWithinSavepoint(client, savepoint, async () => {
    const failure = await statement().then(
      () => new Error("expected database statement to fail"),
      (error: unknown) => error,
    );
    expect(databaseErrorCode(failure)).toBe(expectedCode);
    if (expectedConstraint !== undefined) {
      expect(databaseConstraint(failure)).toBe(expectedConstraint);
    }
  });
}

export interface Device {
  readonly assetId: string;
  readonly bindingId: string;
  readonly credentialId: string;
  readonly deviceId: string;
  readonly organizationId: string;
  readonly secret: Buffer;
}

export function device(organizationId: string): Device {
  return {
    assetId: randomUUID(),
    bindingId: randomUUID(),
    credentialId: randomUUID(),
    deviceId: randomUUID(),
    organizationId,
    secret: randomBytes(32),
  };
}
