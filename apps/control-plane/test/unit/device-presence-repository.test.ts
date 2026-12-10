import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import { DevicePresenceRepository } from "../../src/device-presence/repository.js";

import { authorizationScopeFor } from "./support.js";

interface RecordedQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

class PresenceDatabase {
  readonly queries: RecordedQuery[] = [];

  constructor(private readonly rows: readonly QueryResultRow[]) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.queries.push({ text, values });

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
const evaluatedAt = new Date("2026-08-05T12:00:00.000Z");

function presenceRow(overrides: Partial<QueryResultRow> = {}): QueryResultRow {
  return {
    asset_id: "33333333-3333-4333-8333-333333333333",
    device_id: "44444444-4444-4444-8444-444444444444",
    last_heartbeat_received_at: new Date("2026-08-05T11:55:00.000Z"),
    organization_id: organizationId,
    ...overrides,
  };
}

describe("device presence repository", () => {
  it("lists active currently bound devices through latest-receipt and current-membership SQL", async () => {
    const database = new PresenceDatabase([presenceRow()]);
    const repository = new DevicePresenceRepository(database, () => evaluatedAt);

    await repository.list(await authorizationScopeFor(principalId, "asset:read"));

    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([principalId, ["administrator", "operator"]]);
    expect(database.queries[0]?.text).toContain("FROM remoteops.devices AS device");
    expect(database.queries[0]?.text).toContain("binding.ended_at IS NULL");
    expect(database.queries[0]?.text).toContain("device.state = 'active'");
    expect(database.queries[0]?.text).toContain("LEFT JOIN LATERAL");
    expect(database.queries[0]?.text).toContain("receipt.organization_id = device.organization_id");
    expect(database.queries[0]?.text).toContain("receipt.device_id = device.id");
    expect(database.queries[0]?.text).toContain("ORDER BY receipt.received_at DESC");
    expect(database.queries[0]?.text).toContain("LIMIT 1");
    expect(database.queries[0]?.text).toContain(
      "membership.organization_id = device.organization_id",
    );
    expect(database.queries[0]?.text).toContain("membership.user_id = $1");
    expect(database.queries[0]?.text).toContain("ORDER BY device.organization_id, device.id");
  });

  it("reports a stale device unknown, with the reason, while the control plane is degraded", async () => {
    const database = new PresenceDatabase([
      presenceRow({
        device_id: "44444444-4444-4444-8444-444444444441",
        last_heartbeat_received_at: null,
      }),
      presenceRow({
        device_id: "44444444-4444-4444-8444-444444444442",
        last_heartbeat_received_at: new Date("2026-08-05T11:55:00.000Z"),
      }),
      presenceRow({
        device_id: "44444444-4444-4444-8444-444444444443",
        last_heartbeat_received_at: new Date("2026-08-05T11:00:00.000Z"),
      }),
    ]);
    const evaluations: Date[] = [];
    const repository = new DevicePresenceRepository(database, () => evaluatedAt, {
      degradation: (at) => {
        evaluations.push(at);
        return "control-plane-refused-traffic";
      },
    });

    const presence = await repository.list(await authorizationScopeFor(principalId, "asset:read"));

    expect(evaluations).toEqual([evaluatedAt]);
    expect(presence.map(({ status, statusReason }) => [status, statusReason])).toEqual([
      ["unknown", null],
      ["online", null],
      ["unknown", "control-plane-refused-traffic"],
    ]);
  });

  it("projects unknown, inclusive-cutoff online, and stale offline rows from one clock sample", async () => {
    const database = new PresenceDatabase([
      presenceRow({
        device_id: "44444444-4444-4444-8444-444444444441",
        last_heartbeat_received_at: null,
      }),
      presenceRow({
        device_id: "44444444-4444-4444-8444-444444444442",
        last_heartbeat_received_at: new Date("2026-08-05T11:55:00.000Z"),
      }),
      presenceRow({
        device_id: "44444444-4444-4444-8444-444444444443",
        last_heartbeat_received_at: new Date("2026-08-05T11:54:59.999Z"),
      }),
    ]);
    let clockCalls = 0;
    const repository = new DevicePresenceRepository(database, () => {
      clockCalls += 1;
      return evaluatedAt;
    });

    const presence = await repository.list(await authorizationScopeFor(principalId, "asset:read"));

    expect(clockCalls).toBe(1);
    expect(
      presence.map(({ deviceId, evaluatedAt: itemEvaluatedAt, status, statusReason }) => ({
        deviceId,
        evaluatedAt: itemEvaluatedAt,
        status,
        statusReason,
      })),
    ).toEqual([
      {
        deviceId: "44444444-4444-4444-8444-444444444441",
        evaluatedAt,
        status: "unknown",
        statusReason: null,
      },
      {
        deviceId: "44444444-4444-4444-8444-444444444442",
        evaluatedAt,
        status: "online",
        statusReason: null,
      },
      {
        deviceId: "44444444-4444-4444-8444-444444444443",
        evaluatedAt,
        status: "offline",
        statusReason: null,
      },
    ]);
  });

  it("reads a direct device only through a parameterized identifier and current-membership predicate", async () => {
    const deviceId = "44444444-4444-4444-8444-444444444444";
    const database = new PresenceDatabase([presenceRow({ device_id: deviceId })]);
    const repository = new DevicePresenceRepository(database, () => evaluatedAt);

    const presence = await repository.findByDeviceId(
      await authorizationScopeFor(principalId, "asset:read"),
      deviceId,
    );

    expect(presence).toMatchObject({ deviceId, organizationId, status: "online" });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([
      principalId,
      deviceId,
      ["administrator", "operator"],
    ]);
    expect(database.queries[0]?.text).toContain("device.id = $2");
    expect(database.queries[0]?.text).toContain(
      "membership.organization_id = device.organization_id",
    );
    expect(database.queries[0]?.text).not.toContain(deviceId);
  });

  it("returns undefined when an authorized direct device is absent", async () => {
    const database = new PresenceDatabase([]);
    const repository = new DevicePresenceRepository(database, () => evaluatedAt);

    await expect(
      repository.findByDeviceId(
        await authorizationScopeFor(principalId, "asset:read"),
        "44444444-4444-4444-8444-444444444444",
      ),
    ).resolves.toBeUndefined();
  });

  it("fails closed when a database row does not contain a coherent direct organization-owned projection", async () => {
    const database = new PresenceDatabase([presenceRow({ organization_id: "not-a-uuid" })]);
    const repository = new DevicePresenceRepository(database, () => evaluatedAt);

    await expect(
      repository.list(await authorizationScopeFor(principalId, "asset:read")),
    ).rejects.toThrow("device presence query returned an invalid row");
  });

  it("lists the console's devices with names and health, not online first and by name within", async () => {
    const healthAt = new Date("2026-08-05T11:58:00.000Z");
    // The database orders by name; the repository then puts the devices
    // that are not online first, keeping that order within each presence.
    const database = new PresenceDatabase([
      namedRow({
        asset_name: "A online",
        device_id: "44444444-4444-4444-8444-444444444441",
        health_received_at: healthAt,
        health_state: "degraded",
        last_heartbeat_received_at: new Date("2026-08-05T11:59:00.000Z"),
      }),
      namedRow({
        asset_name: "B never",
        device_id: "44444444-4444-4444-8444-444444444442",
        last_heartbeat_received_at: null,
      }),
      namedRow({
        asset_name: "C offline",
        device_id: "44444444-4444-4444-8444-444444444443",
        last_heartbeat_received_at: new Date("2026-08-05T11:00:00.000Z"),
        site_name: "Madrid warehouse",
      }),
      namedRow({
        asset_name: "D offline",
        device_id: "44444444-4444-4444-8444-444444444444",
        last_heartbeat_received_at: new Date("2026-08-05T10:00:00.000Z"),
      }),
    ]);
    const repository = new DevicePresenceRepository(database, () => evaluatedAt);
    // A health scope with other roles than presence shows that each is applied.
    const presenceScope = await authorizationScopeFor(principalId, "device-presence:read");
    const healthScope = await authorizationScopeFor(principalId, "site:create");

    const devices = await repository.listWithNames(presenceScope, healthScope);

    expect(devices.map(({ names, presence }) => [names.asset, presence.status])).toEqual([
      ["C offline", "offline"],
      ["D offline", "offline"],
      ["B never", "unknown"],
      ["A online", "online"],
    ]);
    expect(devices[0]?.names).toEqual({
      asset: "C offline",
      organization: "Acme Field Services",
      site: "Madrid warehouse",
    });
    expect(devices[0]?.bindingId).toBe("55555555-5555-4555-8555-555555555555");
    expect(devices[0]?.health).toBeNull();
    expect(devices[3]?.health).toEqual({ receivedAt: healthAt, serviceState: "degraded" });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([
      principalId,
      ["administrator", "operator"],
      ["administrator"],
    ]);
    const text = database.queries[0]?.text ?? "";
    expect(text).toContain("device.state = 'active'");
    expect(text).toContain("binding.ended_at IS NULL");
    expect(text).toContain("membership.role = ANY($2::text[])");
    // The snapshot joins under the JSON health read's conditions and the health roles.
    expect(text).toContain("health.device_asset_binding_id = binding.id");
    expect(text).toContain("AND asset.is_active = true");
    expect(text).toContain("health_membership.organization_id = health.organization_id");
    expect(text).toContain("health_membership.role = ANY($3::text[])");
    expect(text).toContain("asset.organization_id = binding.organization_id");
    expect(text).toContain("ORDER BY asset.display_name, device.id");
  });

  it("finds one console device through a parameterized identifier", async () => {
    const deviceId = "44444444-4444-4444-8444-444444444444";
    const database = new PresenceDatabase([namedRow({ device_id: deviceId })]);
    const repository = new DevicePresenceRepository(database, () => evaluatedAt);
    const scope = await authorizationScopeFor(principalId, "asset:read");

    const device = await repository.findWithNames(scope, scope, deviceId);

    expect(device?.presence).toMatchObject({ deviceId, organizationId, status: "online" });
    expect(database.queries[0]?.values).toEqual([
      principalId,
      ["administrator", "operator"],
      ["administrator", "operator"],
      deviceId,
    ]);
    expect(database.queries[0]?.text).toContain("AND device.id = $4");
    expect(database.queries[0]?.text).not.toContain(deviceId);
    await expect(
      new DevicePresenceRepository(new PresenceDatabase([]), () => evaluatedAt).findWithNames(
        scope,
        scope,
        deviceId,
      ),
    ).resolves.toBeUndefined();
  });

  it("refuses scopes of two readers and incoherent console rows", async () => {
    const scope = await authorizationScopeFor(principalId, "asset:read");
    const otherReader = await authorizationScopeFor(
      "12121212-1212-4212-8212-121212121212",
      "asset:read",
    );
    const repository = new DevicePresenceRepository(
      new PresenceDatabase([namedRow()]),
      () => evaluatedAt,
    );

    await expect(repository.listWithNames(scope, otherReader)).rejects.toThrow(
      "device presence and health scopes belong to different readers",
    );
    for (const [row, message] of [
      [namedRow({ health_state: "rebooting", health_received_at: evaluatedAt }), "health"],
      [namedRow({ health_state: "healthy" }), "health"],
      [namedRow({ asset_name: null }), "names"],
      [namedRow({ binding_id: "not-a-uuid" }), "names"],
    ] as const) {
      await expect(
        new DevicePresenceRepository(new PresenceDatabase([row]), () => evaluatedAt).listWithNames(
          scope,
          scope,
        ),
        message,
      ).rejects.toThrow(/device query returned (an invalid health snapshot|invalid names)/);
    }
  });
});

function namedRow(overrides: Partial<QueryResultRow> = {}): QueryResultRow {
  return presenceRow({
    asset_name: "Cold storage unit",
    binding_id: "55555555-5555-4555-8555-555555555555",
    health_received_at: null,
    health_state: null,
    organization_name: "Acme Field Services",
    site_name: null,
    ...overrides,
  });
}
