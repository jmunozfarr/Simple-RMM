-- ADR-0020 (TASK-016): structured remote job results, a persisted audit
-- outcome, and guards that refuse UPDATE, DELETE and TRUNCATE on the remote job
-- audit history and results, for every role.
--
-- The guards stop ordinary application paths and mistakes. The table owner can
-- still disable or drop them, and a superuser can do anything, so this is not
-- append-only enforcement, tamper evidence or retention (TASK-018).

-- Audit outcome: transitions and records succeed; requests that change nothing
-- are refused. Existing rows are backfilled from their event type before the
-- guards exist, and the check below validates the backfill.
ALTER TABLE remoteops.remote_job_lifecycle_audit_events
  ADD COLUMN outcome text NULL;

UPDATE remoteops.remote_job_lifecycle_audit_events
SET outcome = CASE
  WHEN event_type IN ('execution-start-refused', 'revocation-requested-late') THEN 'refused'
  ELSE 'succeeded'
END;

ALTER TABLE remoteops.remote_job_lifecycle_audit_events
  ALTER COLUMN outcome SET NOT NULL,
  DROP CONSTRAINT remote_job_lifecycle_audit_events_transition_check,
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
    OR (event_type = 'outcome-report-refused' AND from_state = to_state)
  ),
  ADD CONSTRAINT remote_job_lifecycle_audit_events_outcome_check CHECK (
    (
      outcome = 'refused'
      AND event_type IN ('execution-start-refused', 'revocation-requested-late', 'outcome-report-refused')
    )
    OR (
      outcome = 'succeeded'
      AND event_type NOT IN (
        'execution-start-refused',
        'revocation-requested-late',
        'outcome-report-refused'
      )
    )
  );

-- One structured result per job, written by the bound device in the same
-- transaction as its `succeeded` or `failed` outcome. `ambiguous` and
-- `declined` jobs have none. The control plane validates the payload against
-- the closed validator of the job's result contract.
CREATE TABLE remoteops.remote_job_results (
  remote_job_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  device_id uuid NOT NULL,
  execution_attempt_id text NOT NULL,
  outcome text NOT NULL,
  result_contract_key text NOT NULL,
  result_contract_revision integer NOT NULL,
  payload jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT remote_job_results_organization_id_fk
    FOREIGN KEY (organization_id)
    REFERENCES remoteops.organizations (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_job_results_job_scope_fk
    FOREIGN KEY (organization_id, remote_job_id)
    REFERENCES remoteops.remote_jobs (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_job_results_device_scope_fk
    FOREIGN KEY (organization_id, device_id)
    REFERENCES remoteops.devices (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_job_results_contract_fk
    FOREIGN KEY (result_contract_key, result_contract_revision)
    REFERENCES remoteops.runbook_result_contract_registry (contract_key, revision)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT remote_job_results_outcome_check CHECK (outcome IN ('succeeded', 'failed')),
  CONSTRAINT remote_job_results_execution_attempt_id_check CHECK (
    execution_attempt_id ~ '^[A-Za-z0-9_-]{22,128}$'
  ),
  -- The control plane bounds the compact JSON at 512 bytes. The jsonb text form
  -- adds a space after every separator, so this backstop is looser.
  CONSTRAINT remote_job_results_payload_check CHECK (
    jsonb_typeof(payload) = 'object' AND octet_length(payload::text) <= 1024
  )
);

-- The job must already be in the result's outcome, for the same device and
-- execution attempt, and the result must use its runbook version's contract.
-- A completed job never changes state again, so this needs no extra lock.
CREATE FUNCTION remoteops.enforce_remote_job_result()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  PERFORM 1
  FROM remoteops.remote_jobs AS job
  JOIN remoteops.runbook_versions AS version
    ON version.runbook_id = job.runbook_id
   AND version.version = job.runbook_version
  WHERE job.organization_id = NEW.organization_id
    AND job.id = NEW.remote_job_id
    AND job.device_id = NEW.device_id
    AND job.state = NEW.outcome
    AND job.execution_attempt_id = NEW.execution_attempt_id
    AND version.result_contract_key = NEW.result_contract_key
    AND version.result_contract_revision = NEW.result_contract_revision;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a remote job result must match its completed job, device, attempt and result contract'
      USING ERRCODE = 'P0001';
  END IF;

  NEW.recorded_at := clock_timestamp();
  RETURN NEW;
END
$$;

CREATE FUNCTION remoteops.reject_remote_job_history_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'remote job audit history and results cannot be changed or deleted'
    USING ERRCODE = 'P0001';
END
$$;

CREATE TRIGGER remote_job_results_insert_guard
BEFORE INSERT ON remoteops.remote_job_results
FOR EACH ROW
EXECUTE FUNCTION remoteops.enforce_remote_job_result();

CREATE TRIGGER remote_job_results_immutable
BEFORE UPDATE OR DELETE ON remoteops.remote_job_results
FOR EACH ROW
EXECUTE FUNCTION remoteops.reject_remote_job_history_change();

CREATE TRIGGER remote_job_results_truncate_protected
BEFORE TRUNCATE ON remoteops.remote_job_results
FOR EACH STATEMENT
EXECUTE FUNCTION remoteops.reject_remote_job_history_change();

CREATE TRIGGER remote_job_lifecycle_audit_events_immutable
BEFORE UPDATE OR DELETE ON remoteops.remote_job_lifecycle_audit_events
FOR EACH ROW
EXECUTE FUNCTION remoteops.reject_remote_job_history_change();

CREATE TRIGGER remote_job_lifecycle_audit_events_truncate_protected
BEFORE TRUNCATE ON remoteops.remote_job_lifecycle_audit_events
FOR EACH STATEMENT
EXECUTE FUNCTION remoteops.reject_remote_job_history_change();

REVOKE ALL ON TABLE remoteops.remote_job_results FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.remote_job_results FROM remoteops_runtime;
GRANT INSERT (
  remote_job_id,
  organization_id,
  device_id,
  execution_attempt_id,
  outcome,
  result_contract_key,
  result_contract_revision,
  payload
) ON TABLE remoteops.remote_job_results TO remoteops_runtime;
GRANT SELECT (
  remote_job_id,
  organization_id,
  device_id,
  execution_attempt_id,
  outcome,
  result_contract_key,
  result_contract_revision,
  payload,
  recorded_at
) ON TABLE remoteops.remote_job_results TO remoteops_runtime;

GRANT INSERT (outcome), SELECT (outcome)
  ON TABLE remoteops.remote_job_lifecycle_audit_events TO remoteops_runtime;
