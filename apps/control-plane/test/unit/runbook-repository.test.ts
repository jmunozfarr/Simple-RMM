import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import { RunbookCatalogRepository } from "../../src/runbooks/repository.js";
import type { AuthorizationScope } from "../../src/tenant-authorization/policy.js";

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

const principalId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const runbookId = "11111111-1111-4111-8111-111111111111";
const scope = {
  allowedRoles: ["administrator", "operator"],
  principalId,
} as unknown as AuthorizationScope;
const publishedAt = new Date("2026-08-24T12:00:00.000Z");
const withdrawnAt = new Date("2026-08-24T13:00:00.000Z");

function row(
  state: "active" | "withdrawn",
  overrides: Partial<QueryResultRow> = {},
): QueryResultRow {
  return {
    approval_required: true,
    input_contract_key: "collect-service-health-input",
    input_contract_revision: 1,
    operation_key: "collect-service-health",
    operation_revision: 2,
    published_at: publishedAt,
    result_contract_key: "collect-service-health-result",
    result_contract_revision: 3,
    runbook_id: runbookId,
    runbook_key: "collect-service-health",
    schema_version: 1,
    state,
    summary: "Collect bounded service health facts",
    title: "Collect service health",
    version: 4,
    withdrawal_reason: state === "withdrawn" ? "Unsafe operation contract" : null,
    withdrawn_at: state === "withdrawn" ? withdrawnAt : null,
    ...overrides,
  };
}

const activeRepresentation = {
  approvalRequired: true,
  eligibility: { state: "active" },
  inputContract: { key: "collect-service-health-input", revision: 1 },
  operation: { key: "collect-service-health", revision: 2 },
  publishedAt: "2026-08-24T12:00:00.000Z",
  resultContract: { key: "collect-service-health-result", revision: 3 },
  runbookId,
  runbookKey: "collect-service-health",
  schemaVersion: 1,
  summary: "Collect bounded service health facts",
  title: "Collect service health",
  version: 4,
};

describe("runbook catalogue repository", () => {
  it("lists only active closed-contract versions in the stable global order", async () => {
    const database = new RecordingDatabase([row("active")]);
    const repository = new RunbookCatalogRepository(database);

    await expect(repository.listActive(scope)).resolves.toEqual([activeRepresentation]);
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([principalId, ["administrator", "operator"]]);
    expect(database.queries[0]?.text).toContain("remoteops.runbook_operation_registry");
    expect(database.queries[0]?.text).toContain("remoteops.runbook_input_contract_registry");
    expect(database.queries[0]?.text).toContain("remoteops.runbook_result_contract_registry");
    expect(database.queries[0]?.text).toContain("remoteops.organization_memberships");
    expect(database.queries[0]?.text).toContain("eligibility.state = 'active'");
    expect(database.queries[0]?.text).toContain("ORDER BY definition.runbook_key, version.version");
  });

  it("returns an exact withdrawn version with discriminated historical eligibility", async () => {
    const database = new RecordingDatabase([row("withdrawn")]);
    const repository = new RunbookCatalogRepository(database);

    await expect(repository.findExact(scope, runbookId, 4)).resolves.toEqual({
      ...activeRepresentation,
      eligibility: {
        reason: "Unsafe operation contract",
        state: "withdrawn",
        withdrawnAt: "2026-08-24T13:00:00.000Z",
      },
    });
    expect(database.queries[0]?.values).toEqual([
      principalId,
      runbookId,
      4,
      ["administrator", "operator"],
    ]);
    expect(database.queries[0]?.text).toContain("version.runbook_id = $2");
    expect(database.queries[0]?.text).toContain("version.version = $3");
    expect(database.queries[0]?.text).not.toContain("eligibility.state = 'active'");
  });

  it("fails closed when membership was revoked before either SQL read", async () => {
    const listDatabase = new RecordingDatabase([]);
    const exactDatabase = new RecordingDatabase([]);

    await expect(new RunbookCatalogRepository(listDatabase).listActive(scope)).resolves.toEqual([]);
    await expect(
      new RunbookCatalogRepository(exactDatabase).findExact(scope, runbookId, 4),
    ).resolves.toBeUndefined();
    expect(listDatabase.queries[0]?.text).toContain("WHERE user_id = $1");
    expect(listDatabase.queries[0]?.text).toContain("AND role = ANY($2::text[])");
    expect(exactDatabase.queries[0]?.text).toContain("WHERE user_id = $1");
  });

  it("rejects an impossible eligibility shape rather than widening the public contract", async () => {
    const repository = new RunbookCatalogRepository(
      new RecordingDatabase([row("active", { state: "unknown" })]),
    );

    await expect(repository.listActive(scope)).rejects.toThrow("invalid runbook catalogue row");
  });
});
