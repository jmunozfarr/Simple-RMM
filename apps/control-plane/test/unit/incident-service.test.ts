import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import {
  createIncidentService,
  IncidentTransitionConflictError,
} from "../../src/incidents/service.js";
import type { TransactionRunner } from "../../src/device-registration/transaction-runner.js";
import type { AuthorizationScope } from "../../src/tenant-authorization/policy.js";

const actorId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const assetId = "33333333-3333-4333-8333-333333333333";
const deviceId = "44444444-4444-4444-8444-444444444444";
const bindingId = "55555555-5555-4555-8555-555555555555";
const incidentId = "66666666-6666-4666-8666-666666666666";
const auditId = "77777777-7777-4777-8777-777777777777";
const correlationId = "88888888-8888-4888-8888-888888888888";

interface Response {
  readonly rows: readonly QueryResultRow[];
}

class RecordingDatabase {
  readonly calls: Array<{ readonly text: string; readonly values: readonly unknown[] }> = [];

  constructor(private readonly responses: readonly Response[]) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.calls.push({ text, values });
    const response = this.responses[this.calls.length - 1];
    if (response === undefined) {
      throw new Error("unexpected query");
    }

    return Promise.resolve({
      command: "SELECT",
      fields: [],
      oid: 0,
      rowCount: response.rows.length,
      rows: [...response.rows] as Row[],
    });
  }
}

function scope(): AuthorizationScope {
  return { allowedRoles: ["administrator"], principalId: actorId } as unknown as AuthorizationScope;
}

function transactionRunner(database: RecordingDatabase): TransactionRunner {
  return {
    run: (operation) => operation(database),
  };
}

// What `createOnce`'s first statement returns when it inserted nothing.
function emptyAttempt(targetFound: boolean) {
  return {
    asset_id: null,
    created_at: null,
    created_by_user_id: null,
    device_asset_binding_id: null,
    device_id: null,
    id: null,
    organization_id: null,
    state: null,
    summary: null,
    target_found: targetFound,
    updated_at: null,
  };
}

function incidentRow(state: "open" | "acknowledged" | "resolved") {
  return {
    asset_id: assetId,
    created_at: new Date("2026-08-23T02:30:00.000Z"),
    created_by_user_id: actorId,
    device_asset_binding_id: bindingId,
    device_id: deviceId,
    id: incidentId,
    organization_id: organizationId,
    state,
    summary: "Disk replacement follow-up",
    updated_at: new Date("2026-08-23T02:30:00.000Z"),
  };
}

describe("incident service", () => {
  it("creates an open incident only from the authorized same-organization active binding context", async () => {
    const database = new RecordingDatabase([{ rows: [incidentRow("open")] }]);
    const service = createIncidentService({
      transactionRunner: transactionRunner(database),
      uuidFactory: () => incidentId,
    });

    const incident = await service.create(scope(), {
      assetId,
      deviceId,
      organizationId,
      summary: "Disk replacement follow-up",
    });

    expect(incident).toMatchObject({
      assetId,
      createdByUserId: actorId,
      deviceAssetBindingId: bindingId,
      deviceId,
      id: incidentId,
      organizationId,
      state: "open",
      summary: "Disk replacement follow-up",
    });
    expect(database.calls).toHaveLength(1);
    expect(database.calls[0]?.text).toContain("binding.ended_at IS NULL");
    expect(database.calls[0]?.text).toContain("membership.user_id = $1");
    expect(database.calls[0]?.values).toEqual([
      actorId,
      organizationId,
      assetId,
      deviceId,
      incidentId,
      "Disk replacement follow-up",
      ["administrator"],
    ]);
  });

  it("compares the locked current state and writes one finite audit row with a successful transition", async () => {
    const transitioned = {
      ...incidentRow("acknowledged"),
      updated_at: new Date("2026-08-23T02:31:00.000Z"),
    };
    const database = new RecordingDatabase([
      { rows: [{ state: "open" }] },
      { rows: [transitioned] },
      { rows: [{ id: auditId }] },
    ]);
    const generatedIds = [correlationId, auditId];
    const service = createIncidentService({
      transactionRunner: transactionRunner(database),
      uuidFactory: () => generatedIds.shift() ?? "unexpected-id",
    });

    const incident = await service.transition(scope(), {
      expectedState: "open",
      incidentId,
      state: "acknowledged",
    });

    expect(incident).toMatchObject({ id: incidentId, state: "acknowledged" });
    expect(database.calls).toHaveLength(3);
    expect(database.calls[0]?.text).toContain("FOR UPDATE");
    expect(database.calls[0]?.text).toContain("membership.user_id = $1");
    expect(database.calls[1]?.values).toEqual([
      "acknowledged",
      incidentId,
      actorId,
      ["administrator"],
    ]);
    expect(database.calls[2]?.text).toContain("incident-state-transition");
    expect(database.calls[2]?.values).toEqual([
      auditId,
      organizationId,
      incidentId,
      actorId,
      "open",
      "acknowledged",
      correlationId,
    ]);
  });

  it("rejects stale or non-directed transitions before changing the incident or writing audit evidence", async () => {
    const staleDatabase = new RecordingDatabase([{ rows: [{ state: "acknowledged" }] }]);
    const invalidDatabase = new RecordingDatabase([{ rows: [{ state: "resolved" }] }]);
    const staleService = createIncidentService({
      transactionRunner: transactionRunner(staleDatabase),
      uuidFactory: () => incidentId,
    });
    const invalidService = createIncidentService({
      transactionRunner: transactionRunner(invalidDatabase),
      uuidFactory: () => incidentId,
    });

    await expect(
      staleService.transition(scope(), { expectedState: "open", incidentId, state: "resolved" }),
    ).rejects.toBeInstanceOf(IncidentTransitionConflictError);
    await expect(
      invalidService.transition(scope(), {
        expectedState: "resolved",
        incidentId,
        state: "acknowledged",
      }),
    ).rejects.toBeInstanceOf(IncidentTransitionConflictError);
    expect(staleDatabase.calls).toHaveLength(1);
    expect(invalidDatabase.calls).toHaveLength(1);
  });

  describe("recording once with a request identifier (ADR-008)", () => {
    const input = { assetId, deviceId, organizationId, summary: "Disk replacement follow-up" };

    function serviceOver(database: RecordingDatabase) {
      return createIncidentService({
        transactionRunner: transactionRunner(database),
        // The request identifier is the id: the service generates none.
        uuidFactory: () => {
          throw new Error("createOnce generated an identifier");
        },
      });
    }

    it("records the incident with the request identifier, in one authorized statement", async () => {
      const database = new RecordingDatabase([
        { rows: [{ ...incidentRow("open"), target_found: true }] },
      ]);

      await expect(serviceOver(database).createOnce(scope(), input, incidentId)).resolves.toEqual({
        incident: expect.objectContaining({ id: incidentId, state: "open" }) as unknown,
        outcome: "created",
      });
      expect(database.calls).toHaveLength(1);
      // Every constraint: the identifier is also unique with its organization,
      // and a concurrent post of the same form can meet either one.
      expect(database.calls[0]?.text).toContain("ON CONFLICT DO NOTHING");
      expect(database.calls[0]?.text).toContain("binding.ended_at IS NULL");
      expect(database.calls[0]?.text).toContain("membership.role = ANY($7::text[])");
      expect(database.calls[0]?.values).toEqual([
        actorId,
        organizationId,
        assetId,
        deviceId,
        incidentId,
        "Disk replacement follow-up",
        ["administrator"],
      ]);
    });

    it("finds the caller's same request instead of writing, even once the target has gone", async () => {
      for (const targetFound of [true, false]) {
        const database = new RecordingDatabase([
          { rows: [emptyAttempt(targetFound)] },
          { rows: [incidentRow("acknowledged")] },
        ]);

        await expect(serviceOver(database).createOnce(scope(), input, incidentId)).resolves.toEqual(
          {
            incident: expect.objectContaining({ id: incidentId, state: "acknowledged" }) as unknown,
            outcome: "repeated",
          },
        );
        // The second statement reads the incident only within the caller's memberships.
        expect(database.calls[1]?.text).toContain("membership.user_id = $1");
        expect(database.calls[1]?.text).toContain("membership.role = ANY($3::text[])");
        expect(database.calls[1]?.values).toEqual([actorId, incidentId, ["administrator"]]);
      }
    });

    it("tells a taken identifier from a missing target, without the other record", async () => {
      const otherId = "99999999-9999-4999-8999-999999999999";
      const others = [
        undefined,
        { ...incidentRow("open"), created_by_user_id: otherId },
        { ...incidentRow("open"), organization_id: otherId },
        { ...incidentRow("open"), asset_id: otherId },
        { ...incidentRow("open"), device_asset_binding_id: null, device_id: null },
        { ...incidentRow("open"), summary: "Another summary" },
      ];
      for (const other of others) {
        for (const [targetFound, outcome] of [
          [true, "taken"],
          [false, "not-found"],
        ] as const) {
          const database = new RecordingDatabase([
            { rows: [emptyAttempt(targetFound)] },
            { rows: other === undefined ? [] : [other] },
          ]);

          await expect(
            serviceOver(database).createOnce(scope(), input, incidentId),
          ).resolves.toEqual({ outcome });
          expect(database.calls).toHaveLength(2);
        }
      }
    });

    it("refuses an attempt that does not return exactly one row", async () => {
      for (const rows of [[], [emptyAttempt(true), emptyAttempt(true)], [{ id: null }]]) {
        const database = new RecordingDatabase([{ rows }]);

        await expect(serviceOver(database).createOnce(scope(), input, incidentId)).rejects.toThrow(
          "incident creation returned an invalid attempt",
        );
      }
    });
  });
});
