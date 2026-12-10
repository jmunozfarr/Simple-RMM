import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import {
  listReadableOrganizations,
  type ReadableOrganization,
} from "../organization-membership/readable-organizations.js";
import type { AuthorizationScope, MembershipRole } from "../tenant-authorization/policy.js";

// Remote jobs (ADR-005). Every statement repeats the membership and role
// predicate (ADR-002), and every state change writes its lifecycle audit event
// in the same statement. PostgreSQL row locks serialize competing transitions on
// one job, so each change has a single authoritative outcome. A job carries its
// structured result, and its audit timeline is readable by the same members.
// Administrators resolve jobs a device left started or ambiguous.

export type RemoteJobState =
  | "ambiguous"
  | "claimed"
  | "declined"
  | "eligible"
  | "execution_started"
  | "failed"
  | "pending_approval"
  | "rejected"
  | "resolved"
  | "revoked"
  | "succeeded";

/** States after the authoritative execution start (ADR-005): revocation comes too late. */
const startedStates: ReadonlySet<RemoteJobState> = new Set([
  "ambiguous",
  "execution_started",
  "failed",
  "resolved",
  "succeeded",
]);

/**
 * What an administrator found on the asset when resolving a job (ADR-005):
 * the runbook's effect was applied, was not applied, or could not be verified.
 */
export const remoteJobResolutions = ["effect-applied", "effect-not-applied", "unverified"] as const;

export type RemoteJobResolution = (typeof remoteJobResolutions)[number];

/** The structured result of a `succeeded` or `failed` job (ADR-005). */
export interface RemoteJobResult {
  readonly contract: { readonly key: string; readonly revision: number };
  readonly data: Readonly<Record<string, unknown>>;
  readonly outcome: "failed" | "succeeded";
  readonly recordedAt: Date;
}

export type RemoteJobAuditActor =
  | { readonly role: MembershipRole; readonly type: "user"; readonly userId: string }
  | { readonly deviceId: string; readonly type: "device" };

export interface RemoteJobAuditEvent {
  readonly actor: RemoteJobAuditActor;
  readonly authorizationContext: string;
  readonly correlationId: string;
  readonly eventType: string;
  readonly fromState: RemoteJobState | null;
  readonly id: string;
  readonly occurredAt: Date;
  /** `refused` for a request that changed nothing, such as a late revocation. */
  readonly outcome: "refused" | "succeeded";
  readonly reason: string | null;
  readonly toState: RemoteJobState;
}

export interface RemoteJob {
  readonly approvalRequired: boolean;
  readonly assetId: string;
  readonly claimedAt: Date | null;
  readonly completedAt: Date | null;
  readonly correlationId: string;
  readonly createdAt: Date;
  readonly createdByUserId: string;
  readonly createdWithRole: MembershipRole;
  readonly deviceAssetBindingId: string;
  readonly deviceId: string;
  /** Computed from the database clock: an expired job cannot be reviewed or delivered. */
  readonly executionStartedAt: Date | null;
  readonly expired: boolean;
  readonly expiresAt: Date;
  readonly id: string;
  readonly organizationId: string;
  /** Null until the job succeeds or fails, and for jobs completed before results existed. */
  readonly result: RemoteJobResult | null;
  /** Set only on a `resolved` job, with its reason, resolver and time (ADR-005). */
  readonly resolution: RemoteJobResolution | null;
  readonly resolutionReason: string | null;
  readonly resolvedAt: Date | null;
  readonly resolvedByUserId: string | null;
  readonly reviewReason: string | null;
  readonly reviewedAt: Date | null;
  readonly reviewedByUserId: string | null;
  readonly revocationReason: string | null;
  readonly revokedAt: Date | null;
  readonly revokedByUserId: string | null;
  readonly runbookId: string;
  readonly runbookVersion: number;
  readonly state: RemoteJobState;
  readonly updatedAt: Date;
}

export interface CreateRemoteJobInput {
  readonly assetId: string;
  readonly deviceId: string;
  readonly expiresAt: string;
  readonly organizationId: string;
  readonly runbookId: string;
  readonly runbookVersion: number;
}

/** How many hours a job requested from the console may wait to start (ADR-008). */
export type RemoteJobLifetimeHours = 1 | 4 | 8 | 24;

/** A request from a console form, whose job expires that many hours after it arrives. */
export interface RequestRemoteJobInput extends Omit<CreateRemoteJobInput, "expiresAt"> {
  readonly lifetimeHours: RemoteJobLifetimeHours;
}

/**
 * What `createOnce` did (ADR-008). Only `created` wrote anything.
 */
export type RemoteJobCreation =
  /** The job was created, with the request identifier as its id. */
  | { readonly job: RemoteJob; readonly outcome: "created" }
  /** The caller's same request had created it already. */
  | { readonly job: RemoteJob; readonly outcome: "repeated" }
  /** Another job has the request identifier. */
  | { readonly outcome: "taken" }
  /** The runbook version is not in the catalogue, or it was withdrawn. */
  | { readonly outcome: "version-unavailable" }
  /** The caller may not request a job on this target. */
  | { readonly outcome: "not-found" };

export type RemoteJobReviewDecision = "approve" | "reject";

export type RemoteJobTransitionResult =
  | { readonly job: RemoteJob; readonly outcome: "changed" | "unchanged" }
  | { readonly outcome: "conflict" | "forbidden" | "late" | "not-expired" | "not-found" };

export type RemoteJobStore = Pick<
  RemoteJobRepository,
  | "create"
  | "createOnce"
  | "findById"
  | "findWithViewerRole"
  | "list"
  | "listAuditEvents"
  | "listAuditEventsWithActorNames"
  | "listAwaitingResolution"
  | "listAwaitingReview"
  | "listOwnAwaitingApproval"
  | "listRecentForDevice"
  | "listViewerOrganizations"
  | "listWithNames"
  | "resolve"
  | "review"
  | "revoke"
>;

/**
 * The display names that the console shows for a job (ADR-008),
 * read through the job itself, so only for jobs that the reader may see.
 */
export interface RemoteJobNames {
  readonly asset: string;
  readonly createdBy: string;
  /** Whether the job's device has a console page: it is active and bound. */
  readonly devicePage: boolean;
  readonly organization: string;
  readonly resolvedBy: string | null;
  readonly reviewedBy: string | null;
  readonly revokedBy: string | null;
  readonly runbookTitle: string;
  /** Null when the asset has no site. */
  readonly site: string | null;
}

/** A job with the display names of its records. */
export interface NamedRemoteJob {
  readonly job: RemoteJob;
  readonly names: RemoteJobNames;
}

/** A job with its names and the reading actor's role in the job's organization. */
export interface RemoteJobWithViewerRole extends NamedRemoteJob {
  readonly viewerRole: MembershipRole;
}

/** An overview's jobs (ADR-008): at most a limit, newest first, and how many there are. */
export interface RemoteJobSlice {
  readonly jobs: readonly RemoteJobWithViewerRole[];
  readonly total: number;
}

/** An audit event with its acting user's display name; null for a device. */
export interface NamedRemoteJobAuditEvent {
  readonly actorName: string | null;
  readonly event: RemoteJobAuditEvent;
}

interface RemoteJobRow extends QueryResultRow {
  readonly approval_required: boolean;
  readonly asset_id: string;
  readonly claimed_at: Date | null;
  readonly completed_at: Date | null;
  readonly correlation_id: string;
  readonly created_at: Date;
  readonly created_by_user_id: string;
  readonly created_with_role: MembershipRole;
  readonly device_asset_binding_id: string;
  readonly device_id: string;
  readonly execution_started_at: Date | null;
  readonly expired: boolean;
  readonly expires_at: Date;
  readonly id: string;
  readonly organization_id: string;
  readonly result: {
    readonly contract: { readonly key: string; readonly revision: number };
    readonly data: Readonly<Record<string, unknown>>;
    readonly outcome: "failed" | "succeeded";
    readonly recordedAt: string;
  } | null;
  readonly resolution: RemoteJobResolution | null;
  readonly resolution_reason: string | null;
  readonly resolved_at: Date | null;
  readonly resolved_by_user_id: string | null;
  readonly review_reason: string | null;
  readonly reviewed_at: Date | null;
  readonly reviewed_by_user_id: string | null;
  readonly revocation_reason: string | null;
  readonly revoked_at: Date | null;
  readonly revoked_by_user_id: string | null;
  readonly runbook_id: string;
  readonly runbook_version: number;
  readonly state: RemoteJobState;
  readonly updated_at: Date;
}

interface NamedRemoteJobRow extends RemoteJobRow {
  readonly asset_name: string;
  readonly created_by_name: string;
  readonly device_page: boolean;
  readonly organization_name: string;
  readonly resolved_by_name: string | null;
  readonly reviewed_by_name: string | null;
  readonly revoked_by_name: string | null;
  readonly runbook_title: string;
  readonly site_name: string | null;
}

interface RemoteJobWithActorRow extends RemoteJobRow {
  readonly actor_role: MembershipRole;
}

// An attempt of `createOnce`: the created job, whose columns are all null when
// nothing was created, and what the request found.
type RemoteJobAttemptRow = (RemoteJobRow | (QueryResultRow & { readonly id: null })) & {
  readonly target_found: boolean;
  readonly version_found: boolean;
};

interface NamedRemoteJobWithActorRow extends NamedRemoteJobRow {
  readonly actor_role: MembershipRole;
}

interface RemoteJobSliceRow extends NamedRemoteJobWithActorRow {
  readonly total_count: unknown;
}

interface NamedAuditEventRow extends AuditEventRow {
  readonly actor_name: string | null;
}

interface AuditEventRow extends QueryResultRow {
  readonly actor_device_id: string | null;
  readonly actor_role: MembershipRole | "device";
  readonly actor_user_id: string | null;
  readonly authorization_context: string;
  readonly correlation_id: string;
  readonly event_type: string;
  readonly from_state: RemoteJobState | null;
  /** Null only in the single row of a visible job that has no events. */
  readonly id: string | null;
  readonly occurred_at: Date;
  readonly outcome: "refused" | "succeeded";
  readonly reason: string | null;
  readonly to_state: RemoteJobState;
}

const jobColumns = `job.id,
       job.organization_id,
       job.asset_id,
       job.device_id,
       job.device_asset_binding_id,
       job.runbook_id,
       job.runbook_version,
       job.approval_required,
       job.state,
       job.created_by_user_id,
       job.created_with_role,
       job.created_at,
       job.expires_at,
       job.correlation_id,
       job.reviewed_by_user_id,
       job.reviewed_at,
       job.review_reason,
       job.revoked_by_user_id,
       job.revoked_at,
       job.revocation_reason,
       job.updated_at,
       job.claimed_at,
       job.execution_started_at,
       job.completed_at,
       job.resolution,
       job.resolution_reason,
       job.resolved_by_user_id,
       job.resolved_at,
       job.expires_at <= clock_timestamp() AS expired,
       (SELECT jsonb_build_object(
                 'contract', jsonb_build_object(
                   'key', stored.result_contract_key,
                   'revision', stored.result_contract_revision
                 ),
                 'data', stored.payload,
                 'outcome', stored.outcome,
                 'recordedAt', to_char(
                   stored.recorded_at AT TIME ZONE 'UTC',
                   'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
                 )
               )
        FROM remoteops.remote_job_results AS stored
        WHERE stored.organization_id = job.organization_id
          AND stored.remote_job_id = job.id) AS result`;

// The names behind a job's identifiers. The foreign keys of remote_jobs
// guarantee each required row; the asset and its site are matched within the
// job's organization. `device_page` tells whether the job's device has a
// console page: it is active and bound, the device list's condition.
const nameColumns = `organization.display_name AS organization_name,
       asset.display_name AS asset_name,
       site.display_name AS site_name,
       runbook.title AS runbook_title,
       creator.display_name AS created_by_name,
       reviewer.display_name AS reviewed_by_name,
       revoker.display_name AS revoked_by_name,
       resolver.display_name AS resolved_by_name,
       EXISTS (
         SELECT 1
         FROM remoteops.devices AS job_device
         JOIN remoteops.device_asset_bindings AS job_device_binding
           ON job_device_binding.organization_id = job_device.organization_id
          AND job_device_binding.device_id = job_device.id
          AND job_device_binding.ended_at IS NULL
         WHERE job_device.organization_id = job.organization_id
           AND job_device.id = job.device_id
           AND job_device.state = 'active'
       ) AS device_page`;

const nameJoins = `JOIN remoteops.organizations AS organization
         ON organization.id = job.organization_id
       JOIN remoteops.assets AS asset
         ON asset.organization_id = job.organization_id
        AND asset.id = job.asset_id
       LEFT JOIN remoteops.sites AS site
         ON site.organization_id = asset.organization_id
        AND site.id = asset.site_id
       JOIN remoteops.runbook_versions AS runbook
         ON runbook.runbook_id = job.runbook_id
        AND runbook.version = job.runbook_version
       JOIN remoteops.users AS creator
         ON creator.id = job.created_by_user_id
       LEFT JOIN remoteops.users AS reviewer
         ON reviewer.id = job.reviewed_by_user_id
       LEFT JOIN remoteops.users AS revoker
         ON revoker.id = job.revoked_by_user_id
       LEFT JOIN remoteops.users AS resolver
         ON resolver.id = job.resolved_by_user_id`;

// What creating a job needs, as it is at this instant (ADR-005): the creator's
// membership with a role that may, the device's active binding to exactly that
// asset in the organization, and a published version that is active. $1 is the
// creator, $2 the organization, $3 the asset, $4 the device, $5 and $6 the
// runbook version and $11 the roles.
const creationSources = `actor AS (
         SELECT membership.role
         FROM remoteops.organization_memberships AS membership
         WHERE membership.organization_id = $2
           AND membership.user_id = $1
           AND membership.role = ANY($11::text[])
       ),
       target AS (
         SELECT binding.id AS device_asset_binding_id
         FROM remoteops.device_asset_bindings AS binding
         JOIN remoteops.devices AS device
           ON device.organization_id = binding.organization_id
          AND device.id = binding.device_id
         JOIN remoteops.assets AS asset
           ON asset.organization_id = binding.organization_id
          AND asset.id = binding.asset_id
         WHERE binding.organization_id = $2
           AND binding.asset_id = $3
           AND binding.device_id = $4
           AND binding.ended_at IS NULL
           AND device.state = 'active'
           AND asset.is_active
       ),
       runbook AS (
         SELECT version.approval_required
         FROM remoteops.runbook_versions AS version
         JOIN remoteops.runbook_version_eligibility AS eligibility
           ON eligibility.runbook_id = version.runbook_id
          AND eligibility.version = version.version
         WHERE version.runbook_id = $5
           AND version.version = $6
           AND eligibility.state = 'active'
       )`;

// The job, with $7 as its id and $9 as its correlation identifier. It takes its
// expiry from the statement's `expiry`, at most 24 hours ahead.
const insertJob = `INSERT INTO remoteops.remote_jobs (
           id,
           organization_id,
           asset_id,
           device_id,
           device_asset_binding_id,
           runbook_id,
           runbook_version,
           approval_required,
           state,
           created_by_user_id,
           created_with_role,
           expires_at,
           correlation_id
         )
         SELECT $7,
                $2,
                $3,
                $4,
                target.device_asset_binding_id,
                $5,
                $6,
                runbook.approval_required,
                CASE WHEN runbook.approval_required THEN 'pending_approval' ELSE 'eligible' END,
                $1,
                actor.role,
                expiry.expires_at,
                $9
         FROM actor, target, runbook, expiry
         WHERE expiry.expires_at > CURRENT_TIMESTAMP
           AND expiry.expires_at <= CURRENT_TIMESTAMP + interval '24 hours'`;

// The inserted job's first audit event, with $10 as its id.
const auditCreation = `INSERT INTO remoteops.remote_job_lifecycle_audit_events (
           id,
           organization_id,
           remote_job_id,
           actor_user_id,
           actor_role,
           event_type,
           from_state,
           to_state,
           reason,
           authorization_context,
           correlation_id,
           outcome
         )
         SELECT $10,
                job.organization_id,
                job.id,
                job.created_by_user_id,
                job.created_with_role,
                'created',
                NULL,
                job.state,
                NULL,
                'current-organization-membership',
                job.correlation_id,
                'succeeded'
         FROM inserted AS job
         RETURNING id`;

// The overview's job slices (ADR-008), as constant predicates
// over `job` in which $1 is the reader. Expiry is the database clock's, as in
// every remote job decision.
const overviewSlices = {
  // ADR-005: a device left it ambiguous, or started it and left it past its expiry.
  awaitingResolution: `(job.state = 'ambiguous'
         OR (job.state = 'execution_started' AND job.expires_at <= clock_timestamp()))`,
  // ADR-005: waiting for an administrator other than its creator.
  awaitingReview: `job.state = 'pending_approval'
         AND job.expires_at > clock_timestamp()
         AND job.created_by_user_id <> $1`,
  ownAwaitingApproval: `job.state = 'pending_approval'
         AND job.expires_at > clock_timestamp()
         AND job.created_by_user_id = $1`,
} as const;

function toRemoteJobNames(row: NamedRemoteJobRow): RemoteJobNames {
  return {
    asset: row.asset_name,
    createdBy: row.created_by_name,
    devicePage: row.device_page,
    organization: row.organization_name,
    resolvedBy: row.resolved_by_name,
    reviewedBy: row.reviewed_by_name,
    revokedBy: row.revoked_by_name,
    runbookTitle: row.runbook_title,
    site: row.site_name,
  };
}

function toRemoteJob(row: RemoteJobRow): RemoteJob {
  return {
    approvalRequired: row.approval_required,
    assetId: row.asset_id,
    claimedAt: row.claimed_at,
    completedAt: row.completed_at,
    correlationId: row.correlation_id,
    createdAt: row.created_at,
    createdByUserId: row.created_by_user_id,
    createdWithRole: row.created_with_role,
    deviceAssetBindingId: row.device_asset_binding_id,
    deviceId: row.device_id,
    executionStartedAt: row.execution_started_at,
    expired: row.expired,
    expiresAt: row.expires_at,
    id: row.id,
    organizationId: row.organization_id,
    result:
      row.result === null
        ? null
        : {
            contract: row.result.contract,
            data: row.result.data,
            outcome: row.result.outcome,
            recordedAt: new Date(row.result.recordedAt),
          },
    resolution: row.resolution,
    resolutionReason: row.resolution_reason,
    resolvedAt: row.resolved_at,
    resolvedByUserId: row.resolved_by_user_id,
    reviewReason: row.review_reason,
    reviewedAt: row.reviewed_at,
    reviewedByUserId: row.reviewed_by_user_id,
    revocationReason: row.revocation_reason,
    revokedAt: row.revoked_at,
    revokedByUserId: row.revoked_by_user_id,
    runbookId: row.runbook_id,
    runbookVersion: row.runbook_version,
    state: row.state,
    updatedAt: row.updated_at,
  };
}

function auditActor(row: AuditEventRow): RemoteJobAuditActor {
  if (row.actor_device_id !== null) {
    return { deviceId: row.actor_device_id, type: "device" };
  }
  if (row.actor_user_id === null || row.actor_role === "device") {
    throw new Error("a remote job audit event has no consistent actor");
  }
  return { role: row.actor_role, type: "user", userId: row.actor_user_id };
}

function toAuditEvent(row: AuditEventRow & { readonly id: string }): RemoteJobAuditEvent {
  return {
    actor: auditActor(row),
    authorizationContext: row.authorization_context,
    correlationId: row.correlation_id,
    eventType: row.event_type,
    fromState: row.from_state,
    id: row.id,
    occurredAt: row.occurred_at,
    outcome: row.outcome,
    reason: row.reason,
    toState: row.to_state,
  };
}

/**
 * Whether the job is the one that this request of the caller creates (ADR-008):
 * the same target and runbook version. Its expiry is not compared,
 * since it counts from when the first post arrived.
 */
function createdByRequest(
  job: RemoteJobRow,
  scope: AuthorizationScope,
  input: RequestRemoteJobInput,
): boolean {
  return (
    job.created_by_user_id === scope.principalId &&
    job.organization_id === input.organizationId &&
    job.asset_id === input.assetId &&
    job.device_id === input.deviceId &&
    job.runbook_id === input.runbookId &&
    job.runbook_version === input.runbookVersion
  );
}

function singleRow<Row extends QueryResultRow>(rows: readonly Row[]): Row | undefined {
  if (rows.length > 1) {
    throw new Error("a remote job statement returned more than one row");
  }
  return rows[0];
}

export class RemoteJobRepository {
  constructor(
    private readonly database: SqlQueryable,
    private readonly uuidFactory: () => string,
  ) {}

  /**
   * Creates the job only if, at this instant, the creator holds an allowed
   * membership, the device is actively bound to exactly that asset in the
   * organization, the runbook version is published and active, and the expiry
   * is within 24 hours. Otherwise nothing is written.
   */
  async create(
    scope: AuthorizationScope,
    input: CreateRemoteJobInput,
  ): Promise<RemoteJob | undefined> {
    const result = await this.database.query<RemoteJobRow>(
      `WITH ${creationSources},
       expiry AS (
         SELECT $8::timestamptz AS expires_at
       ),
       inserted AS (
         ${insertJob}
         RETURNING *
       ),
       audit AS (
         ${auditCreation}
       )
       SELECT ${jobColumns}
       FROM inserted AS job
       WHERE EXISTS (SELECT 1 FROM audit)`,
      this.creationValues(scope, input, this.uuidFactory(), input.expiresAt),
    );

    const row = singleRow(result.rows);
    return row === undefined ? undefined : toRemoteJob(row);
  }

  /**
   * Creates the job with `requestId`, which a console form carries, as its id,
   * at most once (ADR-008). It checks what `create` checks, and the job
   * expires `lifetimeHours` from now on the database clock. Posting the same
   * request again finds the job that it created and writes nothing.
   */
  async createOnce(
    scope: AuthorizationScope,
    input: RequestRemoteJobInput,
    requestId: string,
  ): Promise<RemoteJobCreation> {
    // The insert does nothing when a job has the identifier already. It names
    // no constraint, because the identifier is unique both alone and with the
    // organization: a concurrent post of the same form can meet either. The
    // attempt always returns one row, which says what the request found.
    const attempt = await this.database.query<RemoteJobAttemptRow>(
      `WITH ${creationSources},
       expiry AS (
         SELECT CURRENT_TIMESTAMP + make_interval(hours => $8::integer) AS expires_at
       ),
       inserted AS (
         ${insertJob}
         ON CONFLICT DO NOTHING
         RETURNING *
       ),
       audit AS (
         ${auditCreation}
       )
       SELECT EXISTS (SELECT 1 FROM actor) AND EXISTS (SELECT 1 FROM target) AS target_found,
              EXISTS (SELECT 1 FROM runbook) AS version_found,
              ${jobColumns}
       FROM (SELECT 1) AS attempt
       LEFT JOIN inserted AS job ON EXISTS (SELECT 1 FROM audit)`,
      this.creationValues(scope, input, requestId, input.lifetimeHours),
    );

    const row = singleRow(attempt.rows);
    if (row === undefined) {
      throw new Error("a remote job creation returned no attempt");
    }
    if (row.id !== null) {
      return { job: toRemoteJob(row), outcome: "created" };
    }

    // Nothing was written. This second statement also sees a job that a
    // concurrent post of the same form committed while the insert waited for it.
    const existing = await this.findWithActorRole(scope, requestId);
    if (existing !== undefined && createdByRequest(existing, scope, input)) {
      return { job: toRemoteJob(existing), outcome: "repeated" };
    }
    if (!row.target_found) {
      return { outcome: "not-found" };
    }
    // A used form stays used, even if its version was withdrawn later.
    return row.version_found || existing !== undefined
      ? { outcome: "taken" }
      : { outcome: "version-unavailable" };
  }

  async list(scope: AuthorizationScope): Promise<RemoteJob[]> {
    const result = await this.database.query<RemoteJobRow>(
      `SELECT ${jobColumns}
       FROM remoteops.remote_jobs AS job
       WHERE EXISTS (
         SELECT 1
         FROM remoteops.organization_memberships AS membership
         WHERE membership.organization_id = job.organization_id
           AND membership.user_id = $1
           AND membership.role = ANY($2::text[])
       )
       ORDER BY job.created_at DESC, job.id`,
      [scope.principalId, [...scope.allowedRoles]],
    );

    return result.rows.map(toRemoteJob);
  }

  /** The console's list: the same jobs as `list`, with their names (ADR-008). */
  async listWithNames(scope: AuthorizationScope): Promise<NamedRemoteJob[]> {
    const result = await this.database.query<NamedRemoteJobRow>(
      `SELECT ${jobColumns},
              ${nameColumns}
       FROM remoteops.remote_jobs AS job
       ${nameJoins}
       WHERE EXISTS (
         SELECT 1
         FROM remoteops.organization_memberships AS membership
         WHERE membership.organization_id = job.organization_id
           AND membership.user_id = $1
           AND membership.role = ANY($2::text[])
       )
       ORDER BY job.created_at DESC, job.id`,
      [scope.principalId, [...scope.allowedRoles]],
    );

    return result.rows.map((row) => ({ job: toRemoteJob(row), names: toRemoteJobNames(row) }));
  }

  /**
   * The console's device page (ADR-008): the jobs sent to this
   * device, newest first, at most `limit`, with their names.
   */
  async listRecentForDevice(
    scope: AuthorizationScope,
    deviceId: string,
    limit: number,
  ): Promise<NamedRemoteJob[]> {
    const result = await this.database.query<NamedRemoteJobRow>(
      `SELECT ${jobColumns},
              ${nameColumns}
       FROM remoteops.remote_jobs AS job
       ${nameJoins}
       WHERE job.device_id = $3
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = job.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($2::text[])
         )
       ORDER BY job.created_at DESC, job.id
       LIMIT $4`,
      [scope.principalId, [...scope.allowedRoles], deviceId, limit],
    );

    return result.rows.map((row) => ({ job: toRemoteJob(row), names: toRemoteJobNames(row) }));
  }

  /**
   * The overview's approvals (ADR-008): unexpired jobs waiting
   * for approval that this reader did not request, in the organizations where
   * the scope's roles allow it. With a `remote-job:review` scope, these are
   * the jobs that the reader may review.
   */
  async listAwaitingReview(scope: AuthorizationScope, limit: number): Promise<RemoteJobSlice> {
    return this.listOverviewSlice(scope, "awaitingReview", limit);
  }

  /** The overview's approvals for a reader who reviews nowhere: their own requests still waiting. */
  async listOwnAwaitingApproval(scope: AuthorizationScope, limit: number): Promise<RemoteJobSlice> {
    return this.listOverviewSlice(scope, "ownAwaitingApproval", limit);
  }

  /**
   * The overview's resolutions (ADR-005): jobs that a device left
   * `ambiguous`, or started and left past their expiry, each with the
   * reader's role, which decides whether the overview offers to resolve it.
   */
  async listAwaitingResolution(scope: AuthorizationScope, limit: number): Promise<RemoteJobSlice> {
    return this.listOverviewSlice(scope, "awaitingResolution", limit);
  }

  /**
   * The organizations in which this actor may read remote jobs, by name: the
   * console's organization filter (ADR-008).
   */
  async listViewerOrganizations(scope: AuthorizationScope): Promise<ReadableOrganization[]> {
    return listReadableOrganizations(this.database, scope);
  }

  async findById(scope: AuthorizationScope, jobId: string): Promise<RemoteJob | undefined> {
    const row = await this.findWithActorRole(scope, jobId);
    return row === undefined ? undefined : toRemoteJob(row);
  }

  /**
   * Returns the job with this actor's role in its organization, or undefined
   * when the job is not visible to this actor. The dashboard uses the role only
   * to choose which forms to show (ADR-008); every action is authorized again
   * when it is posted.
   */
  async findWithViewerRole(
    scope: AuthorizationScope,
    jobId: string,
  ): Promise<RemoteJobWithViewerRole | undefined> {
    const result = await this.database.query<NamedRemoteJobWithActorRow>(
      `SELECT ${jobColumns},
              ${nameColumns},
              membership.role AS actor_role
       FROM remoteops.remote_jobs AS job
       JOIN remoteops.organization_memberships AS membership
         ON membership.organization_id = job.organization_id
        AND membership.user_id = $1
        AND membership.role = ANY($3::text[])
       ${nameJoins}
       WHERE job.id = $2`,
      [scope.principalId, jobId, [...scope.allowedRoles]],
    );

    const row = singleRow(result.rows);
    return row === undefined
      ? undefined
      : { job: toRemoteJob(row), names: toRemoteJobNames(row), viewerRole: row.actor_role };
  }

  /**
   * Returns the job's audit timeline, oldest first, or undefined when the job
   * is not visible to this actor. The membership predicate is in the same
   * statement as the read.
   */
  async listAuditEvents(
    scope: AuthorizationScope,
    jobId: string,
  ): Promise<RemoteJobAuditEvent[] | undefined> {
    const rows = await this.queryAuditEvents(scope, jobId);
    return rows?.map(toAuditEvent);
  }

  /** The console's history: the same events, with each acting user's name (ADR-008). */
  async listAuditEventsWithActorNames(
    scope: AuthorizationScope,
    jobId: string,
  ): Promise<NamedRemoteJobAuditEvent[] | undefined> {
    const rows = await this.queryAuditEvents(scope, jobId);
    return rows?.map((row) => ({ actorName: row.actor_name, event: toAuditEvent(row) }));
  }

  // One overview slice, newest first, with the membership predicate in the
  // same statement. The window count is taken before the limit.
  private async listOverviewSlice(
    scope: AuthorizationScope,
    slice: keyof typeof overviewSlices,
    limit: number,
  ): Promise<RemoteJobSlice> {
    const result = await this.database.query<RemoteJobSliceRow>(
      `SELECT ${jobColumns},
              ${nameColumns},
              membership.role AS actor_role,
              COUNT(*) OVER () AS total_count
       FROM remoteops.remote_jobs AS job
       JOIN remoteops.organization_memberships AS membership
         ON membership.organization_id = job.organization_id
        AND membership.user_id = $1
        AND membership.role = ANY($2::text[])
       ${nameJoins}
       WHERE ${overviewSlices[slice]}
       ORDER BY job.created_at DESC, job.id
       LIMIT $3`,
      [scope.principalId, [...scope.allowedRoles], limit],
    );

    const first = result.rows[0];
    const total = first === undefined ? 0 : Number(first.total_count);
    if (!Number.isSafeInteger(total) || total < result.rows.length) {
      throw new Error("a remote job statement returned an invalid count");
    }
    return {
      jobs: result.rows.map((row) => ({
        job: toRemoteJob(row),
        names: toRemoteJobNames(row),
        viewerRole: row.actor_role,
      })),
      total,
    };
  }

  /**
   * Approves or rejects a pending, unexpired job. The reviewer needs a current
   * allowed membership in the job's organization and must not be its creator.
   */
  async review(
    scope: AuthorizationScope,
    jobId: string,
    decision: RemoteJobReviewDecision,
    reason: string | undefined,
  ): Promise<RemoteJobTransitionResult> {
    const result = await this.database.query<RemoteJobRow>(
      `WITH reviewed AS (
         UPDATE remoteops.remote_jobs AS job
         SET state = $3,
             reviewed_by_user_id = $1,
             reviewed_at = clock_timestamp(),
             review_reason = $4,
             updated_at = clock_timestamp()
         FROM remoteops.organization_memberships AS membership
         WHERE job.id = $2
           AND job.state = 'pending_approval'
           AND job.expires_at > clock_timestamp()
           AND job.created_by_user_id <> $1
           AND membership.organization_id = job.organization_id
           AND membership.user_id = $1
           AND membership.role = ANY($7::text[])
         RETURNING job.*, membership.role AS actor_role
       ),
       audit AS (
         INSERT INTO remoteops.remote_job_lifecycle_audit_events (
           id,
           organization_id,
           remote_job_id,
           actor_user_id,
           actor_role,
           event_type,
           from_state,
           to_state,
           reason,
           authorization_context,
           correlation_id,
           outcome
         )
         SELECT $5,
                job.organization_id,
                job.id,
                $1,
                job.actor_role,
                $6,
                'pending_approval',
                job.state,
                $4,
                'current-organization-membership',
                job.correlation_id,
                'succeeded'
         FROM reviewed AS job
         RETURNING id
       )
       SELECT ${jobColumns}
       FROM reviewed AS job
       WHERE EXISTS (SELECT 1 FROM audit)`,
      [
        scope.principalId,
        jobId,
        decision === "approve" ? "eligible" : "rejected",
        reason ?? null,
        this.uuidFactory(),
        decision === "approve" ? "approved" : "rejected",
        [...scope.allowedRoles],
      ],
    );

    const row = singleRow(result.rows);
    if (row !== undefined) {
      return { job: toRemoteJob(row), outcome: "changed" };
    }

    // Nothing changed: explain why from the job as this actor can see it now.
    const current = await this.findWithActorRole(scope, jobId);
    if (current === undefined) {
      return { outcome: "not-found" };
    }
    return current.created_by_user_id === scope.principalId
      ? { outcome: "forbidden" }
      : { outcome: "conflict" };
  }

  /**
   * Revokes a pending or eligible job. Administrators may revoke any job in
   * their organization; operators only jobs they created, while they still hold
   * an allowed membership there. Repeating a revocation changes nothing.
   */
  async revoke(
    scope: AuthorizationScope,
    jobId: string,
    reason: string | undefined,
  ): Promise<RemoteJobTransitionResult> {
    const result = await this.database.query<RemoteJobRow>(
      `WITH current_job AS (
         SELECT job.id, job.state AS previous_state, membership.role AS actor_role
         FROM remoteops.remote_jobs AS job
         JOIN remoteops.organization_memberships AS membership
           ON membership.organization_id = job.organization_id
          AND membership.user_id = $1
          AND membership.role = ANY($5::text[])
         WHERE job.id = $2
           AND job.state IN ('pending_approval', 'eligible', 'claimed')
           AND (membership.role = 'administrator' OR job.created_by_user_id = $1)
         FOR UPDATE OF job
       ),
       revoked AS (
         UPDATE remoteops.remote_jobs AS job
         SET state = 'revoked',
             revoked_by_user_id = $1,
             revoked_at = clock_timestamp(),
             revocation_reason = $3,
             updated_at = clock_timestamp()
         FROM current_job
         WHERE job.id = current_job.id
         RETURNING job.*, current_job.previous_state, current_job.actor_role
       ),
       audit AS (
         INSERT INTO remoteops.remote_job_lifecycle_audit_events (
           id,
           organization_id,
           remote_job_id,
           actor_user_id,
           actor_role,
           event_type,
           from_state,
           to_state,
           reason,
           authorization_context,
           correlation_id,
           outcome
         )
         SELECT $4,
                job.organization_id,
                job.id,
                $1,
                job.actor_role,
                'revoked',
                job.previous_state,
                job.state,
                $3,
                'current-organization-membership',
                job.correlation_id,
                'succeeded'
         FROM revoked AS job
         RETURNING id
       )
       SELECT ${jobColumns}
       FROM revoked AS job
       WHERE EXISTS (SELECT 1 FROM audit)`,
      [scope.principalId, jobId, reason ?? null, this.uuidFactory(), [...scope.allowedRoles]],
    );

    const row = singleRow(result.rows);
    if (row !== undefined) {
      return { job: toRemoteJob(row), outcome: "changed" };
    }

    const current = await this.findWithActorRole(scope, jobId);
    if (current === undefined) {
      return { outcome: "not-found" };
    }
    if (
      current.actor_role !== "administrator" &&
      current.created_by_user_id !== scope.principalId
    ) {
      return { outcome: "forbidden" };
    }
    if (current.state === "revoked") {
      return { job: toRemoteJob(current), outcome: "unchanged" };
    }
    if (startedStates.has(current.state)) {
      // Too late to prevent anything: record the operator's intent and keep
      // the actual execution state (ADR-005).
      await this.recordLateRevocationRequest(scope, jobId, reason);
      return { outcome: "late" };
    }
    return { outcome: "conflict" };
  }

  /**
   * Resolves a job its device left `ambiguous`, or left `execution_started`
   * past its expiry (ADR-005). The resolver needs a current allowed membership
   * in the job's organization. The job becomes `resolved`, keeps its execution
   * records and is never delivered again. Repeating the same resolution and
   * reason changes nothing.
   */
  async resolve(
    scope: AuthorizationScope,
    jobId: string,
    resolution: RemoteJobResolution,
    reason: string,
  ): Promise<RemoteJobTransitionResult> {
    const result = await this.database.query<RemoteJobRow>(
      `WITH current_job AS (
         SELECT job.id, job.state AS previous_state, membership.role AS actor_role
         FROM remoteops.remote_jobs AS job
         JOIN remoteops.organization_memberships AS membership
           ON membership.organization_id = job.organization_id
          AND membership.user_id = $1
          AND membership.role = ANY($6::text[])
         WHERE job.id = $2
           AND (
             job.state = 'ambiguous'
             OR (job.state = 'execution_started' AND job.expires_at <= clock_timestamp())
           )
         FOR UPDATE OF job
       ),
       resolved AS (
         UPDATE remoteops.remote_jobs AS job
         SET state = 'resolved',
             resolution = $3,
             resolution_reason = $4,
             resolved_by_user_id = $1,
             resolved_at = clock_timestamp(),
             updated_at = clock_timestamp()
         FROM current_job
         WHERE job.id = current_job.id
         RETURNING job.*, current_job.previous_state, current_job.actor_role
       ),
       audit AS (
         INSERT INTO remoteops.remote_job_lifecycle_audit_events (
           id,
           organization_id,
           remote_job_id,
           actor_user_id,
           actor_role,
           event_type,
           from_state,
           to_state,
           reason,
           authorization_context,
           correlation_id,
           outcome
         )
         SELECT $5,
                job.organization_id,
                job.id,
                $1,
                job.actor_role,
                'resolved',
                job.previous_state,
                job.state,
                $4,
                'current-organization-membership',
                job.correlation_id,
                'succeeded'
         FROM resolved AS job
         RETURNING id
       )
       SELECT ${jobColumns}
       FROM resolved AS job
       WHERE EXISTS (SELECT 1 FROM audit)`,
      [scope.principalId, jobId, resolution, reason, this.uuidFactory(), [...scope.allowedRoles]],
    );

    const row = singleRow(result.rows);
    if (row !== undefined) {
      return { job: toRemoteJob(row), outcome: "changed" };
    }

    // Nothing changed: explain why from the job as this actor can see it now.
    const current = await this.findWithActorRole(scope, jobId);
    if (current === undefined) {
      return { outcome: "not-found" };
    }
    if (
      current.state === "resolved" &&
      current.resolution === resolution &&
      current.resolution_reason === reason
    ) {
      return { job: toRemoteJob(current), outcome: "unchanged" };
    }
    if (current.state === "execution_started" && !current.expired) {
      // Its device may still report: the job can be resolved once it expires.
      return { outcome: "not-expired" };
    }
    return { outcome: "conflict" };
  }

  /** The values of both creation statements; `expiry` is what each one makes of $8. */
  private creationValues(
    scope: AuthorizationScope,
    input: Omit<CreateRemoteJobInput, "expiresAt">,
    jobId: string,
    expiry: RemoteJobLifetimeHours | string,
  ): unknown[] {
    return [
      scope.principalId,
      input.organizationId,
      input.assetId,
      input.deviceId,
      input.runbookId,
      input.runbookVersion,
      jobId,
      expiry,
      this.uuidFactory(),
      this.uuidFactory(),
      [...scope.allowedRoles],
    ];
  }

  private async recordLateRevocationRequest(
    scope: AuthorizationScope,
    jobId: string,
    reason: string | undefined,
  ): Promise<void> {
    await this.database.query(
      `INSERT INTO remoteops.remote_job_lifecycle_audit_events (
         id,
         organization_id,
         remote_job_id,
         actor_user_id,
         actor_role,
         event_type,
         from_state,
         to_state,
         reason,
         authorization_context,
         correlation_id,
         outcome
       )
       SELECT $3,
              job.organization_id,
              job.id,
              $1,
              membership.role,
              'revocation-requested-late',
              job.state,
              job.state,
              $4,
              'current-organization-membership',
              job.correlation_id,
              'refused'
       FROM remoteops.remote_jobs AS job
       JOIN remoteops.organization_memberships AS membership
         ON membership.organization_id = job.organization_id
        AND membership.user_id = $1
        AND membership.role = ANY($5::text[])
       WHERE job.id = $2
         AND job.state IN ('execution_started', 'succeeded', 'failed', 'ambiguous', 'resolved')
         AND (membership.role = 'administrator' OR job.created_by_user_id = $1)`,
      [scope.principalId, jobId, this.uuidFactory(), reason ?? null, [...scope.allowedRoles]],
    );
  }

  /**
   * The job's audit events, oldest first, or undefined when the job is not
   * visible to this actor. The membership predicate is in the same statement
   * as the read.
   */
  private async queryAuditEvents(
    scope: AuthorizationScope,
    jobId: string,
  ): Promise<(NamedAuditEventRow & { readonly id: string })[] | undefined> {
    const result = await this.database.query<NamedAuditEventRow>(
      `SELECT event.id,
              event.occurred_at,
              event.event_type,
              event.outcome,
              event.from_state,
              event.to_state,
              event.reason,
              event.actor_user_id,
              event.actor_device_id,
              event.actor_role,
              event.authorization_context,
              event.correlation_id,
              actor.display_name AS actor_name
       FROM remoteops.remote_jobs AS job
       LEFT JOIN remoteops.remote_job_lifecycle_audit_events AS event
         ON event.organization_id = job.organization_id
        AND event.remote_job_id = job.id
       LEFT JOIN remoteops.users AS actor
         ON actor.id = event.actor_user_id
       WHERE job.id = $2
         AND EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships AS membership
           WHERE membership.organization_id = job.organization_id
             AND membership.user_id = $1
             AND membership.role = ANY($3::text[])
         )
       ORDER BY event.occurred_at, event.id`,
      [scope.principalId, jobId, [...scope.allowedRoles]],
    );

    if (result.rows.length === 0) {
      return undefined;
    }
    return result.rows.filter(
      (row): row is NamedAuditEventRow & { readonly id: string } => row.id !== null,
    );
  }

  private async findWithActorRole(
    scope: AuthorizationScope,
    jobId: string,
  ): Promise<RemoteJobWithActorRow | undefined> {
    const result = await this.database.query<RemoteJobWithActorRow>(
      `SELECT ${jobColumns},
              membership.role AS actor_role
       FROM remoteops.remote_jobs AS job
       JOIN remoteops.organization_memberships AS membership
         ON membership.organization_id = job.organization_id
        AND membership.user_id = $1
        AND membership.role = ANY($3::text[])
       WHERE job.id = $2`,
      [scope.principalId, jobId, [...scope.allowedRoles]],
    );

    return singleRow(result.rows);
  }
}
