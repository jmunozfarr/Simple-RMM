-- ADR-0019 (TASK-015): device job delivery, the authoritative execution start,
-- and closed outcome statuses. It extends the ADR-0018 state machine:
--   eligible -> claimed (first delivery) -> execution_started -> succeeded | failed | ambiguous
--   eligible -> execution_started (start without a prior poll)
--   claimed -> declined (no adapter on the device)
--   pending_approval | eligible | claimed -> revoked
-- There is no lease: a claim never lapses, and the job's expiry bounds it.
ALTER TABLE remoteops.remote_jobs
  ADD COLUMN claimed_at timestamptz NULL,
  ADD COLUMN execution_attempt_id text NULL,
  ADD COLUMN execution_started_at timestamptz NULL,
  ADD COLUMN completed_at timestamptz NULL,
  DROP CONSTRAINT remote_jobs_state_check,
  DROP CONSTRAINT remote_jobs_state_review_check,
  ADD CONSTRAINT remote_jobs_state_check CHECK (
    state IN (
      'pending_approval',
      'eligible',
      'claimed',
      'execution_started',
      'succeeded',
      'failed',
      'ambiguous',
      'declined',
      'rejected',
      'revoked'
    )
  ),
  ADD CONSTRAINT remote_jobs_state_review_check CHECK (
    (state = 'pending_approval' AND approval_required AND reviewed_by_user_id IS NULL)
    OR (
      state IN ('eligible', 'claimed', 'execution_started', 'succeeded', 'failed', 'ambiguous', 'declined')
      AND (NOT approval_required OR reviewed_by_user_id IS NOT NULL)
    )
    OR (state = 'rejected' AND reviewed_by_user_id IS NOT NULL)
    OR state = 'revoked'
  ),
  ADD CONSTRAINT remote_jobs_claim_check CHECK (
    (state IN ('claimed', 'declined') AND claimed_at IS NOT NULL)
    OR (state IN ('pending_approval', 'eligible', 'rejected') AND claimed_at IS NULL)
    OR state IN ('execution_started', 'succeeded', 'failed', 'ambiguous', 'revoked')
  ),
  ADD CONSTRAINT remote_jobs_execution_check CHECK (
    (
      state IN ('execution_started', 'succeeded', 'failed', 'ambiguous')
      AND execution_attempt_id IS NOT NULL
      AND execution_started_at IS NOT NULL
    )
    OR (
      state NOT IN ('execution_started', 'succeeded', 'failed', 'ambiguous')
      AND execution_attempt_id IS NULL
      AND execution_started_at IS NULL
    )
  ),
  ADD CONSTRAINT remote_jobs_execution_attempt_id_check CHECK (
    execution_attempt_id IS NULL OR execution_attempt_id ~ '^[A-Za-z0-9_-]{22,128}$'
  ),
  ADD CONSTRAINT remote_jobs_completion_check CHECK (
    (state IN ('succeeded', 'failed', 'ambiguous', 'declined')) = (completed_at IS NOT NULL)
  );

CREATE INDEX remote_jobs_device_delivery_idx
  ON remoteops.remote_jobs (organization_id, device_id, created_at, id)
  WHERE state IN ('eligible', 'claimed');

CREATE OR REPLACE FUNCTION remoteops.enforce_remote_job_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $remoteops_remote_job_lifecycle$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF (NEW.approval_required AND NEW.state <> 'pending_approval')
      OR (NOT NEW.approval_required AND NEW.state <> 'eligible') THEN
      RAISE EXCEPTION 'remote jobs start pending approval only when their runbook version requires it';
    END IF;
    IF NEW.reviewed_by_user_id IS NOT NULL
      OR NEW.revoked_by_user_id IS NOT NULL
      OR NEW.claimed_at IS NOT NULL
      OR NEW.execution_attempt_id IS NOT NULL
      OR NEW.execution_started_at IS NOT NULL
      OR NEW.completed_at IS NOT NULL THEN
      RAISE EXCEPTION 'remote jobs cannot be created reviewed, revoked, claimed, started or completed';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.organization_id IS DISTINCT FROM NEW.organization_id
    OR OLD.asset_id IS DISTINCT FROM NEW.asset_id
    OR OLD.device_id IS DISTINCT FROM NEW.device_id
    OR OLD.device_asset_binding_id IS DISTINCT FROM NEW.device_asset_binding_id
    OR OLD.runbook_id IS DISTINCT FROM NEW.runbook_id
    OR OLD.runbook_version IS DISTINCT FROM NEW.runbook_version
    OR OLD.approval_required IS DISTINCT FROM NEW.approval_required
    OR OLD.created_by_user_id IS DISTINCT FROM NEW.created_by_user_id
    OR OLD.created_with_role IS DISTINCT FROM NEW.created_with_role
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR OLD.expires_at IS DISTINCT FROM NEW.expires_at
    OR OLD.correlation_id IS DISTINCT FROM NEW.correlation_id THEN
    RAISE EXCEPTION 'remote job identity, target, runbook, expiry and creation context are immutable';
  END IF;
  IF OLD.reviewed_by_user_id IS NOT NULL
    AND (
      OLD.reviewed_by_user_id IS DISTINCT FROM NEW.reviewed_by_user_id
      OR OLD.reviewed_at IS DISTINCT FROM NEW.reviewed_at
      OR OLD.review_reason IS DISTINCT FROM NEW.review_reason
    ) THEN
    RAISE EXCEPTION 'a remote job review is immutable';
  END IF;
  IF (OLD.claimed_at IS NOT NULL AND OLD.claimed_at IS DISTINCT FROM NEW.claimed_at)
    OR (
      OLD.execution_attempt_id IS NOT NULL
      AND (
        OLD.execution_attempt_id IS DISTINCT FROM NEW.execution_attempt_id
        OR OLD.execution_started_at IS DISTINCT FROM NEW.execution_started_at
      )
    )
    OR (OLD.completed_at IS NOT NULL AND OLD.completed_at IS DISTINCT FROM NEW.completed_at) THEN
    RAISE EXCEPTION 'remote job delivery and execution records are immutable';
  END IF;
  IF NEW.updated_at <= OLD.updated_at THEN
    RAISE EXCEPTION 'remote job updates require a newer server timestamp';
  END IF;

  IF OLD.state = 'pending_approval' AND NEW.state IN ('eligible', 'rejected') THEN
    IF NEW.reviewed_by_user_id IS NULL OR NEW.revoked_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'a remote job review must record its reviewer';
    END IF;
    IF NEW.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'an expired remote job cannot be reviewed';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state IN ('pending_approval', 'eligible', 'claimed') AND NEW.state = 'revoked' THEN
    IF OLD.reviewed_by_user_id IS DISTINCT FROM NEW.reviewed_by_user_id THEN
      RAISE EXCEPTION 'revoking a remote job cannot review it';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'eligible' AND NEW.state = 'claimed' THEN
    IF NEW.claimed_at IS NULL OR NEW.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'a remote job can be claimed only before it expires';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state IN ('eligible', 'claimed') AND NEW.state = 'execution_started' THEN
    IF NEW.execution_attempt_id IS NULL
      OR NEW.execution_started_at IS NULL
      OR NEW.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'a remote job execution starts only with an attempt and before it expires';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'claimed' AND NEW.state = 'declined' THEN
    IF NEW.completed_at IS NULL THEN
      RAISE EXCEPTION 'a declined remote job records its completion time';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'execution_started' AND NEW.state IN ('succeeded', 'failed', 'ambiguous') THEN
    IF NEW.completed_at IS NULL THEN
      RAISE EXCEPTION 'a remote job outcome records its completion time';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'remote job state transition is not permitted';
END;
$remoteops_remote_job_lifecycle$;

-- Devices become audit actors for delivery, execution and outcomes.
ALTER TABLE remoteops.remote_job_lifecycle_audit_events
  ALTER COLUMN actor_user_id DROP NOT NULL,
  ADD COLUMN actor_device_id uuid NULL,
  ADD CONSTRAINT remote_job_lifecycle_audit_events_actor_device_fk
    FOREIGN KEY (organization_id, actor_device_id)
    REFERENCES remoteops.devices (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  DROP CONSTRAINT remote_job_lifecycle_audit_events_actor_role_check,
  DROP CONSTRAINT remote_job_lifecycle_audit_events_transition_check,
  DROP CONSTRAINT remote_job_lifecycle_audit_events_authorization_context_check,
  ADD CONSTRAINT remote_job_lifecycle_audit_events_actor_check CHECK (
    (
      actor_device_id IS NULL
      AND actor_user_id IS NOT NULL
      AND actor_role IN ('administrator', 'operator')
      AND authorization_context = 'current-organization-membership'
    )
    OR (
      actor_user_id IS NULL
      AND actor_device_id IS NOT NULL
      AND actor_role = 'device'
      AND authorization_context = 'authenticated-device-credential'
    )
  ),
  ADD CONSTRAINT remote_job_lifecycle_audit_events_transition_check CHECK (
    (event_type = 'created' AND from_state IS NULL AND to_state IN ('pending_approval', 'eligible'))
    OR (event_type = 'approved' AND from_state = 'pending_approval' AND to_state = 'eligible')
    OR (event_type = 'rejected' AND from_state = 'pending_approval' AND to_state = 'rejected')
    OR (
      event_type = 'revoked'
      AND from_state IN ('pending_approval', 'eligible', 'claimed')
      AND to_state = 'revoked'
    )
    OR (event_type = 'claimed' AND from_state = 'eligible' AND to_state = 'claimed')
    OR (
      event_type = 'execution-started'
      AND from_state IN ('eligible', 'claimed')
      AND to_state = 'execution_started'
    )
    OR (event_type = 'execution-start-refused' AND from_state = to_state)
    OR (
      event_type IN ('succeeded', 'failed', 'ambiguous')
      AND from_state = 'execution_started'
      AND to_state = event_type
    )
    OR (event_type = 'declined' AND from_state = 'claimed' AND to_state = 'declined')
    OR (
      event_type = 'revocation-requested-late'
      AND from_state = to_state
      AND from_state IN ('execution_started', 'succeeded', 'failed', 'ambiguous')
    )
  );

GRANT SELECT (claimed_at, execution_attempt_id, execution_started_at, completed_at)
  ON TABLE remoteops.remote_jobs TO remoteops_runtime;
GRANT UPDATE (claimed_at, execution_attempt_id, execution_started_at, completed_at)
  ON TABLE remoteops.remote_jobs TO remoteops_runtime;
GRANT INSERT (actor_device_id), SELECT (actor_device_id)
  ON TABLE remoteops.remote_job_lifecycle_audit_events TO remoteops_runtime;
