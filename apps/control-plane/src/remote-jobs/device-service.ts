import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import {
  authenticateDeviceCredential,
  type AuthenticatedDeviceContext,
  type DeviceCredentialInput,
  type DeviceCredentialVerifier,
} from "../device-authentication/credential-context.js";
import { requireDeviceAllowance, type TokenBucketLimiter } from "../device-ingress/rate-limit.js";
import type { TransactionRunner } from "../device-registration/service.js";
import { disposeHighEntropySecret } from "../device-registration/validation.js";
import {
  validateReportedResult,
  type CompletedOutcome,
  type ReportedResult,
  type ResultContractReference,
} from "./result-contracts.js";

// Device-side remote job delivery and execution (ADR-005). Every operation
// authenticates the device credential inside its transaction, with the
// device's active binding locked, and then decides on the job row it locks.
// The execution start is the only authoritative permission to run a job.
// A `succeeded` or `failed` outcome carries its structured result, stored in
// the same transaction (ADR-005).

export const DEVICE_JOB_POLL_LIMIT = 10;

export interface DeliveredRemoteJob {
  readonly expiresAt: Date;
  readonly jobId: string;
  readonly operationKey: string;
  readonly operationRevision: number;
  readonly resultContract: ResultContractReference;
  readonly runbookId: string;
  readonly runbookVersion: number;
}

export type ExecutionStartRejection =
  "completed" | "expired" | "not-deliverable" | "revoked" | "started-by-another-attempt";

export type ExecutionStartDecision =
  | { readonly decision: "start" }
  | { readonly decision: "reject"; readonly reason: ExecutionStartRejection };

export type OutcomeReport =
  | {
      readonly executionAttemptId: string;
      readonly outcome: "failed" | "succeeded";
      readonly result: ReportedResult;
    }
  | { readonly executionAttemptId: string; readonly outcome: "ambiguous" }
  | { readonly outcome: "declined" };

/** `invalid-result`: the result does not fit the job's contract, and nothing was recorded. */
export type OutcomeReportResult =
  "conflict" | "invalid-result" | "not-found" | "recorded" | "unchanged";

export interface DeviceJobService {
  /** Undefined when the credential does not authenticate. */
  poll(credential: DeviceCredentialInput): Promise<readonly DeliveredRemoteJob[] | undefined>;
  reportOutcome(
    credential: DeviceCredentialInput,
    jobId: string,
    report: OutcomeReport,
  ): Promise<OutcomeReportResult | undefined>;
  start(
    credential: DeviceCredentialInput,
    jobId: string,
    executionAttemptId: string,
  ): Promise<ExecutionStartDecision | undefined>;
}

export interface DeviceJobServiceDependencies {
  // ADR-009: spent after the credential is verified. The server always sets it.
  readonly deviceRateLimiter?: TokenBucketLimiter;
  readonly transactionRunner: TransactionRunner;
  readonly verifier: DeviceCredentialVerifier;
}

interface DeliveredRow extends QueryResultRow {
  readonly expires_at: Date;
  readonly job_id: string;
  readonly operation_key: string;
  readonly operation_revision: number;
  readonly result_contract_key: string;
  readonly result_contract_revision: number;
  readonly runbook_id: string;
  readonly runbook_version: number;
}

interface LockedJobRow extends QueryResultRow {
  readonly bound: boolean;
  readonly execution_attempt_id: string | null;
  readonly expired: boolean;
  readonly result_contract_key: string;
  readonly result_contract_revision: number;
  readonly state: string;
  readonly version_active: boolean;
}

// ADR-005: a resolved job is completed too, and is never started again.
const completedStates = new Set(["ambiguous", "failed", "resolved", "succeeded"]);

async function lockDeviceJob(
  client: SqlQueryable,
  context: AuthenticatedDeviceContext,
  jobId: string,
): Promise<LockedJobRow | undefined> {
  const result = await client.query<LockedJobRow>(
    `SELECT job.state,
            job.execution_attempt_id,
            job.expires_at <= clock_timestamp() AS expired,
            job.device_asset_binding_id = $3 AS bound,
            version.result_contract_key,
            version.result_contract_revision,
            EXISTS (
              SELECT 1
              FROM remoteops.runbook_version_eligibility AS eligibility
              WHERE eligibility.runbook_id = job.runbook_id
                AND eligibility.version = job.runbook_version
                AND eligibility.state = 'active'
            ) AS version_active
     FROM remoteops.remote_jobs AS job
     JOIN remoteops.runbook_versions AS version
       ON version.runbook_id = job.runbook_id
      AND version.version = job.runbook_version
     WHERE job.id = $4
       AND job.organization_id = $1
       AND job.device_id = $2
     FOR UPDATE OF job`,
    [context.organizationId, context.deviceId, context.bindingId, jobId],
  );
  return result.rows[0];
}

async function recordDeviceEvent(
  client: SqlQueryable,
  context: AuthenticatedDeviceContext,
  jobId: string,
  event: {
    readonly fromState: string;
    readonly outcome: "refused" | "succeeded";
    readonly reason?: string;
    readonly toState: string;
    readonly type: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.remote_job_lifecycle_audit_events (
       id,
       organization_id,
       remote_job_id,
       actor_device_id,
       actor_role,
       event_type,
       from_state,
       to_state,
       reason,
       authorization_context,
       correlation_id,
       outcome
     )
     SELECT gen_random_uuid(),
            job.organization_id,
            job.id,
            $2,
            'device',
            $4,
            $5,
            $6,
            $7,
            'authenticated-device-credential',
            job.correlation_id,
            $8
     FROM remoteops.remote_jobs AS job
     WHERE job.organization_id = $1
       AND job.device_id = $2
       AND job.id = $3`,
    [
      context.organizationId,
      context.deviceId,
      jobId,
      event.type,
      event.fromState,
      event.toState,
      event.reason ?? null,
      event.outcome,
    ],
  );
}

interface ValidatedResult {
  readonly executionAttemptId: string;
  readonly outcome: CompletedOutcome;
  readonly payload: string;
}

async function storedResultMatches(
  client: SqlQueryable,
  context: AuthenticatedDeviceContext,
  jobId: string,
  payload: string,
): Promise<boolean> {
  const result = await client.query<{ readonly same: boolean }>(
    `SELECT stored.payload = $3::jsonb AS same
     FROM remoteops.remote_job_results AS stored
     WHERE stored.organization_id = $1
       AND stored.remote_job_id = $2`,
    [context.organizationId, jobId, payload],
  );
  return result.rows[0]?.same === true;
}

function startRejection(job: LockedJobRow, executionAttemptId: string): ExecutionStartDecision {
  if (job.state === "execution_started") {
    return job.execution_attempt_id === executionAttemptId
      ? { decision: "start" }
      : { decision: "reject", reason: "started-by-another-attempt" };
  }
  if (completedStates.has(job.state)) {
    return { decision: "reject", reason: "completed" };
  }
  if (job.state === "revoked") {
    return { decision: "reject", reason: "revoked" };
  }
  if ((job.state === "eligible" || job.state === "claimed") && job.expired) {
    return { decision: "reject", reason: "expired" };
  }
  return { decision: "reject", reason: "not-deliverable" };
}

export function createDeviceJobService(
  dependencies: DeviceJobServiceDependencies,
): DeviceJobService {
  async function authenticated<Result>(
    credential: DeviceCredentialInput,
    operation: (client: SqlQueryable, context: AuthenticatedDeviceContext) => Promise<Result>,
  ): Promise<Result | undefined> {
    try {
      return await dependencies.transactionRunner.run(async (client) => {
        const context = await authenticateDeviceCredential(
          client,
          dependencies.verifier,
          credential,
        );
        if (context === undefined) {
          return undefined;
        }
        requireDeviceAllowance(dependencies.deviceRateLimiter, context.deviceId);
        return operation(client, context);
      });
    } finally {
      disposeHighEntropySecret(credential.secret);
    }
  }

  return {
    poll: (credential) =>
      authenticated(credential, async (client, context) => {
        // Deliverable: addressed to this device through its current binding,
        // not expired, and still on an active catalogue version. The first
        // delivery claims the job; later polls deliver it again.
        const result = await client.query<DeliveredRow>(
          `WITH deliverable AS (
             SELECT job.id, job.state AS previous_state
             FROM remoteops.remote_jobs AS job
             JOIN remoteops.runbook_version_eligibility AS eligibility
               ON eligibility.runbook_id = job.runbook_id
              AND eligibility.version = job.runbook_version
             WHERE job.organization_id = $1
               AND job.device_id = $2
               AND job.device_asset_binding_id = $3
               AND job.state IN ('eligible', 'claimed')
               AND job.expires_at > clock_timestamp()
               AND eligibility.state = 'active'
             ORDER BY job.created_at, job.id
             LIMIT ${DEVICE_JOB_POLL_LIMIT}
             FOR UPDATE OF job
           ),
           claimed AS (
             UPDATE remoteops.remote_jobs AS job
             SET state = 'claimed',
                 claimed_at = clock_timestamp(),
                 updated_at = clock_timestamp()
             FROM deliverable
             WHERE job.id = deliverable.id
               AND deliverable.previous_state = 'eligible'
             RETURNING job.id, job.organization_id, job.correlation_id
           ),
           audit AS (
             INSERT INTO remoteops.remote_job_lifecycle_audit_events (
               id,
               organization_id,
               remote_job_id,
               actor_device_id,
               actor_role,
               event_type,
               from_state,
               to_state,
               authorization_context,
               correlation_id,
               outcome
             )
             SELECT gen_random_uuid(),
                    claimed.organization_id,
                    claimed.id,
                    $2,
                    'device',
                    'claimed',
                    'eligible',
                    'claimed',
                    'authenticated-device-credential',
                    claimed.correlation_id,
                    'succeeded'
             FROM claimed
             RETURNING remote_job_id
           )
           SELECT job.id AS job_id,
                  job.runbook_id,
                  job.runbook_version,
                  version.operation_key,
                  version.operation_revision,
                  version.result_contract_key,
                  version.result_contract_revision,
                  job.expires_at
           FROM deliverable
           JOIN remoteops.remote_jobs AS job ON job.id = deliverable.id
           JOIN remoteops.runbook_versions AS version
             ON version.runbook_id = job.runbook_id
            AND version.version = job.runbook_version
           ORDER BY job.created_at, job.id`,
          [context.organizationId, context.deviceId, context.bindingId],
        );

        return result.rows.map((row) => ({
          expiresAt: row.expires_at,
          jobId: row.job_id,
          operationKey: row.operation_key,
          operationRevision: row.operation_revision,
          resultContract: {
            key: row.result_contract_key,
            revision: row.result_contract_revision,
          },
          runbookId: row.runbook_id,
          runbookVersion: row.runbook_version,
        }));
      }),

    start: (credential, jobId, executionAttemptId) =>
      authenticated(credential, async (client, context) => {
        const job = await lockDeviceJob(client, context, jobId);
        if (job === undefined) {
          return { decision: "reject", reason: "not-deliverable" } as const;
        }

        if (
          (job.state === "eligible" || job.state === "claimed") &&
          !job.expired &&
          job.bound &&
          job.version_active
        ) {
          await client.query(
            `UPDATE remoteops.remote_jobs
             SET state = 'execution_started',
                 execution_attempt_id = $3,
                 execution_started_at = clock_timestamp(),
                 updated_at = clock_timestamp()
             WHERE id = $1 AND device_id = $2`,
            [jobId, context.deviceId, executionAttemptId],
          );
          await recordDeviceEvent(client, context, jobId, {
            fromState: job.state,
            outcome: "succeeded",
            toState: "execution_started",
            type: "execution-started",
          });
          return { decision: "start" } as const;
        }

        const decision = startRejection(job, executionAttemptId);
        if (decision.decision === "reject") {
          await recordDeviceEvent(client, context, jobId, {
            fromState: job.state,
            outcome: "refused",
            reason: decision.reason,
            toState: job.state,
            type: "execution-start-refused",
          });
        }
        return decision;
      }),

    reportOutcome: (credential, jobId, report) =>
      authenticated(credential, async (client, context): Promise<OutcomeReportResult> => {
        const job = await lockDeviceJob(client, context, jobId);
        if (job === undefined) {
          return "not-found";
        }

        // The validator comes from the job's runbook version, never the request.
        let result: ValidatedResult | undefined;
        if (report.outcome === "succeeded" || report.outcome === "failed") {
          const data = validateReportedResult(
            { key: job.result_contract_key, revision: job.result_contract_revision },
            report.outcome,
            report.result,
          );
          if (data === undefined) {
            return "invalid-result";
          }
          result = {
            executionAttemptId: report.executionAttemptId,
            outcome: report.outcome,
            payload: JSON.stringify(data),
          };
        }

        const fromState = report.outcome === "declined" ? "claimed" : "execution_started";
        const attemptMatches =
          report.outcome === "declined" || job.execution_attempt_id === report.executionAttemptId;
        if (
          job.state === report.outcome &&
          attemptMatches &&
          (result === undefined ||
            (await storedResultMatches(client, context, jobId, result.payload)))
        ) {
          return "unchanged";
        }
        if (job.state !== fromState || !attemptMatches) {
          // A late or conflicting report never replaces the established
          // outcome or result; the refusal itself is audited.
          await recordDeviceEvent(client, context, jobId, {
            fromState: job.state,
            outcome: "refused",
            reason: "conflict",
            toState: job.state,
            type: "outcome-report-refused",
          });
          return "conflict";
        }

        await client.query(
          `UPDATE remoteops.remote_jobs
           SET state = $3,
               completed_at = clock_timestamp(),
               updated_at = clock_timestamp()
           WHERE id = $1 AND device_id = $2`,
          [jobId, context.deviceId, report.outcome],
        );
        if (result !== undefined) {
          await client.query(
            `INSERT INTO remoteops.remote_job_results (
               remote_job_id,
               organization_id,
               device_id,
               execution_attempt_id,
               outcome,
               result_contract_key,
               result_contract_revision,
               payload
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
            [
              jobId,
              context.organizationId,
              context.deviceId,
              result.executionAttemptId,
              result.outcome,
              job.result_contract_key,
              job.result_contract_revision,
              result.payload,
            ],
          );
        }
        await recordDeviceEvent(client, context, jobId, {
          fromState,
          outcome: "succeeded",
          ...(report.outcome === "declined" ? { reason: "unsupported-operation" } : {}),
          toState: report.outcome,
          type: report.outcome,
        });
        return "recorded";
      }),
  };
}
