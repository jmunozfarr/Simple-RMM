import type { QueryResultRow } from "pg";

import { parseCanonicalUuid } from "../device-registration/validation.js";
import type { TransactionRunner } from "../device-registration/transaction-runner.js";
import type { SqlQueryable } from "../database/sql-queryable.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";
import { canTransition, type IncidentState } from "./lifecycle.js";

export interface IncidentSummary {
  readonly assetId: string;
  readonly createdAt: Date;
  readonly createdByUserId: string;
  readonly deviceAssetBindingId: string | undefined;
  readonly deviceId: string | undefined;
  readonly id: string;
  readonly organizationId: string;
  readonly state: IncidentState;
  readonly summary: string;
  readonly updatedAt: Date;
}

export interface CreateIncidentInput {
  readonly assetId: string;
  readonly deviceId?: string;
  readonly organizationId: string;
  readonly summary: string;
}

/**
 * What `createOnce` did (ADR-008). Only `created` wrote anything.
 */
export type IncidentCreation =
  /** The incident was recorded, with the request identifier as its id. */
  | { readonly incident: IncidentSummary; readonly outcome: "created" }
  /** The caller's same request had recorded it already. */
  | { readonly incident: IncidentSummary; readonly outcome: "repeated" }
  /** Another incident has the request identifier. */
  | { readonly outcome: "taken" }
  /** The caller may not record an incident on this target. */
  | { readonly outcome: "not-found" };

export interface TransitionIncidentInput {
  readonly expectedState: IncidentState;
  readonly incidentId: string;
  readonly state: IncidentState;
}

export interface IncidentService {
  create(
    scope: AuthorizationScope,
    input: CreateIncidentInput,
  ): Promise<IncidentSummary | undefined>;
  /**
   * Records the incident with `requestId`, which a console form carries, as
   * its id, at most once (ADR-008). Posting the same request again finds the
   * incident that it recorded and writes nothing.
   */
  createOnce(
    scope: AuthorizationScope,
    input: CreateIncidentInput,
    requestId: string,
  ): Promise<IncidentCreation>;
  transition(
    scope: AuthorizationScope,
    input: TransitionIncidentInput,
  ): Promise<IncidentSummary | undefined>;
}

export interface IncidentServiceDependencies {
  readonly transactionRunner: TransactionRunner;
  readonly uuidFactory: () => string;
}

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

// An attempt of `createOnce`: the inserted incident's columns, all null when
// nothing was inserted, and whether the caller may record on the target.
interface IncidentAttemptRow extends IncidentRow {
  readonly target_found: unknown;
}

interface IncidentStateRow extends QueryResultRow {
  readonly state: unknown;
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

function stateFromRow(row: IncidentStateRow | undefined): IncidentState | undefined {
  return row === undefined || !isIncidentState(row.state) ? undefined : row.state;
}

// The asset that the caller may record an incident on: in an organization of
// one of their memberships with a role that may, and, when a device is given,
// through the device's active binding to the asset (ADR-006). $1 is the
// caller, $2 the organization, $3 the asset, $4 the device or null and $7 the
// roles.
const authorizedTarget = `authorized_target AS (
       SELECT asset.organization_id AS organization_id,
              asset.id AS asset_id,
              binding.device_id AS device_id,
              binding.id AS device_asset_binding_id
       FROM remoteops.assets AS asset
       LEFT JOIN remoteops.device_asset_bindings AS binding
         ON binding.organization_id = asset.organization_id
        AND binding.asset_id = asset.id
        AND binding.device_id = $4
        AND binding.ended_at IS NULL
       WHERE asset.organization_id = $2
         AND asset.id = $3
         AND ($4::uuid IS NULL OR binding.id IS NOT NULL)
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = asset.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($7::text[])
         )
     )`;

// An open incident on the authorized target, with $5 as its id and $6 as its
// summary.
const insertIncident = `INSERT INTO remoteops.incidents (
       id,
       organization_id,
       asset_id,
       device_id,
       device_asset_binding_id,
       summary,
       state,
       created_by_user_id
     )
     SELECT $5,
            target.organization_id,
            target.asset_id,
            target.device_id,
            target.device_asset_binding_id,
            $6,
            'open',
            $1
     FROM authorized_target AS target`;

const incidentColumns = `id,
               organization_id,
               asset_id,
               device_id,
               device_asset_binding_id,
               summary,
               state,
               created_by_user_id,
               created_at,
               updated_at`;

function creationValues(
  scope: AuthorizationScope,
  input: CreateIncidentInput,
  incidentId: string,
): unknown[] {
  return [
    scope.principalId,
    input.organizationId,
    input.assetId,
    input.deviceId ?? null,
    incidentId,
    input.summary,
    [...scope.allowedRoles],
  ];
}

async function createIncident(
  client: SqlQueryable,
  scope: AuthorizationScope,
  input: CreateIncidentInput,
  incidentId: string,
): Promise<IncidentSummary | undefined> {
  const result = await client.query<IncidentRow>(
    `WITH ${authorizedTarget}
     ${insertIncident}
     RETURNING ${incidentColumns}`,
    creationValues(scope, input, incidentId),
  );

  if (result.rows.length > 1) {
    throw new Error("incident creation returned multiple rows");
  }

  const row = result.rows[0];
  return row === undefined ? undefined : incidentFromRow(row);
}

/** One incident by id, when the caller is a member of its organization with one of the roles. */
async function findIncidentOfMember(
  client: SqlQueryable,
  scope: AuthorizationScope,
  incidentId: string,
): Promise<IncidentSummary | undefined> {
  const result = await client.query<IncidentRow>(
    `SELECT ${incidentColumns}
     FROM remoteops.incidents AS incident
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

  if (result.rows.length > 1) {
    throw new Error("incident read returned multiple direct rows");
  }

  const row = result.rows[0];
  return row === undefined ? undefined : incidentFromRow(row);
}

/** Whether the incident is the one that this request of the caller records. */
function recordsRequest(
  incident: IncidentSummary,
  scope: AuthorizationScope,
  input: CreateIncidentInput,
): boolean {
  return (
    incident.createdByUserId === scope.principalId &&
    incident.organizationId === input.organizationId &&
    incident.assetId === input.assetId &&
    incident.deviceId === input.deviceId &&
    incident.summary === input.summary
  );
}

async function createIncidentOnce(
  client: SqlQueryable,
  scope: AuthorizationScope,
  input: CreateIncidentInput,
  requestId: string,
): Promise<IncidentCreation> {
  // The insert does nothing when an incident has the identifier already. It
  // names no constraint, because the identifier is unique both alone and with
  // the organization: a concurrent post of the same form can meet either. The
  // attempt always returns one row, which says whether there was a target.
  const attempt = await client.query<IncidentAttemptRow>(
    `WITH ${authorizedTarget},
     inserted AS (
       ${insertIncident}
       ON CONFLICT DO NOTHING
       RETURNING ${incidentColumns}
     )
     SELECT EXISTS (SELECT 1 FROM authorized_target) AS target_found,
            inserted.*
     FROM (SELECT 1) AS attempt
     LEFT JOIN inserted ON true`,
    creationValues(scope, input, requestId),
  );

  const row = attempt.rows[0];
  if (attempt.rows.length !== 1 || row === undefined || typeof row.target_found !== "boolean") {
    throw new Error("incident creation returned an invalid attempt");
  }
  if (row.id !== null) {
    return { incident: incidentFromRow(row), outcome: "created" };
  }

  // Nothing was written. This second statement also sees an incident that a
  // concurrent post of the same form committed while the insert waited for it.
  const existing = await findIncidentOfMember(client, scope, requestId);
  if (existing !== undefined && recordsRequest(existing, scope, input)) {
    return { incident: existing, outcome: "repeated" };
  }
  return row.target_found ? { outcome: "taken" } : { outcome: "not-found" };
}

async function transitionIncident(
  client: SqlQueryable,
  scope: AuthorizationScope,
  input: TransitionIncidentInput,
  auditId: string,
  correlationId: string,
): Promise<IncidentSummary | undefined> {
  const currentStateResult = await client.query<IncidentStateRow>(
    `SELECT incident.state AS state
     FROM remoteops.incidents AS incident
     WHERE incident.id = $2
       AND EXISTS (
         SELECT 1
         FROM remoteops.organization_memberships AS membership
         WHERE membership.organization_id = incident.organization_id
           AND membership.user_id = $1
           AND membership.role = ANY($3::text[])
       )
     FOR UPDATE`,
    [scope.principalId, input.incidentId, [...scope.allowedRoles]],
  );

  if (currentStateResult.rows.length > 1) {
    throw new Error("incident transition selected multiple direct rows");
  }

  const currentState = stateFromRow(currentStateResult.rows[0]);
  if (currentState === undefined) {
    return undefined;
  }
  if (currentState !== input.expectedState || !canTransition(currentState, input.state)) {
    throw new IncidentTransitionConflictError();
  }

  const updateResult = await client.query<IncidentRow>(
    `UPDATE remoteops.incidents AS incident
     SET state = $1,
         updated_at = clock_timestamp()
     WHERE incident.id = $2
       AND EXISTS (
         SELECT 1
         FROM remoteops.organization_memberships AS membership
         WHERE membership.organization_id = incident.organization_id
           AND membership.user_id = $3
           AND membership.role = ANY($4::text[])
       )
     RETURNING id,
               organization_id,
               asset_id,
               device_id,
               device_asset_binding_id,
               summary,
               state,
               created_by_user_id,
               created_at,
               updated_at`,
    [input.state, input.incidentId, scope.principalId, [...scope.allowedRoles]],
  );
  if (updateResult.rows.length > 1) {
    throw new Error("incident transition updated multiple direct rows");
  }

  const row = updateResult.rows[0];
  if (row === undefined) {
    return undefined;
  }
  const incident = incidentFromRow(row);

  const auditResult = await client.query<{ readonly id: unknown }>(
    `INSERT INTO remoteops.incident_lifecycle_audit_events (
       id,
       organization_id,
       incident_id,
       actor_user_id,
       event_type,
       from_state,
       to_state,
       outcome,
       authorization_context,
       correlation_id
     )
     VALUES ($1, $2, $3, $4, 'incident-state-transition', $5, $6, 'succeeded',
             'current-organization-membership', $7)
     RETURNING id`,
    [
      auditId,
      incident.organizationId,
      incident.id,
      scope.principalId,
      currentState,
      input.state,
      correlationId,
    ],
  );
  if (auditResult.rows.length !== 1 || auditResult.rows[0]?.id !== auditId) {
    throw new Error("incident lifecycle audit insertion failed");
  }

  return incident;
}

export class IncidentTransitionConflictError extends Error {
  constructor() {
    super("incident state transition conflicts with the current lifecycle state");
    this.name = "IncidentTransitionConflictError";
  }
}

export function createIncidentService(dependencies: IncidentServiceDependencies): IncidentService {
  return {
    create(
      scope: AuthorizationScope,
      input: CreateIncidentInput,
    ): Promise<IncidentSummary | undefined> {
      return dependencies.transactionRunner.run((client) =>
        createIncident(client, scope, input, dependencies.uuidFactory()),
      );
    },
    createOnce(
      scope: AuthorizationScope,
      input: CreateIncidentInput,
      requestId: string,
    ): Promise<IncidentCreation> {
      return dependencies.transactionRunner.run((client) =>
        createIncidentOnce(client, scope, input, requestId),
      );
    },
    transition(
      scope: AuthorizationScope,
      input: TransitionIncidentInput,
    ): Promise<IncidentSummary | undefined> {
      const correlationId = dependencies.uuidFactory();
      const auditId = dependencies.uuidFactory();
      return dependencies.transactionRunner.run((client) =>
        transitionIncident(client, scope, input, auditId, correlationId),
      );
    },
  };
}
