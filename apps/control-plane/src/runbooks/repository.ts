import type { QueryResultRow } from "pg";
import { z } from "zod";

import type { SqlQueryable } from "../database/sql-queryable.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";

export type RunbookEligibility =
  | Readonly<{ readonly state: "active" }>
  | Readonly<{
      readonly reason: string;
      readonly state: "withdrawn";
      readonly withdrawnAt: string;
    }>;

export interface RunbookCatalogEntry {
  readonly approvalRequired: boolean;
  readonly eligibility: RunbookEligibility;
  readonly inputContract: Readonly<{ readonly key: string; readonly revision: number }>;
  readonly operation: Readonly<{ readonly key: string; readonly revision: number }>;
  readonly publishedAt: string;
  readonly resultContract: Readonly<{ readonly key: string; readonly revision: number }>;
  readonly runbookId: string;
  readonly runbookKey: string;
  readonly schemaVersion: number;
  readonly summary: string;
  readonly title: string;
  readonly version: number;
}

export interface RunbookCatalogReader {
  findExact(
    scope: AuthorizationScope,
    runbookId: string,
    version: number,
  ): Promise<RunbookCatalogEntry | undefined>;
  listActive(scope: AuthorizationScope): Promise<readonly RunbookCatalogEntry[]>;
  listCatalogue(scope: AuthorizationScope): Promise<readonly RunbookCatalogEntry[]>;
}

const positiveInteger = z.number().int().positive();
const baseRowSchema = z.object({
  approval_required: z.boolean(),
  input_contract_key: z.string().min(1),
  input_contract_revision: positiveInteger,
  operation_key: z.string().min(1),
  operation_revision: positiveInteger,
  published_at: z.date(),
  result_contract_key: z.string().min(1),
  result_contract_revision: positiveInteger,
  runbook_id: z.string().uuid(),
  runbook_key: z.string().min(1),
  schema_version: positiveInteger,
  summary: z.string().min(1),
  title: z.string().min(1),
  version: positiveInteger,
});
const runbookRowSchema = z.discriminatedUnion("state", [
  baseRowSchema
    .extend({
      state: z.literal("active"),
      withdrawal_reason: z.null(),
      withdrawn_at: z.null(),
    })
    .strict(),
  baseRowSchema
    .extend({
      state: z.literal("withdrawn"),
      withdrawal_reason: z.string().min(1),
      withdrawn_at: z.date(),
    })
    .strict(),
]);

type RunbookRow = z.infer<typeof runbookRowSchema> & QueryResultRow;

const catalogueColumns = `
  definition.id AS runbook_id,
  definition.runbook_key,
  version.version,
  version.schema_version,
  version.operation_key,
  version.operation_revision,
  version.input_contract_key,
  version.input_contract_revision,
  version.result_contract_key,
  version.result_contract_revision,
  version.title,
  version.summary,
  version.approval_required,
  version.published_at,
  eligibility.state,
  eligibility.withdrawn_at,
  eligibility.withdrawal_reason`;

const catalogueRelations = `
  FROM remoteops.runbook_definitions AS definition
  JOIN remoteops.runbook_versions AS version
    ON version.runbook_id = definition.id
  JOIN remoteops.runbook_version_eligibility AS eligibility
    ON eligibility.runbook_id = version.runbook_id
   AND eligibility.version = version.version
  JOIN remoteops.runbook_operation_registry AS operation
    ON operation.operation_key = version.operation_key
   AND operation.revision = version.operation_revision
  JOIN remoteops.runbook_input_contract_registry AS input_contract
    ON input_contract.contract_key = version.input_contract_key
   AND input_contract.revision = version.input_contract_revision
  JOIN remoteops.runbook_result_contract_registry AS result_contract
    ON result_contract.contract_key = version.result_contract_key
   AND result_contract.revision = version.result_contract_revision`;

function entryFromRow(input: QueryResultRow): RunbookCatalogEntry {
  const parsed = runbookRowSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error("invalid runbook catalogue row");
  }
  const row = parsed.data;

  return {
    approvalRequired: row.approval_required,
    eligibility:
      row.state === "active"
        ? { state: "active" }
        : {
            reason: row.withdrawal_reason,
            state: "withdrawn",
            withdrawnAt: row.withdrawn_at.toISOString(),
          },
    inputContract: {
      key: row.input_contract_key,
      revision: row.input_contract_revision,
    },
    operation: {
      key: row.operation_key,
      revision: row.operation_revision,
    },
    publishedAt: row.published_at.toISOString(),
    resultContract: {
      key: row.result_contract_key,
      revision: row.result_contract_revision,
    },
    runbookId: row.runbook_id,
    runbookKey: row.runbook_key,
    schemaVersion: row.schema_version,
    summary: row.summary,
    title: row.title,
    version: row.version,
  };
}

export class RunbookCatalogRepository implements RunbookCatalogReader {
  constructor(private readonly database: SqlQueryable) {}

  async listActive(scope: AuthorizationScope): Promise<readonly RunbookCatalogEntry[]> {
    const result = await this.database.query<RunbookRow>(
      `SELECT ${catalogueColumns}
       ${catalogueRelations}
       WHERE eligibility.state = 'active'
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships
           WHERE user_id = $1
             AND role = ANY($2::text[])
         )
       ORDER BY definition.runbook_key, version.version`,
      [scope.principalId, [...scope.allowedRoles]],
    );

    return result.rows.map(entryFromRow);
  }

  /**
   * The console's catalogue (ADR-008): every published version,
   * available or withdrawn, so that a job's version can always be found. By
   * title, then the newest version first.
   */
  async listCatalogue(scope: AuthorizationScope): Promise<readonly RunbookCatalogEntry[]> {
    const result = await this.database.query<RunbookRow>(
      `SELECT ${catalogueColumns}
       ${catalogueRelations}
       WHERE EXISTS (
         SELECT 1
         FROM remoteops.organization_memberships
         WHERE user_id = $1
           AND role = ANY($2::text[])
       )
       ORDER BY version.title, definition.runbook_key, version.version DESC`,
      [scope.principalId, [...scope.allowedRoles]],
    );

    return result.rows.map(entryFromRow);
  }

  async findExact(
    scope: AuthorizationScope,
    runbookId: string,
    version: number,
  ): Promise<RunbookCatalogEntry | undefined> {
    const result = await this.database.query<RunbookRow>(
      `SELECT ${catalogueColumns}
       ${catalogueRelations}
       WHERE version.runbook_id = $2
         AND version.version = $3
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships
           WHERE user_id = $1
             AND role = ANY($4::text[])
         )
       LIMIT 1`,
      [scope.principalId, runbookId, version, [...scope.allowedRoles]],
    );
    const row = result.rows[0];

    return row === undefined ? undefined : entryFromRow(row);
  }
}
