import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";
import { parseCanonicalUuid } from "../device-registration/validation.js";

const deviceHealthSelect = `SELECT snapshot.organization_id AS organization_id,
                                   snapshot.device_id AS device_id,
                                   snapshot.asset_id AS asset_id,
                                   snapshot.schema_version AS schema_version,
                                   snapshot.service_state AS service_state,
                                   snapshot.received_at AS received_at
                            FROM remoteops.device_health_snapshots AS snapshot
                            JOIN remoteops.devices AS device
                              ON device.organization_id = snapshot.organization_id
                             AND device.id = snapshot.device_id
                             AND device.state = 'active'
                            JOIN remoteops.assets AS asset
                              ON asset.organization_id = snapshot.organization_id
                             AND asset.id = snapshot.asset_id
                             AND asset.is_active = true
                            JOIN remoteops.device_asset_bindings AS binding
                              ON binding.organization_id = snapshot.organization_id
                             AND binding.device_id = snapshot.device_id
                             AND binding.asset_id = snapshot.asset_id
                             AND binding.id = snapshot.device_asset_binding_id
                             AND binding.ended_at IS NULL`;

interface DeviceHealthRow extends QueryResultRow {
  readonly asset_id: unknown;
  readonly device_id: unknown;
  readonly organization_id: unknown;
  readonly received_at: unknown;
  readonly schema_version: unknown;
  readonly service_state: unknown;
}

export interface DeviceHealthSnapshot {
  readonly assetId: string;
  readonly deviceId: string;
  readonly organizationId: string;
  readonly receivedAt: Date;
  readonly schemaVersion: 1;
  readonly serviceState: "healthy" | "degraded" | "unhealthy";
}

function isCanonicalUuid(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }

  try {
    return parseCanonicalUuid(value) === value;
  } catch {
    return false;
  }
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function isServiceState(value: unknown): value is DeviceHealthSnapshot["serviceState"] {
  return value === "healthy" || value === "degraded" || value === "unhealthy";
}

function snapshotFromRow(row: DeviceHealthRow): DeviceHealthSnapshot {
  if (
    !isCanonicalUuid(row.organization_id) ||
    !isCanonicalUuid(row.device_id) ||
    !isCanonicalUuid(row.asset_id) ||
    row.schema_version !== 1 ||
    !isServiceState(row.service_state) ||
    !isValidDate(row.received_at)
  ) {
    throw new Error("device health query returned an invalid row");
  }

  return {
    assetId: row.asset_id,
    deviceId: row.device_id,
    organizationId: row.organization_id,
    receivedAt: new Date(row.received_at.getTime()),
    schemaVersion: row.schema_version,
    serviceState: row.service_state,
  };
}

export class DeviceHealthRepository {
  constructor(private readonly database: SqlQueryable) {}

  async list(scope: AuthorizationScope): Promise<DeviceHealthSnapshot[]> {
    const result = await this.database.query<DeviceHealthRow>(
      `${deviceHealthSelect}
       WHERE EXISTS (
         SELECT 1
         FROM remoteops.organization_memberships AS membership
         WHERE membership.organization_id = snapshot.organization_id
           AND membership.user_id = $1
           AND membership.role = ANY($2::text[])
       )
       ORDER BY snapshot.organization_id, snapshot.device_id`,
      [scope.principalId, [...scope.allowedRoles]],
    );

    return result.rows.map(snapshotFromRow);
  }

  async findByDeviceId(
    scope: AuthorizationScope,
    deviceId: string,
  ): Promise<DeviceHealthSnapshot | undefined> {
    const result = await this.database.query<DeviceHealthRow>(
      `${deviceHealthSelect}
       WHERE snapshot.device_id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = snapshot.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($3::text[])
         )`,
      [scope.principalId, deviceId, [...scope.allowedRoles]],
    );

    if (result.rows.length > 1) {
      throw new Error("device health query returned multiple direct rows");
    }

    const row = result.rows[0];
    return row === undefined ? undefined : snapshotFromRow(row);
  }
}
