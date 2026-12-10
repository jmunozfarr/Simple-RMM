import { randomUUID } from "node:crypto";

import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";

export interface Site {
  readonly createdAt: Date;
  readonly displayName: string;
  readonly id: string;
  readonly organizationId: string;
}

export interface CreateSiteInput {
  readonly displayName: string;
  readonly organizationId: string;
}

interface SiteRow extends QueryResultRow {
  readonly created_at: Date;
  readonly display_name: string;
  readonly id: string;
  readonly organization_id: string;
}

function siteFromRow(row: SiteRow): Site {
  return {
    createdAt: row.created_at,
    displayName: row.display_name,
    id: row.id,
    organizationId: row.organization_id,
  };
}

export class SiteRepository {
  constructor(private readonly database: SqlQueryable) {}

  async updateDisplayName(
    scope: AuthorizationScope,
    id: string,
    displayName: string,
  ): Promise<Site | undefined> {
    const result = await this.database.query<SiteRow>(
      `UPDATE remoteops.sites AS site
       SET display_name = $3
       WHERE site.id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = site.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($4::text[])
         )
       RETURNING site.id, site.organization_id, site.display_name, site.created_at`,
      [scope.principalId, id, displayName, [...scope.allowedRoles]],
    );
    const row = result.rows[0];

    return row === undefined ? undefined : siteFromRow(row);
  }

  async findById(scope: AuthorizationScope, id: string): Promise<Site | undefined> {
    const result = await this.database.query<SiteRow>(
      `SELECT site.id, site.organization_id, site.display_name, site.created_at
       FROM remoteops.sites AS site
       WHERE site.id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = site.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($3::text[])
         )`,
      [scope.principalId, id, [...scope.allowedRoles]],
    );
    const row = result.rows[0];

    return row === undefined ? undefined : siteFromRow(row);
  }

  async list(scope: AuthorizationScope): Promise<Site[]> {
    const result = await this.database.query<SiteRow>(
      `SELECT site.id, site.organization_id, site.display_name, site.created_at
       FROM remoteops.sites AS site
       WHERE EXISTS (
         SELECT 1
         FROM remoteops.organization_memberships AS membership
         WHERE membership.organization_id = site.organization_id
           AND membership.user_id = $1
           AND membership.role = ANY($2::text[])
       )
       ORDER BY site.organization_id, site.id`,
      [scope.principalId, [...scope.allowedRoles]],
    );

    return result.rows.map(siteFromRow);
  }

  async create(scope: AuthorizationScope, input: CreateSiteInput): Promise<Site | undefined> {
    const id = randomUUID();
    const result = await this.database.query<SiteRow>(
      `INSERT INTO remoteops.sites (id, organization_id, display_name)
       SELECT $1, organization.id, $3
       FROM remoteops.organizations AS organization
       WHERE organization.id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = organization.id
             AND membership.user_id = $4
             AND membership.role = ANY($5::text[])
         )
       RETURNING id, organization_id, display_name, created_at`,
      [id, input.organizationId, input.displayName, scope.principalId, [...scope.allowedRoles]],
    );
    const row = result.rows[0];

    return row === undefined ? undefined : siteFromRow(row);
  }
}
