import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import {
  listReadableOrganizations,
  type ReadableOrganization,
} from "../organization-membership/readable-organizations.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";
import {
  projectDevicePresence,
  type ControlPlaneConditionReader,
  type DevicePresenceStatus,
  type DevicePresenceStatusReason,
} from "./policy.js";

const canonicalUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const presenceColumns = `device.organization_id AS organization_id,
                               device.id AS device_id,
                               binding.asset_id AS asset_id,
                               latest_receipt.received_at AS last_heartbeat_received_at`;

// An active device with its active binding, and its latest heartbeat receipt.
const presenceFrom = `FROM remoteops.devices AS device
                        JOIN remoteops.device_asset_bindings AS binding
                          ON binding.organization_id = device.organization_id
                         AND binding.device_id = device.id
                         AND binding.ended_at IS NULL
                        LEFT JOIN LATERAL (
                          SELECT receipt.received_at
                          FROM remoteops.device_heartbeat_receipts AS receipt
                          WHERE receipt.organization_id = device.organization_id
                            AND receipt.device_id = device.id
                          ORDER BY receipt.received_at DESC
                          LIMIT 1
                        ) AS latest_receipt ON true`;

const presenceSelect = `SELECT ${presenceColumns}
                        ${presenceFrom}`;

// The console's device read (ADR-008): the presence read with the
// names behind its identifiers and the device's health snapshot. $1 is the
// reader, $2 the roles that may read presence and $3 those that may read
// health. The asset and its site are matched within the binding's
// organization. The snapshot is joined under the conditions of the JSON health
// read (ADR-004), and only where the reader's membership allows health.
const namedDeviceSelect = `SELECT ${presenceColumns},
                                  binding.id AS binding_id,
                                  organization.display_name AS organization_name,
                                  asset.display_name AS asset_name,
                                  site.display_name AS site_name,
                                  health.service_state AS health_state,
                                  health.received_at AS health_received_at
                           ${presenceFrom}
                           JOIN remoteops.organizations AS organization
                             ON organization.id = device.organization_id
                           JOIN remoteops.assets AS asset
                             ON asset.organization_id = binding.organization_id
                            AND asset.id = binding.asset_id
                           LEFT JOIN remoteops.sites AS site
                             ON site.organization_id = asset.organization_id
                            AND site.id = asset.site_id
                           LEFT JOIN remoteops.device_health_snapshots AS health
                             ON health.organization_id = binding.organization_id
                            AND health.device_id = binding.device_id
                            AND health.asset_id = binding.asset_id
                            AND health.device_asset_binding_id = binding.id
                            AND asset.is_active = true
                            AND EXISTS (
                              SELECT 1
                              FROM remoteops.organization_memberships AS health_membership
                              WHERE health_membership.organization_id = health.organization_id
                                AND health_membership.user_id = $1
                                AND health_membership.role = ANY($3::text[])
                            )
                           WHERE device.state = 'active'
                             AND EXISTS (
                               SELECT 1
                               FROM remoteops.organization_memberships AS membership
                               WHERE membership.organization_id = device.organization_id
                                 AND membership.user_id = $1
                                 AND membership.role = ANY($2::text[])
                             )`;

interface DevicePresenceRow extends QueryResultRow {
  readonly asset_id: unknown;
  readonly device_id: unknown;
  readonly last_heartbeat_received_at: unknown;
  readonly organization_id: unknown;
}

export interface DevicePresence {
  readonly assetId: string;
  readonly deviceId: string;
  readonly evaluatedAt: Date;
  readonly lastHeartbeatReceivedAt: Date | null;
  readonly organizationId: string;
  readonly status: DevicePresenceStatus;
  readonly statusReason: DevicePresenceStatusReason | null;
}

/** The display names that the console shows for a device: it is known by its asset. */
export interface DeviceNames {
  readonly asset: string;
  readonly organization: string;
  /** Null when the asset has no site. */
  readonly site: string | null;
}

/** The device's last health snapshot (ADR-004). */
export interface DeviceHealthReport {
  readonly receivedAt: Date;
  readonly serviceState: "degraded" | "healthy" | "unhealthy";
}

/** A device as the console shows it (ADR-008). */
export interface NamedDevice {
  readonly bindingId: string;
  /** Null when the device has sent no snapshot that the reader may read. */
  readonly health: DeviceHealthReport | null;
  readonly names: DeviceNames;
  readonly presence: DevicePresence;
}

interface NamedDeviceRow extends DevicePresenceRow {
  readonly asset_name: unknown;
  readonly binding_id: unknown;
  readonly health_received_at: unknown;
  readonly health_state: unknown;
  readonly organization_name: unknown;
  readonly site_name: unknown;
}

// The device list's order (console design): not online first.
const presenceOrder: Readonly<Record<DevicePresenceStatus, number>> = {
  offline: 0,
  online: 2,
  unknown: 1,
};

export type DevicePresenceClock = () => Date;

function isCanonicalUuid(value: unknown): value is string {
  return typeof value === "string" && canonicalUuidPattern.test(value);
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function devicePresenceFromRow(
  row: DevicePresenceRow,
  evaluatedAt: Date,
  degradation: DevicePresenceStatusReason | undefined,
): DevicePresence {
  const lastHeartbeatReceivedAt = row.last_heartbeat_received_at;
  if (
    !isCanonicalUuid(row.organization_id) ||
    !isCanonicalUuid(row.device_id) ||
    !isCanonicalUuid(row.asset_id) ||
    (lastHeartbeatReceivedAt !== null && !isValidDate(lastHeartbeatReceivedAt))
  ) {
    throw new Error("device presence query returned an invalid row");
  }

  return {
    assetId: row.asset_id,
    deviceId: row.device_id,
    evaluatedAt: new Date(evaluatedAt.getTime()),
    lastHeartbeatReceivedAt,
    organizationId: row.organization_id,
    ...projectDevicePresence(lastHeartbeatReceivedAt, evaluatedAt, degradation),
  };
}

function healthFromRow(row: NamedDeviceRow): DeviceHealthReport | null {
  if (row.health_state === null && row.health_received_at === null) {
    return null;
  }
  if (
    !(
      row.health_state === "healthy" ||
      row.health_state === "degraded" ||
      row.health_state === "unhealthy"
    ) ||
    !isValidDate(row.health_received_at)
  ) {
    throw new Error("device query returned an invalid health snapshot");
  }
  return {
    receivedAt: new Date(row.health_received_at.getTime()),
    serviceState: row.health_state,
  };
}

function namedDeviceFromRow(
  row: NamedDeviceRow,
  evaluatedAt: Date,
  degradation: DevicePresenceStatusReason | undefined,
): NamedDevice {
  if (
    !isCanonicalUuid(row.binding_id) ||
    typeof row.asset_name !== "string" ||
    typeof row.organization_name !== "string" ||
    !(typeof row.site_name === "string" || row.site_name === null)
  ) {
    throw new Error("device query returned invalid names");
  }
  return {
    bindingId: row.binding_id,
    health: healthFromRow(row),
    names: { asset: row.asset_name, organization: row.organization_name, site: row.site_name },
    presence: devicePresenceFromRow(row, evaluatedAt, degradation),
  };
}

// Both scopes come from one request, for one reader.
function readerOf(presenceScope: AuthorizationScope, healthScope: AuthorizationScope): string {
  if (presenceScope.principalId !== healthScope.principalId) {
    throw new Error("device presence and health scopes belong to different readers");
  }
  return presenceScope.principalId;
}

export class DevicePresenceRepository {
  constructor(
    private readonly database: SqlQueryable,
    private readonly clock: DevicePresenceClock = () => new Date(),
    private readonly condition?: ControlPlaneConditionReader,
  ) {}

  async list(scope: AuthorizationScope): Promise<DevicePresence[]> {
    const evaluatedAt = this.evaluatedAt();
    const result = await this.database.query<DevicePresenceRow>(
      `${presenceSelect}
       WHERE device.state = 'active'
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = device.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($2::text[])
         )
       ORDER BY device.organization_id, device.id`,
      [scope.principalId, [...scope.allowedRoles]],
    );

    const degradation = this.condition?.degradation(evaluatedAt);
    return result.rows.map((row) => devicePresenceFromRow(row, evaluatedAt, degradation));
  }

  async findByDeviceId(
    scope: AuthorizationScope,
    deviceId: string,
  ): Promise<DevicePresence | undefined> {
    const evaluatedAt = this.evaluatedAt();
    const result = await this.database.query<DevicePresenceRow>(
      `${presenceSelect}
       WHERE device.state = 'active'
         AND device.id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = device.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($3::text[])
         )`,
      [scope.principalId, deviceId, [...scope.allowedRoles]],
    );

    if (result.rows.length > 1) {
      throw new Error("device presence query returned multiple direct rows");
    }

    const row = result.rows[0];
    return row === undefined
      ? undefined
      : devicePresenceFromRow(row, evaluatedAt, this.condition?.degradation(evaluatedAt));
  }

  /**
   * The console's device list: the devices of `list`, with names and health,
   * not online first and then by name. Health comes only where `healthScope`
   * allows it.
   */
  async listWithNames(
    presenceScope: AuthorizationScope,
    healthScope: AuthorizationScope,
  ): Promise<NamedDevice[]> {
    const evaluatedAt = this.evaluatedAt();
    const result = await this.database.query<NamedDeviceRow>(
      `${namedDeviceSelect}
       ORDER BY asset.display_name, device.id`,
      [
        readerOf(presenceScope, healthScope),
        [...presenceScope.allowedRoles],
        [...healthScope.allowedRoles],
      ],
    );

    const degradation = this.condition?.degradation(evaluatedAt);
    // A stable sort keeps the name order within each presence.
    return result.rows
      .map((row) => namedDeviceFromRow(row, evaluatedAt, degradation))
      .sort((a, b) => presenceOrder[a.presence.status] - presenceOrder[b.presence.status]);
  }

  /** The console's device page: one device of `findByDeviceId`, with names and health. */
  async findWithNames(
    presenceScope: AuthorizationScope,
    healthScope: AuthorizationScope,
    deviceId: string,
  ): Promise<NamedDevice | undefined> {
    const evaluatedAt = this.evaluatedAt();
    const result = await this.database.query<NamedDeviceRow>(
      `${namedDeviceSelect}
         AND device.id = $4`,
      [
        readerOf(presenceScope, healthScope),
        [...presenceScope.allowedRoles],
        [...healthScope.allowedRoles],
        deviceId,
      ],
    );

    if (result.rows.length > 1) {
      throw new Error("device query returned multiple direct rows");
    }

    const row = result.rows[0];
    return row === undefined
      ? undefined
      : namedDeviceFromRow(row, evaluatedAt, this.condition?.degradation(evaluatedAt));
  }

  /** The organizations in which this reader may read devices, by name: the console's filter. */
  async listViewerOrganizations(scope: AuthorizationScope): Promise<ReadableOrganization[]> {
    return listReadableOrganizations(this.database, scope);
  }

  private evaluatedAt(): Date {
    const evaluatedAt = this.clock();
    if (!isValidDate(evaluatedAt)) {
      throw new Error("device presence clock returned an invalid time");
    }

    return new Date(evaluatedAt.getTime());
  }
}
