import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";

/** An organization in which the caller holds a membership that the scope allows. */
export interface ReadableOrganization {
  readonly id: string;
  readonly name: string;
}

interface OrganizationRow extends QueryResultRow {
  readonly id: string;
  readonly name: string;
}

/**
 * The organizations in which this caller holds a role that the scope allows,
 * by name: the console's organization filter (ADR-008).
 */
export async function listReadableOrganizations(
  database: SqlQueryable,
  scope: AuthorizationScope,
): Promise<ReadableOrganization[]> {
  const result = await database.query<OrganizationRow>(
    `SELECT organization.id, organization.display_name AS name
     FROM remoteops.organization_memberships AS membership
     JOIN remoteops.organizations AS organization
       ON organization.id = membership.organization_id
     WHERE membership.user_id = $1
       AND membership.role = ANY($2::text[])
     ORDER BY organization.display_name, organization.id`,
    [scope.principalId, [...scope.allowedRoles]],
  );

  return result.rows.map((row) => ({ id: row.id, name: row.name }));
}
