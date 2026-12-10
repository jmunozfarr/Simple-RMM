import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import { IncidentRepository } from "../../src/incidents/repository.js";
import type { AuthorizationScope } from "../../src/tenant-authorization/policy.js";

const actorId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const assetId = "33333333-3333-4333-8333-333333333333";
const deviceId = "44444444-4444-4444-8444-444444444444";
const bindingId = "55555555-5555-4555-8555-555555555555";
const incidentId = "66666666-6666-4666-8666-666666666666";
const auditId = "77777777-7777-4777-8777-777777777777";
const correlationId = "88888888-8888-4888-8888-888888888888";

class RecordingDatabase {
  readonly calls: Array<{ readonly text: string; readonly values: readonly unknown[] }> = [];

  constructor(private readonly results: readonly (readonly QueryResultRow[])[]) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.calls.push({ text, values });
    const rows = this.results[this.calls.length - 1] ?? [];
    return Promise.resolve({
      command: "SELECT",
      fields: [],
      oid: 0,
      rowCount: rows.length,
      rows: [...rows] as Row[],
    });
  }
}

function scope(): AuthorizationScope {
  return { allowedRoles: ["administrator"], principalId: actorId } as unknown as AuthorizationScope;
}

function incidentRow() {
  return {
    asset_id: assetId,
    created_at: new Date("2026-08-23T02:30:00.000Z"),
    created_by_user_id: actorId,
    device_asset_binding_id: bindingId,
    device_id: deviceId,
    id: incidentId,
    organization_id: organizationId,
    state: "acknowledged",
    summary: "Disk replacement follow-up",
    updated_at: new Date("2026-08-23T02:31:00.000Z"),
  };
}

describe("incident repository", () => {
  it("lists only current-membership scoped incident summaries without selecting lifecycle history", async () => {
    const database = new RecordingDatabase([[incidentRow()]]);
    const repository = new IncidentRepository(database);

    await expect(repository.list(scope())).resolves.toMatchObject([
      {
        assetId,
        id: incidentId,
        organizationId,
        state: "acknowledged",
        summary: "Disk replacement follow-up",
      },
    ]);
    expect(database.calls).toHaveLength(1);
    expect(database.calls[0]?.text).toContain("membership.user_id = $1");
    expect(database.calls[0]?.text).not.toContain("incident_lifecycle_audit_events");
    expect(database.calls[0]?.values).toEqual([actorId, ["administrator"]]);
  });

  it("returns a direct incident with bounded scoped transition history", async () => {
    const database = new RecordingDatabase([
      [incidentRow()],
      [
        {
          actor_user_id: actorId,
          authorization_context: "current-organization-membership",
          correlation_id: correlationId,
          event_type: "incident-state-transition",
          from_state: "open",
          id: auditId,
          occurred_at: new Date("2026-08-23T02:31:00.000Z"),
          outcome: "succeeded",
          to_state: "acknowledged",
        },
      ],
    ]);
    const repository = new IncidentRepository(database);

    await expect(repository.findById(scope(), incidentId)).resolves.toMatchObject({
      assetId,
      createdByUserId: actorId,
      deviceAssetBindingId: bindingId,
      deviceId,
      id: incidentId,
      organizationId,
      state: "acknowledged",
      summary: "Disk replacement follow-up",
      history: [
        {
          actorUserId: actorId,
          correlationId,
          fromState: "open",
          id: auditId,
          toState: "acknowledged",
        },
      ],
    });
    expect(database.calls).toHaveLength(2);
    expect(database.calls[0]?.text).toContain("incident.id = $2");
    expect(database.calls[0]?.text).toContain("membership.user_id = $1");
    expect(database.calls[1]?.text).toContain("membership.user_id = $1");
    expect(database.calls[1]?.text).toContain("LIMIT 50");
    expect(database.calls[1]?.text).toContain("audit.incident_id = $3");
    expect(database.calls[1]?.values).toEqual([actorId, ["administrator"], incidentId]);
  });

  it("does not query history for a hidden or missing incident", async () => {
    const database = new RecordingDatabase([[]]);
    const repository = new IncidentRepository(database);

    await expect(repository.findById(scope(), incidentId)).resolves.toBeUndefined();
    expect(database.calls).toHaveLength(1);
  });
});
