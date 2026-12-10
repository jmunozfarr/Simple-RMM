import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createRuntimePool,
  loadRuntimeDatabaseConfiguration,
} from "../../src/database/runtime-pool.js";

describe("runtime database configuration", () => {
  it("reads the database password from the configured mounted secret file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "remoteops-runtime-secret-"));
    const secretFile = join(directory, "runtime-password");

    try {
      await writeFile(secretFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
      await chmod(secretFile, 0o600);

      const configuration = loadRuntimeDatabaseConfiguration({
        REMOTEOPS_RUNTIME_DATABASE_HOST: "postgres",
        REMOTEOPS_RUNTIME_DATABASE_NAME: "remoteops",
        REMOTEOPS_RUNTIME_DATABASE_PORT: "5432",
        REMOTEOPS_RUNTIME_DATABASE_SECRET_FILE: secretFile,
        REMOTEOPS_RUNTIME_DATABASE_USER: "remoteops_runtime",
      });

      expect(configuration).toMatchObject({
        database: "remoteops",
        host: "postgres",
        port: 5432,
        user: "remoteops_runtime",
      });
      expect(configuration.password).toHaveLength(43);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("bounds connection acquisition and statement time (ADR-009)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "remoteops-runtime-secret-"));
    const secretFile = join(directory, "runtime-password");

    try {
      await writeFile(secretFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
      const pool = createRuntimePool({
        REMOTEOPS_RUNTIME_DATABASE_HOST: "postgres",
        REMOTEOPS_RUNTIME_DATABASE_NAME: "remoteops",
        REMOTEOPS_RUNTIME_DATABASE_PORT: "5432",
        REMOTEOPS_RUNTIME_DATABASE_SECRET_FILE: secretFile,
        REMOTEOPS_RUNTIME_DATABASE_USER: "remoteops_runtime",
      });
      try {
        // pg-pool keeps its effective configuration in `options`.
        expect((pool as unknown as { options: Record<string, unknown> }).options).toMatchObject({
          connectionTimeoutMillis: 2_000,
          max: 10,
          statement_timeout: 5_000,
        });
      } finally {
        await pool.end();
      }
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});
