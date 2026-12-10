import type { SqlQueryable } from "../database/sql-queryable.js";

export interface TransactionSqlClient extends SqlQueryable {
  release(): void;
}

export interface TransactionPool {
  connect(): Promise<TransactionSqlClient>;
}

export interface TransactionRunner {
  run<Result>(operation: (client: SqlQueryable) => Promise<Result>): Promise<Result>;
}

export function createPgTransactionRunner(pool: TransactionPool): TransactionRunner {
  return {
    async run<Result>(operation: (client: SqlQueryable) => Promise<Result>): Promise<Result> {
      const client = await pool.connect();

      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const result = await operation(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve the operation or commit failure.
        }
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
