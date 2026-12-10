import { afterAll, describe, expect, it } from "vitest";
import type { QueryResultRow } from "pg";

import { createRuntimePool } from "../../src/database/runtime-pool.js";

interface Column extends QueryResultRow {
  readonly column_default: string | null;
  readonly column_name: string;
  readonly data_type: string;
  readonly is_nullable: "NO" | "YES";
}

interface Privilege extends QueryResultRow {
  readonly column_name: string;
  readonly privilege_type: string;
  readonly table_name: string;
}

describe("incident schema", () => {
  const pool = createRuntimePool();

  afterAll(async () => {
    await pool.end();
  });

  it("provides immutable scoped targets, finite lifecycle/audit evidence, and least-privilege runtime access", async () => {
    const [relations, incidentColumns, auditColumns, constraints, triggers, privileges] =
      await Promise.all([
        pool.query<{ readonly relation_name: string | null }>(
          `SELECT to_regclass('remoteops.incidents')::text AS relation_name
         UNION ALL
         SELECT to_regclass('remoteops.incident_lifecycle_audit_events')::text AS relation_name
         ORDER BY relation_name`,
        ),
        pool.query<Column>(
          `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'remoteops' AND table_name = 'incidents'
         ORDER BY ordinal_position`,
        ),
        pool.query<Column>(
          `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'remoteops' AND table_name = 'incident_lifecycle_audit_events'
         ORDER BY ordinal_position`,
        ),
        pool.query<{
          readonly definition: string;
          readonly name: string;
          readonly table_name: string;
        }>(
          `SELECT pg_get_constraintdef(table_constraint.oid) AS definition,
                table_constraint.conname AS name,
                relation.relname AS table_name
         FROM pg_constraint AS table_constraint
         JOIN pg_class AS relation ON relation.oid = table_constraint.conrelid
         JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
         WHERE namespace.nspname = 'remoteops'
           AND relation.relname IN ('incidents', 'incident_lifecycle_audit_events')
         ORDER BY relation.relname, table_constraint.conname`,
        ),
        pool.query<{ readonly trigger_name: string }>(
          `SELECT DISTINCT trigger_name
         FROM information_schema.triggers
         WHERE event_object_schema = 'remoteops'
           AND event_object_table = 'incidents'
         ORDER BY trigger_name`,
        ),
        pool.query<Privilege>(
          `SELECT table_name, privilege_type, column_name
         FROM information_schema.column_privileges
         WHERE table_schema = 'remoteops'
           AND table_name IN ('incidents', 'incident_lifecycle_audit_events')
           AND grantee = current_user
         ORDER BY table_name, privilege_type, column_name`,
        ),
      ]);

    expect(relations.rows).toEqual([
      { relation_name: "remoteops.incident_lifecycle_audit_events" },
      { relation_name: "remoteops.incidents" },
    ]);
    expect(incidentColumns.rows).toEqual([
      { column_default: null, column_name: "id", data_type: "uuid", is_nullable: "NO" },
      {
        column_default: null,
        column_name: "organization_id",
        data_type: "uuid",
        is_nullable: "NO",
      },
      { column_default: null, column_name: "asset_id", data_type: "uuid", is_nullable: "NO" },
      { column_default: null, column_name: "device_id", data_type: "uuid", is_nullable: "YES" },
      {
        column_default: null,
        column_name: "device_asset_binding_id",
        data_type: "uuid",
        is_nullable: "YES",
      },
      { column_default: null, column_name: "summary", data_type: "text", is_nullable: "NO" },
      { column_default: null, column_name: "state", data_type: "text", is_nullable: "NO" },
      {
        column_default: null,
        column_name: "created_by_user_id",
        data_type: "uuid",
        is_nullable: "NO",
      },
      {
        column_default: "CURRENT_TIMESTAMP",
        column_name: "created_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
      },
      {
        column_default: "CURRENT_TIMESTAMP",
        column_name: "updated_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
      },
    ]);
    expect(auditColumns.rows).toEqual([
      { column_default: null, column_name: "id", data_type: "uuid", is_nullable: "NO" },
      {
        column_default: null,
        column_name: "organization_id",
        data_type: "uuid",
        is_nullable: "NO",
      },
      { column_default: null, column_name: "incident_id", data_type: "uuid", is_nullable: "NO" },
      {
        column_default: "CURRENT_TIMESTAMP",
        column_name: "occurred_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
      },
      {
        column_default: null,
        column_name: "actor_user_id",
        data_type: "uuid",
        is_nullable: "NO",
      },
      { column_default: null, column_name: "event_type", data_type: "text", is_nullable: "NO" },
      { column_default: null, column_name: "from_state", data_type: "text", is_nullable: "NO" },
      { column_default: null, column_name: "to_state", data_type: "text", is_nullable: "NO" },
      { column_default: null, column_name: "outcome", data_type: "text", is_nullable: "NO" },
      {
        column_default: null,
        column_name: "authorization_context",
        data_type: "text",
        is_nullable: "NO",
      },
      { column_default: null, column_name: "correlation_id", data_type: "uuid", is_nullable: "NO" },
    ]);

    const definitions = new Map(
      constraints.rows.map((constraint) => [
        `${constraint.table_name}:${constraint.name}`,
        constraint.definition,
      ]),
    );
    expect(definitions.get("incidents:incidents_pkey")).toContain("PRIMARY KEY (id)");
    expect(definitions.get("incidents:incidents_organization_id_id_key")).toContain(
      "UNIQUE (organization_id, id)",
    );
    expect(definitions.get("incidents:incidents_state_check")).toContain("state = ANY");
    expect(definitions.get("incidents:incidents_device_context_coherence_check")).toContain(
      "device_id IS NULL",
    );
    expect(
      definitions.get("incident_lifecycle_audit_events:incident_lifecycle_audit_events_pkey"),
    ).toContain("PRIMARY KEY (id)");
    expect(
      definitions.get(
        "incident_lifecycle_audit_events:incident_lifecycle_audit_events_transition_check",
      ),
    ).toContain("from_state = 'open'");
    for (const foreignKey of [
      "FOREIGN KEY (organization_id, asset_id) REFERENCES remoteops.assets(organization_id, id)",
      "FOREIGN KEY (organization_id, device_id) REFERENCES remoteops.devices(organization_id, id)",
      "FOREIGN KEY (organization_id, device_id, asset_id, device_asset_binding_id) REFERENCES remoteops.device_asset_bindings(organization_id, device_id, asset_id, id)",
      "FOREIGN KEY (organization_id, incident_id) REFERENCES remoteops.incidents(organization_id, id)",
    ]) {
      expect([...definitions.values()].some((definition) => definition.includes(foreignKey))).toBe(
        true,
      );
    }
    expect(triggers.rows).toEqual([{ trigger_name: "incidents_lifecycle_guard" }]);

    const byTableAndPrivilege = new Map<string, string[]>();
    for (const privilege of privileges.rows) {
      const key = `${privilege.table_name}:${privilege.privilege_type}`;
      byTableAndPrivilege.set(key, [
        ...(byTableAndPrivilege.get(key) ?? []),
        privilege.column_name,
      ]);
    }
    expect(byTableAndPrivilege).toEqual(
      new Map([
        [
          "incident_lifecycle_audit_events:INSERT",
          [
            "actor_user_id",
            "authorization_context",
            "correlation_id",
            "event_type",
            "from_state",
            "id",
            "incident_id",
            "organization_id",
            "outcome",
            "to_state",
          ],
        ],
        [
          "incident_lifecycle_audit_events:SELECT",
          [
            "actor_user_id",
            "authorization_context",
            "correlation_id",
            "event_type",
            "from_state",
            "id",
            "incident_id",
            "occurred_at",
            "organization_id",
            "outcome",
            "to_state",
          ],
        ],
        [
          "incidents:INSERT",
          [
            "asset_id",
            "created_by_user_id",
            "device_asset_binding_id",
            "device_id",
            "id",
            "organization_id",
            "state",
            "summary",
          ],
        ],
        [
          "incidents:SELECT",
          [
            "asset_id",
            "created_at",
            "created_by_user_id",
            "device_asset_binding_id",
            "device_id",
            "id",
            "organization_id",
            "state",
            "summary",
            "updated_at",
          ],
        ],
        ["incidents:UPDATE", ["state", "updated_at"]],
      ]),
    );
  });
});
