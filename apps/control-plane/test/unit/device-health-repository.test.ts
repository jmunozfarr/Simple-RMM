import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import { DeviceHealthRepository } from "../../src/device-health/repository.js";

import { authorizationScopeFor } from "./support.js";

interface RecordedQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

class RecordingDatabase {
  readonly queries: RecordedQuery[] = [];

  constructor(private readonly rows: readonly QueryResultRow[]) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.queries.push({ text, values: [...values] });
    return Promise.resolve({
      command: "SELECT",
      fields: [],
      oid: 0,
      rowCount: this.rows.length,
      rows: this.rows as Row[],
    });
  }
}

const organizationId = "22222222-2222-4222-8222-222222222222";
const principalId = "11111111-1111-4111-8111-111111111111";
const deviceId = "33333333-3333-4333-8333-333333333333";

function healthRow(overrides: Partial<QueryResultRow> = {}): QueryResultRow {
  return {
    asset_id: "44444444-4444-4444-8444-444444444444",
    device_id: deviceId,
    organization_id: organizationId,
    received_at: new Date("2026-08-21T17:00:00.000Z"),
    schema_version: 1,
    service_state: "healthy",
    ...overrides,
  };
}

describe("device health repository", () => {
  it("lists only current, active, membership-authorized health snapshots in stable order", async () => {
    const database = new RecordingDatabase([healthRow()]);
    const repository = new DeviceHealthRepository(database);

    await expect(
      repository.list(await authorizationScopeFor(principalId, "asset:read")),
    ).resolves.toEqual([
      {
        assetId: "44444444-4444-4444-8444-444444444444",
        deviceId,
        organizationId,
        receivedAt: new Date("2026-08-21T17:00:00.000Z"),
        schemaVersion: 1,
        serviceState: "healthy",
      },
    ]);

    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([principalId, ["administrator", "operator"]]);
    expect(database.queries[0]?.text).toContain(
      "FROM remoteops.device_health_snapshots AS snapshot",
    );
    expect(database.queries[0]?.text).toContain("binding.id = snapshot.device_asset_binding_id");
    expect(database.queries[0]?.text).toContain("binding.ended_at IS NULL");
    expect(database.queries[0]?.text).toContain("device.state = 'active'");
    expect(database.queries[0]?.text).toContain("asset.is_active = true");
    expect(database.queries[0]?.text).toContain(
      "membership.organization_id = snapshot.organization_id",
    );
    expect(database.queries[0]?.text).toContain("membership.user_id = $1");
    expect(database.queries[0]?.text).toContain(
      "ORDER BY snapshot.organization_id, snapshot.device_id",
    );
  });

  it("uses a parameterized direct identifier and returns no row when the snapshot is not visible", async () => {
    const database = new RecordingDatabase([]);
    const repository = new DeviceHealthRepository(database);

    await expect(
      repository.findByDeviceId(await authorizationScopeFor(principalId, "asset:read"), deviceId),
    ).resolves.toBeUndefined();

    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([
      principalId,
      deviceId,
      ["administrator", "operator"],
    ]);
    expect(database.queries[0]?.text).toContain("snapshot.device_id = $2");
    expect(database.queries[0]?.text).not.toContain(deviceId);
  });

  it("fails closed for malformed database rows", async () => {
    const repository = new DeviceHealthRepository(
      new RecordingDatabase([healthRow({ service_state: "unexpected" })]),
    );

    await expect(
      repository.list(await authorizationScopeFor(principalId, "asset:read")),
    ).rejects.toThrow("device health query returned an invalid row");
  });
});
