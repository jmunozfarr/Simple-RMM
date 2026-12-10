-- ADR-0018 (TASK-014): remote jobs with an explicit approval workflow.
-- Nothing is delivered to devices yet. TASK-015 adds claim and execution start
-- with its own forward migration, extending the state check and the trigger.
-- The runtime role cannot delete jobs or audit events: it holds no DELETE grant.
CREATE TABLE remoteops.remote_jobs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  device_id uuid NOT NULL,
  device_asset_binding_id uuid NOT NULL,
  runbook_id uuid NOT NULL,
  runbook_version integer NOT NULL,
  approval_required boolean NOT NULL,
  state text NOT NULL,
  created_by_user_id uuid NOT NULL,
  created_with_role text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at timestamptz NOT NULL,
  correlation_id uuid NOT NULL,
  reviewed_by_user_id uuid NULL,
  reviewed_at timestamptz NULL,
  review_reason text NULL,
  revoked_by_user_id uuid NULL,
  revoked_at timestamptz NULL,
  revocation_reason text NULL,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT remote_jobs_organization_id_fk
    FOREIGN KEY (organization_id)
    REFERENCES remoteops.organizations (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_jobs_organization_id_id_key UNIQUE (organization_id, id),
  CONSTRAINT remote_jobs_binding_scope_fk
    FOREIGN KEY (organization_id, device_id, asset_id, device_asset_binding_id)
    REFERENCES remoteops.device_asset_bindings (organization_id, device_id, asset_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_jobs_runbook_version_fk
    FOREIGN KEY (runbook_id, runbook_version)
    REFERENCES remoteops.runbook_versions (runbook_id, version)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_jobs_created_by_user_id_fk
    FOREIGN KEY (created_by_user_id)
    REFERENCES remoteops.users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_jobs_reviewed_by_user_id_fk
    FOREIGN KEY (reviewed_by_user_id)
    REFERENCES remoteops.users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_jobs_revoked_by_user_id_fk
    FOREIGN KEY (revoked_by_user_id)
    REFERENCES remoteops.users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_jobs_state_check CHECK (
    state IN ('pending_approval', 'eligible', 'rejected', 'revoked')
  ),
  CONSTRAINT remote_jobs_created_with_role_check CHECK (
    created_with_role IN ('administrator', 'operator')
  ),
  CONSTRAINT remote_jobs_expiry_check CHECK (
    expires_at > created_at
    AND expires_at <= created_at + interval '24 hours'
  ),
  -- Four-eyes review: only approval-required jobs are reviewed, never by their creator.
  CONSTRAINT remote_jobs_review_check CHECK (
    (reviewed_by_user_id IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
    OR (
      approval_required
      AND reviewed_by_user_id IS NOT NULL
      AND reviewed_at IS NOT NULL
      AND reviewed_by_user_id <> created_by_user_id
    )
  ),
  CONSTRAINT remote_jobs_state_review_check CHECK (
    (state = 'pending_approval' AND approval_required AND reviewed_by_user_id IS NULL)
    OR (state = 'eligible' AND (NOT approval_required OR reviewed_by_user_id IS NOT NULL))
    OR (state = 'rejected' AND reviewed_by_user_id IS NOT NULL)
    OR state = 'revoked'
  ),
  CONSTRAINT remote_jobs_revocation_check CHECK (
    (state = 'revoked' AND revoked_by_user_id IS NOT NULL AND revoked_at IS NOT NULL)
    OR (
      state <> 'revoked'
      AND revoked_by_user_id IS NULL
      AND revoked_at IS NULL
      AND revocation_reason IS NULL
    )
  ),
  CONSTRAINT remote_jobs_review_reason_check CHECK (
    review_reason IS NULL
    OR (char_length(review_reason) BETWEEN 1 AND 1024 AND review_reason = btrim(review_reason))
  ),
  CONSTRAINT remote_jobs_revocation_reason_check CHECK (
    revocation_reason IS NULL
    OR (
      char_length(revocation_reason) BETWEEN 1 AND 1024
      AND revocation_reason = btrim(revocation_reason)
    )
  )
);

CREATE INDEX remote_jobs_organization_created_at_idx
  ON remoteops.remote_jobs (organization_id, created_at DESC, id);

CREATE FUNCTION remoteops.enforce_remote_job_lifecycle()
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
    IF NEW.reviewed_by_user_id IS NOT NULL OR NEW.revoked_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'remote jobs cannot be created reviewed or revoked';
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
  IF OLD.state IN ('pending_approval', 'eligible') AND NEW.state = 'revoked' THEN
    IF OLD.reviewed_by_user_id IS DISTINCT FROM NEW.reviewed_by_user_id THEN
      RAISE EXCEPTION 'revoking a remote job cannot review it';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'remote job state transition is not permitted';
END;
$remoteops_remote_job_lifecycle$;

CREATE TRIGGER remote_jobs_lifecycle_guard
BEFORE INSERT OR UPDATE ON remoteops.remote_jobs
FOR EACH ROW
EXECUTE FUNCTION remoteops.enforce_remote_job_lifecycle();

CREATE TABLE remoteops.remote_job_lifecycle_audit_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  remote_job_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_user_id uuid NOT NULL,
  actor_role text NOT NULL,
  event_type text NOT NULL,
  from_state text NULL,
  to_state text NOT NULL,
  reason text NULL,
  authorization_context text NOT NULL,
  correlation_id uuid NOT NULL,
  CONSTRAINT remote_job_lifecycle_audit_events_organization_id_fk
    FOREIGN KEY (organization_id)
    REFERENCES remoteops.organizations (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_job_lifecycle_audit_events_job_scope_fk
    FOREIGN KEY (organization_id, remote_job_id)
    REFERENCES remoteops.remote_jobs (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_job_lifecycle_audit_events_actor_user_id_fk
    FOREIGN KEY (actor_user_id)
    REFERENCES remoteops.users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_job_lifecycle_audit_events_actor_role_check CHECK (
    actor_role IN ('administrator', 'operator')
  ),
  CONSTRAINT remote_job_lifecycle_audit_events_transition_check CHECK (
    (event_type = 'created' AND from_state IS NULL AND to_state IN ('pending_approval', 'eligible'))
    OR (event_type = 'approved' AND from_state = 'pending_approval' AND to_state = 'eligible')
    OR (event_type = 'rejected' AND from_state = 'pending_approval' AND to_state = 'rejected')
    OR (
      event_type = 'revoked'
      AND from_state IN ('pending_approval', 'eligible')
      AND to_state = 'revoked'
    )
  ),
  CONSTRAINT remote_job_lifecycle_audit_events_reason_check CHECK (
    reason IS NULL OR (char_length(reason) BETWEEN 1 AND 1024 AND reason = btrim(reason))
  ),
  CONSTRAINT remote_job_lifecycle_audit_events_authorization_context_check CHECK (
    authorization_context = 'current-organization-membership'
  )
);

CREATE INDEX remote_job_lifecycle_audit_events_job_occurred_at_idx
  ON remoteops.remote_job_lifecycle_audit_events (organization_id, remote_job_id, occurred_at, id);

REVOKE ALL ON TABLE remoteops.remote_jobs FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.remote_jobs FROM remoteops_runtime;
GRANT INSERT (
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
) ON TABLE remoteops.remote_jobs TO remoteops_runtime;
GRANT SELECT (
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
  created_at,
  expires_at,
  correlation_id,
  reviewed_by_user_id,
  reviewed_at,
  review_reason,
  revoked_by_user_id,
  revoked_at,
  revocation_reason,
  updated_at
) ON TABLE remoteops.remote_jobs TO remoteops_runtime;
GRANT UPDATE (
  state,
  reviewed_by_user_id,
  reviewed_at,
  review_reason,
  revoked_by_user_id,
  revoked_at,
  revocation_reason,
  updated_at
) ON TABLE remoteops.remote_jobs TO remoteops_runtime;

REVOKE ALL ON TABLE remoteops.remote_job_lifecycle_audit_events FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.remote_job_lifecycle_audit_events FROM remoteops_runtime;
GRANT INSERT (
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
  correlation_id
) ON TABLE remoteops.remote_job_lifecycle_audit_events TO remoteops_runtime;
GRANT SELECT (
  id,
  organization_id,
  remote_job_id,
  occurred_at,
  actor_user_id,
  actor_role,
  event_type,
  from_state,
  to_state,
  reason,
  authorization_context,
  correlation_id
) ON TABLE remoteops.remote_job_lifecycle_audit_events TO remoteops_runtime;
