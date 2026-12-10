import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import type { SqlQueryable } from "../../src/database/sql-queryable.js";
import createDeviceHealthService from "../../src/device-health/service.js";
import type { TransactionRunner } from "../../src/device-registration/service.js";
import {
  copyHighEntropySecretForVerification,
  parseCanonicalUuid,
  parseHighEntropySecret,
  type HighEntropySecret,
} from "../../src/device-registration/validation.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";

import { type QueryResponse, response } from "./support.js";

const credentialId = parseCanonicalUuid("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
const context = {
  assetId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  bindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  deviceId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  organizationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
};

class RecordingDatabase implements SqlQueryable {
  readonly queries: Array<{ readonly text: string; readonly values: readonly unknown[] }> = [];

  constructor(private readonly responses: readonly QueryResponse[]) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    const response = this.responses[this.queries.length];
    this.queries.push({ text, values: [...values] });

    if (response === undefined) {
      return Promise.reject(new Error("device health service made an unexpected query"));
    }

    return Promise.resolve({
      command: text.trimStart().startsWith("INSERT") ? "INSERT" : "SELECT",
      fields: [],
      oid: 0,
      rowCount: response.rowCount,
      rows: response.rows as Row[],
    });
  }
}

function createTransactionRunner(database: SqlQueryable): TransactionRunner {
  return {
    run: <Result>(operation: (client: SqlQueryable) => Promise<Result>): Promise<Result> =>
      operation(database),
  };
}

function createSecret(label: string): {
  readonly bytes: Buffer;
  readonly secret: HighEntropySecret;
} {
  const bytes = Buffer.alloc(32);
  bytes.write(label, "ascii");
  return { bytes, secret: parseHighEntropySecret(bytes) };
}

function expectDisposed(secret: HighEntropySecret): void {
  expect(() => copyHighEntropySecretForVerification(secret)).toThrow("invalid registration input");
}

describe("device health ingestion service", () => {
  it("verifies the current active heartbeat context then atomically creates or refreshes one snapshot", async () => {
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 17));
    const input = createSecret("health-service-secret");
    const databaseVerifier = verifier.createDeviceCredentialVerifier(credentialId, input.secret);
    const database = new RecordingDatabase([
      response([
        {
          asset_id: context.assetId,
          binding_id: context.bindingId,
          device_id: context.deviceId,
          organization_id: context.organizationId,
        },
      ]),
      response([{ locked: true }]),
      response([{ secret_verifier: databaseVerifier, verifier_key_id: verifier.keyId }]),
      response([], 1),
    ]);
    const service = createDeviceHealthService({
      transactionRunner: createTransactionRunner(database),
      verifier,
    });

    try {
      await expect(
        service.record(
          { credentialId, secret: input.secret },
          { schemaVersion: 1, serviceState: "healthy" },
        ),
      ).resolves.toBe(true);

      expect(database.queries).toHaveLength(4);
      expect(database.queries[0]?.text).toContain(
        "FROM remoteops.device_credentials AS credential",
      );
      expect(database.queries[0]?.text).toContain("binding.ended_at IS NULL");
      expect(database.queries[1]?.text).toContain("remoteops.lock_active_heartbeat_context");
      expect(database.queries[2]?.text).toContain("credential.state = 'active'");
      expect(database.queries[3]?.text).toContain("INSERT INTO remoteops.device_health_snapshots");
      expect(database.queries[3]?.text).toContain("ON CONFLICT (device_id) DO UPDATE");
      expect(database.queries[3]?.text).toContain("received_at = clock_timestamp()");
      expect(database.queries[3]?.text).not.toContain("credential_id");
      expect(database.queries[3]?.values).toEqual([
        context.organizationId,
        context.deviceId,
        context.assetId,
        context.bindingId,
        1,
        "healthy",
      ]);
      expectDisposed(input.secret);
      expect(databaseVerifier.every((byte) => byte === 0)).toBe(true);
    } finally {
      input.bytes.fill(0);
      databaseVerifier.fill(0);
    }
  });

  it("does not persist health after the current context lock rejects the candidate", async () => {
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 17));
    const input = createSecret("rejected-health-secret");
    const database = new RecordingDatabase([
      response([
        {
          asset_id: context.assetId,
          binding_id: context.bindingId,
          device_id: context.deviceId,
          organization_id: context.organizationId,
        },
      ]),
      response([{ locked: false }]),
    ]);
    const service = createDeviceHealthService({
      transactionRunner: createTransactionRunner(database),
      verifier,
    });

    try {
      await expect(
        service.record(
          { credentialId, secret: input.secret },
          { schemaVersion: 1, serviceState: "degraded" },
        ),
      ).resolves.toBe(false);

      expect(database.queries).toHaveLength(2);
      expect(database.queries.map((query) => query.text)).not.toContain(
        expect.stringContaining("device_health_snapshots"),
      );
      expectDisposed(input.secret);
    } finally {
      input.bytes.fill(0);
    }
  });
});
