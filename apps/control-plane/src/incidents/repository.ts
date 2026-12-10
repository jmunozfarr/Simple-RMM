import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import { parseCanonicalUuid } from "../device-registration/validation.js";
import {
  listReadableOrganizations,
  type ReadableOrganization,
} from "../organization-membership/readable-organizations.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";
import type { IncidentState } from "./lifecycle.js";
import type { IncidentSummary } from "./service.js";

const incidentColumns = `incident.id AS id,
                                incident.organization_id AS organization_id,
                                incident.asset_id AS asset_id,
                                incident.device_id AS device_id,
                                incident.device_asset_binding_id AS device_asset_binding_id,
                                incident.summary AS summary,
                                incident.state AS state,
                                incident.created_by_user_id AS created_by_user_id,
                                incident.created_at AS created_at,
                                incident.updated_at AS updated_at`;

const incidentSelect = `SELECT ${incidentColumns}
                         FROM remoteops.incidents AS incident`;

// The console's names (ADR-008), read through the incident: its
// foreign keys guarantee the organization, the asset within it and the user
// who recorded it. `device_page` tells whether the incident's device has a
// console page: it is active and bound, the device list's condition.
const namedIncidentColumns = `${incidentColumns},
                                organization.display_name AS organization_name,
                                asset.display_name AS asset_name,
                                site.display_name AS site_name,
                                creator.display_name AS created_by_name,
                                EXISTS (
                                  SELECT 1
                                  FROM remoteops.devices AS context_device
                                  JOIN remoteops.device_asset_bindings AS context_binding
                                    ON context_binding.organization_id = context_device.organization_id
                                   AND context_binding.device_id = context_device.id
                                   AND context_binding.ended_at IS NULL
                                  WHERE context_device.organization_id = incident.organization_id
                                    AND context_device.id = incident.device_id
                                    AND context_device.state = 'active'
                                ) AS device_page`;

const namedIncidentFrom = `FROM remoteops.incidents AS incident
                         JOIN remoteops.organizations AS organization
                           ON organization.id = incident.organization_id
                         JOIN remoteops.assets AS asset
                           ON asset.organization_id = incident.organization_id
                          AND asset.id = incident.asset_id
                         LEFT JOIN remoteops.sites AS site
                           ON site.organization_id = asset.organization_id
                          AND site.id = asset.site_id
                         JOIN remoteops.users AS creator
                           ON creator.id = incident.created_by_user_id`;

const namedIncidentSelect = `SELECT ${namedIncidentColumns}
                         ${namedIncidentFrom}`;

const membershipPredicate = `EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = incident.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($2::text[])
         )`;

interface IncidentRow extends QueryResultRow {
  readonly asset_id: unknown;
  readonly created_at: unknown;
  readonly created_by_user_id: unknown;
  readonly device_asset_binding_id: unknown;
  readonly device_id: unknown;
  readonly id: unknown;
  readonly organization_id: unknown;
  readonly state: unknown;
  readonly summary: unknown;
  readonly updated_at: unknown;
}

interface NamedIncidentRow extends IncidentRow {
  readonly asset_name: unknown;
  readonly created_by_name: unknown;
  readonly device_page: unknown;
  readonly organization_name: unknown;
  readonly site_name: unknown;
}

interface IncidentLifecycleAuditRow extends QueryResultRow {
  readonly actor_user_id: unknown;
  readonly authorization_context: unknown;
  readonly correlation_id: unknown;
  readonly event_type: unknown;
  readonly from_state: unknown;
  readonly id: unknown;
  readonly occurred_at: unknown;
  readonly outcome: unknown;
  readonly to_state: unknown;
  readonly actor_name: unknown;
}

export interface IncidentLifecycleAuditEvent {
  readonly actorUserId: string;
  readonly authorizationContext: "current-organization-membership";
  readonly correlationId: string;
  readonly eventType: "incident-state-transition";
  readonly fromState: IncidentState;
  readonly id: string;
  readonly occurredAt: Date;
  readonly outcome: "succeeded";
  readonly toState: IncidentState;
}

export interface IncidentDetail extends IncidentSummary {
  readonly history: readonly IncidentLifecycleAuditEvent[];
}

/** The display names that the console shows for an incident (ADR-008). */
export interface IncidentNames {
  readonly asset: string;
  readonly createdBy: string;
  /** Whether the incident names a device that has a console page. */
  readonly devicePage: boolean;
  readonly organization: string;
  /** Null when the asset has no site. */
  readonly site: string | null;
}

export interface NamedIncident {
  readonly incident: IncidentSummary;
  readonly names: IncidentNames;
}

/** A transition with its actor's display name. */
export interface NamedIncidentEvent {
  readonly actorName: string;
  readonly event: IncidentLifecycleAuditEvent;
}

/** Unresolved incidents as a console page shows them: at most a limit, and how many there are. */
export interface UnresolvedIncidents {
  readonly incidents: readonly NamedIncident[];
  readonly unresolved: number;
}

interface UnresolvedIncidentRow extends NamedIncidentRow {
  readonly unresolved_count: unknown;
}

/** An incident with its names and its latest transitions, oldest first. */
export interface NamedIncidentDetail extends NamedIncident {
  readonly history: readonly NamedIncidentEvent[];
}

export type IncidentOrganization = ReadableOrganization;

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

function isIncidentState(value: unknown): value is IncidentState {
  return value === "open" || value === "acknowledged" || value === "resolved";
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function incidentFromRow(row: IncidentRow): IncidentSummary {
  const deviceId = isCanonicalUuid(row.device_id) ? row.device_id : undefined;
  const deviceAssetBindingId = isCanonicalUuid(row.device_asset_binding_id)
    ? row.device_asset_binding_id
    : undefined;
  const hasDeviceContext = deviceId !== undefined && deviceAssetBindingId !== undefined;
  const hasNoDeviceContext = row.device_id === null && row.device_asset_binding_id === null;

  if (
    !isCanonicalUuid(row.id) ||
    !isCanonicalUuid(row.organization_id) ||
    !isCanonicalUuid(row.asset_id) ||
    !isCanonicalUuid(row.created_by_user_id) ||
    !(hasDeviceContext || hasNoDeviceContext) ||
    typeof row.summary !== "string" ||
    !isIncidentState(row.state) ||
    !isValidDate(row.created_at) ||
    !isValidDate(row.updated_at)
  ) {
    throw new Error("incident query returned an invalid row");
  }

  return {
    assetId: row.asset_id,
    createdAt: new Date(row.created_at.getTime()),
    createdByUserId: row.created_by_user_id,
    deviceAssetBindingId,
    deviceId,
    id: row.id,
    organizationId: row.organization_id,
    state: row.state,
    summary: row.summary,
    updatedAt: new Date(row.updated_at.getTime()),
  };
}

function namesFromRow(row: NamedIncidentRow): IncidentNames {
  if (
    typeof row.asset_name !== "string" ||
    typeof row.created_by_name !== "string" ||
    typeof row.device_page !== "boolean" ||
    typeof row.organization_name !== "string" ||
    !(typeof row.site_name === "string" || row.site_name === null)
  ) {
    throw new Error("incident query returned invalid names");
  }
  return {
    asset: row.asset_name,
    createdBy: row.created_by_name,
    devicePage: row.device_page,
    organization: row.organization_name,
    site: row.site_name,
  };
}

function namedIncidentFromRow(row: NamedIncidentRow): NamedIncident {
  return { incident: incidentFromRow(row), names: namesFromRow(row) };
}

// Every row carries the same window count: how many matched before the limit.
function unresolvedIncidentsFromRows(rows: readonly UnresolvedIncidentRow[]): UnresolvedIncidents {
  const first = rows[0];
  const unresolved = first === undefined ? 0 : Number(first.unresolved_count);
  if (!Number.isSafeInteger(unresolved) || unresolved < rows.length) {
    throw new Error("incident query returned an invalid unresolved count");
  }
  return { incidents: rows.map(namedIncidentFromRow), unresolved };
}

function auditEventFromRow(row: IncidentLifecycleAuditRow): IncidentLifecycleAuditEvent {
  if (
    !isCanonicalUuid(row.id) ||
    !isCanonicalUuid(row.actor_user_id) ||
    !isCanonicalUuid(row.correlation_id) ||
    !isIncidentState(row.from_state) ||
    !isIncidentState(row.to_state) ||
    !isValidDate(row.occurred_at) ||
    row.event_type !== "incident-state-transition" ||
    row.outcome !== "succeeded" ||
    row.authorization_context !== "current-organization-membership"
  ) {
    throw new Error("incident lifecycle audit query returned an invalid row");
  }

  return {
    actorUserId: row.actor_user_id,
    authorizationContext: row.authorization_context,
    correlationId: row.correlation_id,
    eventType: row.event_type,
    fromState: row.from_state,
    id: row.id,
    occurredAt: new Date(row.occurred_at.getTime()),
    outcome: row.outcome,
    toState: row.to_state,
  };
}

export class IncidentRepository {
  constructor(private readonly database: SqlQueryable) {}

  async list(scope: AuthorizationScope): Promise<IncidentSummary[]> {
    const result = await this.database.query<IncidentRow>(
      `${incidentSelect}
       WHERE EXISTS (
         SELECT 1
         FROM remoteops.organization_memberships AS membership
         WHERE membership.organization_id = incident.organization_id
           AND membership.user_id = $1
           AND membership.role = ANY($2::text[])
       )
       ORDER BY incident.updated_at DESC, incident.id`,
      [scope.principalId, [...scope.allowedRoles]],
    );

    return result.rows.map(incidentFromRow);
  }

  async findById(
    scope: AuthorizationScope,
    incidentId: string,
  ): Promise<IncidentDetail | undefined> {
    const incidentResult = await this.database.query<IncidentRow>(
      `${incidentSelect}
       WHERE incident.id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = incident.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($3::text[])
         )`,
      [scope.principalId, incidentId, [...scope.allowedRoles]],
    );
    if (incidentResult.rows.length > 1) {
      throw new Error("incident query returned multiple direct rows");
    }

    const row = incidentResult.rows[0];
    if (row === undefined) {
      return undefined;
    }
    const incident = incidentFromRow(row);

    const history = await this.historyRows(scope, incidentId);

    return { ...incident, history: history.map(auditEventFromRow) };
  }

  /** The console's list: the same incidents as `list`, with their names (ADR-008). */
  async listWithNames(scope: AuthorizationScope): Promise<NamedIncident[]> {
    const result = await this.database.query<NamedIncidentRow>(
      `${namedIncidentSelect}
       WHERE ${membershipPredicate}
       ORDER BY incident.updated_at DESC, incident.id`,
      [scope.principalId, [...scope.allowedRoles]],
    );

    return result.rows.map(namedIncidentFromRow);
  }

  /**
   * The console's incident page: the incident with its names and its latest
   * 50 transitions, oldest first, each with its actor's name; undefined when
   * the caller may not see it.
   */
  async findWithNames(
    scope: AuthorizationScope,
    incidentId: string,
  ): Promise<NamedIncidentDetail | undefined> {
    const result = await this.database.query<NamedIncidentRow>(
      `${namedIncidentSelect}
       WHERE incident.id = $3
         AND ${membershipPredicate}`,
      [scope.principalId, [...scope.allowedRoles], incidentId],
    );
    if (result.rows.length > 1) {
      throw new Error("incident query returned multiple direct rows");
    }
    const row = result.rows[0];
    if (row === undefined) {
      return undefined;
    }

    const history = (await this.historyRows(scope, incidentId)).reverse().map((event) => {
      if (typeof event.actor_name !== "string") {
        throw new Error("incident lifecycle audit query returned an invalid actor name");
      }
      return { actorName: event.actor_name, event: auditEventFromRow(event) };
    });
    return { ...namedIncidentFromRow(row), history };
  }

  /**
   * The console's device page (ADR-008): the unresolved incidents
   * on the asset that the device is bound to, whether or not they name a
   * device, the most recently changed first, at most `limit`, and how many
   * there are in all.
   */
  async listUnresolvedForDevice(
    scope: AuthorizationScope,
    deviceId: string,
    limit: number,
  ): Promise<UnresolvedIncidents> {
    const result = await this.database.query<UnresolvedIncidentRow>(
      `SELECT ${namedIncidentColumns},
              COUNT(*) OVER () AS unresolved_count
       ${namedIncidentFrom}
       JOIN remoteops.device_asset_bindings AS device_binding
         ON device_binding.organization_id = incident.organization_id
        AND device_binding.asset_id = incident.asset_id
        AND device_binding.device_id = $3
        AND device_binding.ended_at IS NULL
       WHERE incident.state <> 'resolved'
         AND ${membershipPredicate}
       ORDER BY incident.updated_at DESC, incident.id
       LIMIT $4`,
      [scope.principalId, [...scope.allowedRoles], deviceId, limit],
    );

    return unresolvedIncidentsFromRows(result.rows);
  }

  /**
   * The console's overview (ADR-008): the caller's unresolved
   * incidents, open ones first and then the most recently changed, at most
   * `limit`, and how many there are in all.
   */
  async listUnresolved(scope: AuthorizationScope, limit: number): Promise<UnresolvedIncidents> {
    const result = await this.database.query<UnresolvedIncidentRow>(
      `SELECT ${namedIncidentColumns},
              COUNT(*) OVER () AS unresolved_count
       ${namedIncidentFrom}
       WHERE incident.state <> 'resolved'
         AND ${membershipPredicate}
       ORDER BY CASE incident.state WHEN 'open' THEN 0 ELSE 1 END,
                incident.updated_at DESC,
                incident.id
       LIMIT $3`,
      [scope.principalId, [...scope.allowedRoles], limit],
    );

    return unresolvedIncidentsFromRows(result.rows);
  }

  /** The organizations in which this caller may read incidents, by name: the console's filter. */
  async listViewerOrganizations(scope: AuthorizationScope): Promise<IncidentOrganization[]> {
    return listReadableOrganizations(this.database, scope);
  }

  // The incident's latest 50 transitions, newest first, with the same
  // membership predicate as the incident's read.
  private async historyRows(
    scope: AuthorizationScope,
    incidentId: string,
  ): Promise<IncidentLifecycleAuditRow[]> {
    const result = await this.database.query<IncidentLifecycleAuditRow>(
      `SELECT audit.id AS id,
              audit.occurred_at AS occurred_at,
              audit.actor_user_id AS actor_user_id,
              audit.event_type AS event_type,
              audit.from_state AS from_state,
              audit.to_state AS to_state,
              audit.outcome AS outcome,
              audit.authorization_context AS authorization_context,
              audit.correlation_id AS correlation_id,
              actor.display_name AS actor_name
       FROM remoteops.incident_lifecycle_audit_events AS audit
       JOIN remoteops.incidents AS incident
         ON incident.organization_id = audit.organization_id
        AND incident.id = audit.incident_id
       LEFT JOIN remoteops.users AS actor
         ON actor.id = audit.actor_user_id
       WHERE audit.incident_id = $3
         AND ${membershipPredicate}
       ORDER BY audit.occurred_at DESC, audit.id DESC
       LIMIT 50`,
      [scope.principalId, [...scope.allowedRoles], incidentId],
    );
    return result.rows;
  }
}
