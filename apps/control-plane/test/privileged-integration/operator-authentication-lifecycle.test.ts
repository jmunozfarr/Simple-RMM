import { randomBytes, randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";
import { OperatorAuthenticationRepository } from "../../src/operator-authentication/repository.js";

import { asError, createMigratorPool, throwFailures } from "./support.js";

async function cleanup(
  client: PoolClient,
  input: {
    readonly issuer: string;
    readonly sessionDigests: readonly Buffer[];
    readonly stateDigests: readonly Buffer[];
    readonly subject: string;
    readonly userId: string;
  },
): Promise<void> {
  const failures: Error[] = [];
  const remove = async (statement: string, values: unknown[], failure: string): Promise<void> => {
    try {
      await client.query(statement, values);
    } catch (error) {
      failures.push(asError(error, failure));
    }
  };

  await remove(
    "DELETE FROM remoteops.operator_sessions WHERE token_digest = ANY($1::bytea[])",
    [input.sessionDigests],
    "operator session cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.operator_authentication_transactions WHERE state_digest = ANY($1::bytea[])",
    [input.stateDigests],
    "operator authentication transaction cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.operator_identities WHERE issuer = $1 AND subject = $2",
    [input.issuer, input.subject],
    "operator identity cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.organization_memberships WHERE user_id = $1",
    [input.userId],
    "operator membership cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.users WHERE id = $1",
    [input.userId],
    "operator user cleanup failed",
  );

  if (failures.length === 1) {
    const [failure] = failures;
    if (failure !== undefined) {
      throw failure;
    }
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "privileged operator authentication fixture cleanup failed");
  }
}

async function expectFixtureAbsent(
  client: PoolClient,
  input: {
    readonly issuer: string;
    readonly sessionDigests: readonly Buffer[];
    readonly stateDigests: readonly Buffer[];
    readonly subject: string;
    readonly userId: string;
  },
): Promise<void> {
  const failures: Error[] = [];
  const verifyAbsent = async (
    statement: string,
    values: unknown[],
    failure: string,
  ): Promise<void> => {
    try {
      const result = await client.query<{ count: string }>(statement, values);
      expect(result.rows[0]?.count).toBe("0");
    } catch (error) {
      failures.push(asError(error, failure));
    }
  };

  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.operator_sessions WHERE token_digest = ANY($1::bytea[])",
    [input.sessionDigests],
    "operator session absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.operator_authentication_transactions WHERE state_digest = ANY($1::bytea[])",
    [input.stateDigests],
    "operator authentication transaction absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.operator_identities WHERE issuer = $1 AND subject = $2",
    [input.issuer, input.subject],
    "operator identity absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.organization_memberships WHERE user_id = $1",
    [input.userId],
    "operator membership absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.users WHERE id = $1",
    [input.userId],
    "operator user absence verification failed",
  );

  throwFailures(undefined, failures, "operator authentication fixture absence verification");
}

describe("privileged operator authentication lifecycle", () => {
  it("keeps provisioning privileged while runtime transactions and sessions fail closed", async () => {
    let runtimePool: Pool | undefined;
    let migratorPool: Pool | undefined;
    const userId = randomUUID();
    const issuer = "https://identity.example.test/tenant";
    const subject = `operator-${randomUUID()}`;
    const transactionDigest = randomBytes(32);
    const expiredTransactionDigest = randomBytes(32);
    const unknownSessionDigest = randomBytes(32);
    const sessionDigest = randomBytes(32);
    const invalidatedSessionDigest = randomBytes(32);
    let migratorClient: PoolClient | undefined;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      const runtimeDatabase = createRuntimePool();
      runtimePool = runtimeDatabase;
      const migratorDatabase = createMigratorPool();
      migratorPool = migratorDatabase;
      migratorClient = await migratorDatabase.connect();
      await migratorClient.query("INSERT INTO remoteops.users (id, display_name) VALUES ($1, $2)", [
        userId,
        "OIDC lifecycle operator",
      ]);
      await migratorClient.query(
        `INSERT INTO remoteops.operator_identities (issuer, subject, user_id)
         VALUES ($1, $2, $3)`,
        [issuer, subject, userId],
      );
      await migratorClient.query(
        `INSERT INTO remoteops.operator_authentication_transactions (
           state_digest, pkce_verifier, nonce, created_at, expires_at
         ) VALUES (
           $1, $2, $3, statement_timestamp() - interval '20 minutes',
           statement_timestamp() - interval '10 minutes'
         )`,
        [expiredTransactionDigest, "C".repeat(43), "D".repeat(43)],
      );

      const repository = new OperatorAuthenticationRepository(runtimeDatabase);
      await repository.storeTransaction({
        nonce: "B".repeat(43),
        pkceVerifier: "A".repeat(43),
        stateDigest: transactionDigest,
      });
      await expect(repository.consumeTransaction(transactionDigest)).resolves.toEqual({
        nonce: "B".repeat(43),
        pkceVerifier: "A".repeat(43),
      });
      await expect(repository.consumeTransaction(transactionDigest)).resolves.toBeUndefined();
      await expect(
        repository.consumeTransaction(expiredTransactionDigest),
      ).resolves.toBeUndefined();
      const expiredTransaction = await runtimeDatabase.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM remoteops.operator_authentication_transactions
         WHERE state_digest = $1`,
        [expiredTransactionDigest],
      );
      expect(expiredTransaction.rows).toEqual([{ count: "0" }]);

      await expect(
        repository.createSession({
          authenticatedAt: new Date(),
          issuer,
          subject: `unknown-${randomUUID()}`,
          tokenDigest: unknownSessionDigest,
        }),
      ).resolves.toBe(false);
      await expect(
        repository.createSession({
          authenticatedAt: new Date(),
          issuer,
          subject,
          tokenDigest: sessionDigest,
        }),
      ).resolves.toBe(true);
      await expect(repository.resolveSession(sessionDigest)).resolves.toBe(userId);
      await repository.revokeSession(sessionDigest);
      await expect(repository.resolveSession(sessionDigest)).resolves.toBeUndefined();

      await expect(
        repository.createSession({
          authenticatedAt: new Date(),
          issuer,
          subject,
          tokenDigest: invalidatedSessionDigest,
        }),
      ).resolves.toBe(true);
      await migratorClient.query(
        "DELETE FROM remoteops.operator_identities WHERE issuer = $1 AND subject = $2",
        [issuer, subject],
      );
      await expect(repository.resolveSession(invalidatedSessionDigest)).resolves.toBeUndefined();

      await expect(
        runtimeDatabase.query(
          "INSERT INTO remoteops.organizations (id, display_name) VALUES ($1, $2)",
          [randomUUID(), "Runtime organization insertion attempt"],
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        runtimeDatabase.query("INSERT INTO remoteops.users (id, display_name) VALUES ($1, $2)", [
          randomUUID(),
          "Runtime user insertion attempt",
        ]),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        runtimeDatabase.query(
          "INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'administrator')",
          [randomUUID(), userId],
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        runtimeDatabase.query(
          `INSERT INTO remoteops.operator_identities (issuer, subject, user_id)
           VALUES ($1, $2, $3)`,
          [issuer, `runtime-attempt-${randomUUID()}`, userId],
        ),
      ).rejects.toThrow(/permission denied/i);
    } catch (error) {
      primaryFailure = asError(error, "privileged operator authentication lifecycle failed");
    } finally {
      let teardownClient = migratorClient;
      if (teardownClient === undefined && migratorPool !== undefined) {
        try {
          teardownClient = await migratorPool.connect();
        } catch (error) {
          teardownFailures.push(
            asError(error, "operator authentication teardown client acquisition failed"),
          );
        }
      }

      let destroyTeardownConnection = primaryFailure !== undefined;
      if (teardownClient !== undefined) {
        const cleanupInput = {
          issuer,
          sessionDigests: [sessionDigest, invalidatedSessionDigest, unknownSessionDigest],
          stateDigests: [transactionDigest, expiredTransactionDigest],
          subject,
          userId,
        };
        try {
          await cleanup(teardownClient, cleanupInput);
        } catch (error) {
          destroyTeardownConnection = true;
          teardownFailures.push(asError(error, "operator authentication fixture cleanup failed"));
        }
        try {
          await expectFixtureAbsent(teardownClient, cleanupInput);
        } catch (error) {
          destroyTeardownConnection = true;
          teardownFailures.push(
            asError(error, "operator authentication fixture absence verification failed"),
          );
        }
        try {
          if (destroyTeardownConnection) {
            (teardownClient as unknown as { release(error?: Error | boolean): void }).release(true);
          } else {
            teardownClient.release();
          }
        } catch (error) {
          teardownFailures.push(asError(error, "operator authentication teardown release failed"));
        }
      }

      for (const [buffer, failure] of [
        [transactionDigest, "operator transaction digest disposal failed"],
        [expiredTransactionDigest, "expired operator transaction digest disposal failed"],
        [unknownSessionDigest, "unknown operator session digest disposal failed"],
        [sessionDigest, "operator session digest disposal failed"],
        [invalidatedSessionDigest, "invalidated operator session digest disposal failed"],
      ] as const) {
        try {
          buffer.fill(0);
        } catch (error) {
          teardownFailures.push(asError(error, failure));
        }
      }

      for (const [pool, failure] of [
        [runtimePool, "runtime privileged integration pool shutdown failed"],
        [migratorPool, "migrator privileged integration pool shutdown failed"],
      ] as const) {
        if (pool !== undefined) {
          try {
            await pool.end();
          } catch (error) {
            teardownFailures.push(asError(error, failure));
          }
        }
      }
    }

    throwFailures(primaryFailure, teardownFailures, "privileged operator authentication lifecycle");
  });
});
