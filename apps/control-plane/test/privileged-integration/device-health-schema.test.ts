import { afterAll, describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";

describe("device health snapshot schema", () => {
  const pool = createRuntimePool();

  afterAll(async () => {
    await pool.end();
  });

  it("provides the scoped snapshot relation, immutable identity, and least-privilege runtime access", async () => {
    const [relation, columns, constraints, privileges] = await Promise.all([
      pool.query<{ readonly relation_name: string | null }>(
        "SELECT to_regclass('remoteops.device_health_snapshots')::text AS relation_name",
      ),
      pool.query<{
        readonly column_default: string | null;
        readonly column_name: string;
        readonly data_type: string;
        readonly is_nullable: "NO" | "YES";
      }>(
        `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'remoteops' AND table_name = 'device_health_snapshots'
         ORDER BY ordinal_position`,
      ),
      pool.query<{ readonly definition: string; readonly name: string }>(
        `SELECT conname AS name, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
         WHERE conrelid = 'remoteops.device_health_snapshots'::regclass
         ORDER BY conname`,
      ),
      pool.query<{ readonly column_name: string; readonly privilege_type: string }>(
        `SELECT privilege_type, column_name
         FROM information_schema.column_privileges
         WHERE table_schema = 'remoteops'
           AND table_name = 'device_health_snapshots'
           AND grantee = current_user
         ORDER BY privilege_type, column_name`,
      ),
    ]);

    expect(relation.rows).toEqual([{ relation_name: "remoteops.device_health_snapshots" }]);
    expect(columns.rows).toEqual([
      {
        column_default: null,
        column_name: "device_id",
        data_type: "uuid",
        is_nullable: "NO",
      },
      {
        column_default: null,
        column_name: "organization_id",
        data_type: "uuid",
        is_nullable: "NO",
      },
      {
        column_default: null,
        column_name: "asset_id",
        data_type: "uuid",
        is_nullable: "NO",
      },
      {
        column_default: null,
        column_name: "device_asset_binding_id",
        data_type: "uuid",
        is_nullable: "NO",
      },
      {
        column_default: null,
        column_name: "schema_version",
        data_type: "smallint",
        is_nullable: "NO",
      },
      {
        column_default: null,
        column_name: "service_state",
        data_type: "text",
        is_nullable: "NO",
      },
      {
        column_default: "clock_timestamp()",
        column_name: "received_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
      },
    ]);
    const definitions = new Map(
      constraints.rows.map((constraint) => [constraint.name, constraint.definition]),
    );
    expect(definitions.get("device_health_snapshots_pkey")).toContain("PRIMARY KEY (device_id)");
    expect(definitions.get("device_health_snapshots_organization_device_key")).toContain(
      "UNIQUE (organization_id, device_id)",
    );
    expect(definitions.get("device_health_snapshots_schema_version_check")).toContain(
      "schema_version = 1",
    );
    expect(definitions.get("device_health_snapshots_service_state_check")).toContain(
      "service_state = ANY",
    );
    for (const foreignKey of [
      "FOREIGN KEY (organization_id) REFERENCES remoteops.organizations(id)",
      "FOREIGN KEY (organization_id, device_id) REFERENCES remoteops.devices(organization_id, id)",
      "FOREIGN KEY (organization_id, asset_id) REFERENCES remoteops.assets(organization_id, id)",
      "FOREIGN KEY (organization_id, device_id, asset_id, device_asset_binding_id) REFERENCES remoteops.device_asset_bindings(organization_id, device_id, asset_id, id)",
    ]) {
      expect([...definitions.values()].some((definition) => definition.includes(foreignKey))).toBe(
        true,
      );
    }
    const byPrivilege = new Map<string, string[]>([
      ["INSERT", []],
      ["SELECT", []],
      ["UPDATE", []],
    ]);
    for (const privilege of privileges.rows) {
      byPrivilege.get(privilege.privilege_type)?.push(privilege.column_name);
    }
    expect(byPrivilege.get("INSERT")).toEqual([
      "asset_id",
      "device_asset_binding_id",
      "device_id",
      "organization_id",
      "schema_version",
      "service_state",
    ]);
    expect(byPrivilege.get("UPDATE")).toEqual([
      "asset_id",
      "device_asset_binding_id",
      "received_at",
      "schema_version",
      "service_state",
    ]);
    expect(byPrivilege.get("SELECT")).toEqual([
      "asset_id",
      "device_asset_binding_id",
      "device_id",
      "organization_id",
      "received_at",
      "schema_version",
      "service_state",
    ]);
  });
});
