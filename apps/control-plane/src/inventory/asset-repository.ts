import { randomUUID } from "node:crypto";

import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";

export interface Asset {
  readonly createdAt: Date;
  readonly displayName: string;
  readonly id: string;
  readonly organizationId: string;
  readonly siteId: string | null;
}

export interface CreateAssetInput {
  readonly displayName: string;
  readonly organizationId: string;
  readonly siteId: string | null;
}

interface AssetRow extends QueryResultRow {
  readonly created_at: Date;
  readonly display_name: string;
  readonly id: string;
  readonly organization_id: string;
  readonly site_id: string | null;
}

function assetFromRow(row: AssetRow): Asset {
  return {
    createdAt: row.created_at,
    displayName: row.display_name,
    id: row.id,
    organizationId: row.organization_id,
    siteId: row.site_id,
  };
}

export class AssetRepository {
  constructor(private readonly database: SqlQueryable) {}

  async updateSiteId(
    scope: AuthorizationScope,
    id: string,
    siteId: string | null,
  ): Promise<Asset | undefined> {
    const result = await this.database.query<AssetRow>(
      `UPDATE remoteops.assets AS asset
       SET site_id = $3
       WHERE asset.id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = asset.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($4::text[])
         )
         AND (
           $3::uuid IS NULL
           OR EXISTS (
             SELECT 1
             FROM remoteops.sites AS site
             WHERE site.id = $3
               AND site.organization_id = asset.organization_id
           )
         )
       RETURNING asset.id, asset.organization_id, asset.site_id, asset.display_name, asset.created_at`,
      [scope.principalId, id, siteId, [...scope.allowedRoles]],
    );
    const row = result.rows[0];

    return row === undefined ? undefined : assetFromRow(row);
  }

  async updateDisplayName(
    scope: AuthorizationScope,
    id: string,
    displayName: string,
  ): Promise<Asset | undefined> {
    const result = await this.database.query<AssetRow>(
      `UPDATE remoteops.assets AS asset
       SET display_name = $3
       WHERE asset.id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = asset.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($4::text[])
         )
       RETURNING asset.id, asset.organization_id, asset.site_id, asset.display_name, asset.created_at`,
      [scope.principalId, id, displayName, [...scope.allowedRoles]],
    );
    const row = result.rows[0];

    return row === undefined ? undefined : assetFromRow(row);
  }

  async findById(scope: AuthorizationScope, id: string): Promise<Asset | undefined> {
    const result = await this.database.query<AssetRow>(
      `SELECT asset.id, asset.organization_id, asset.site_id, asset.display_name, asset.created_at
       FROM remoteops.assets AS asset
       WHERE asset.id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = asset.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($3::text[])
         )`,
      [scope.principalId, id, [...scope.allowedRoles]],
    );
    const row = result.rows[0];

    return row === undefined ? undefined : assetFromRow(row);
  }

  async list(scope: AuthorizationScope): Promise<Asset[]> {
    const result = await this.database.query<AssetRow>(
      `SELECT asset.id, asset.organization_id, asset.site_id, asset.display_name, asset.created_at
       FROM remoteops.assets AS asset
       WHERE EXISTS (
         SELECT 1
         FROM remoteops.organization_memberships AS membership
         WHERE membership.organization_id = asset.organization_id
           AND membership.user_id = $1
           AND membership.role = ANY($2::text[])
       )
       ORDER BY asset.organization_id, asset.id`,
      [scope.principalId, [...scope.allowedRoles]],
    );

    return result.rows.map(assetFromRow);
  }

  async create(scope: AuthorizationScope, input: CreateAssetInput): Promise<Asset | undefined> {
    const id = randomUUID();
    const result = await this.database.query<AssetRow>(
      `INSERT INTO remoteops.assets (id, organization_id, site_id, display_name)
       SELECT $1, organization.id, $3, $4
       FROM remoteops.organizations AS organization
       WHERE organization.id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = organization.id
             AND membership.user_id = $5
             AND membership.role = ANY($6::text[])
         )
         AND (
           $3::uuid IS NULL
           OR EXISTS (
             SELECT 1
             FROM remoteops.sites AS site
             WHERE site.id = $3
               AND site.organization_id = organization.id
           )
         )
       RETURNING id, organization_id, site_id, display_name, created_at`,
      [
        id,
        input.organizationId,
        input.siteId,
        input.displayName,
        scope.principalId,
        [...scope.allowedRoles],
      ],
    );
    const row = result.rows[0];

    return row === undefined ? undefined : assetFromRow(row);
  }
}
