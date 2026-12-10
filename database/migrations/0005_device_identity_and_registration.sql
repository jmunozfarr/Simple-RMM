ALTER TABLE remoteops.assets
  ADD COLUMN is_active boolean NOT NULL DEFAULT true,
  ADD CONSTRAINT assets_organization_id_id_key UNIQUE (organization_id, id);

REVOKE UPDATE (is_active) ON TABLE remoteops.assets FROM remoteops_runtime;

CREATE TABLE remoteops.devices (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES remoteops.organizations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  state text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  invalidated_at timestamptz NULL,
  invalidated_by_user_id uuid NULL REFERENCES remoteops.users (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT devices_organization_id_id_key UNIQUE (organization_id, id),
  CONSTRAINT devices_state_check CHECK (state IN ('active', 'invalid')),
  CONSTRAINT devices_invalidation_coherence_check CHECK (
    (state = 'active' AND invalidated_at IS NULL AND invalidated_by_user_id IS NULL)
    OR (
      state = 'invalid'
      AND invalidated_at IS NOT NULL
      AND invalidated_by_user_id IS NOT NULL
    )
  )
);

CREATE TABLE remoteops.device_asset_bindings (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES remoteops.organizations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  device_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ended_at timestamptz NULL,
  CONSTRAINT device_asset_bindings_device_scope_fk
    FOREIGN KEY (organization_id, device_id)
    REFERENCES remoteops.devices (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_asset_bindings_asset_scope_fk
    FOREIGN KEY (organization_id, asset_id)
    REFERENCES remoteops.assets (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_asset_bindings_ended_after_activated_check CHECK (
    ended_at IS NULL OR ended_at > activated_at
  )
);

CREATE UNIQUE INDEX device_asset_bindings_one_active_per_device_idx
  ON remoteops.device_asset_bindings (device_id)
  WHERE ended_at IS NULL;

CREATE INDEX device_asset_bindings_active_organization_asset_idx
  ON remoteops.device_asset_bindings (organization_id, asset_id)
  WHERE ended_at IS NULL;

CREATE TABLE remoteops.device_credentials (
  id uuid PRIMARY KEY,
  device_id uuid NOT NULL REFERENCES remoteops.devices (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  secret_verifier bytea NULL,
  verifier_key_id text NULL,
  state text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  activated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at timestamptz NULL,
  revoked_by_user_id uuid NULL REFERENCES remoteops.users (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  predecessor_credential_id uuid NULL,
  verifier_retired_at timestamptz NULL,
  CONSTRAINT device_credentials_device_id_id_key UNIQUE (device_id, id),
  CONSTRAINT device_credentials_predecessor_same_device_fk
    FOREIGN KEY (device_id, predecessor_credential_id)
    REFERENCES remoteops.device_credentials (device_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_credentials_predecessor_unique UNIQUE (predecessor_credential_id),
  CONSTRAINT device_credentials_state_check CHECK (state IN ('active', 'revoked')),
  CONSTRAINT device_credentials_lifecycle_coherence_check CHECK (
    (
      state = 'active'
      AND revoked_at IS NULL
      AND revoked_by_user_id IS NULL
      AND secret_verifier IS NOT NULL
      AND verifier_key_id IS NOT NULL
      AND verifier_retired_at IS NULL
    )
    OR (
      state = 'revoked'
      AND revoked_at IS NOT NULL
      AND revoked_by_user_id IS NOT NULL
      AND (
        (
          secret_verifier IS NOT NULL
          AND verifier_key_id IS NOT NULL
          AND verifier_retired_at IS NULL
        )
        OR (
          secret_verifier IS NULL
          AND verifier_key_id IS NULL
          AND verifier_retired_at IS NOT NULL
          AND verifier_retired_at >= revoked_at
        )
      )
    )
  )
);

CREATE UNIQUE INDEX device_credentials_one_active_per_device_idx
  ON remoteops.device_credentials (device_id)
  WHERE state = 'active';

CREATE FUNCTION remoteops.enforce_device_credential_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
AS $remoteops_device_credential_lifecycle$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.device_id IS DISTINCT FROM NEW.device_id
    OR OLD.issued_at IS DISTINCT FROM NEW.issued_at
    OR OLD.activated_at IS DISTINCT FROM NEW.activated_at
    OR OLD.predecessor_credential_id IS DISTINCT FROM NEW.predecessor_credential_id THEN
    RAISE EXCEPTION 'device credential identity fields are immutable';
  END IF;

  IF OLD.state = 'active' THEN
    IF NEW.state <> 'revoked'
      OR NEW.revoked_at IS NULL
      OR NEW.revoked_by_user_id IS NULL
      OR NEW.secret_verifier IS DISTINCT FROM OLD.secret_verifier
      OR NEW.verifier_key_id IS DISTINCT FROM OLD.verifier_key_id
      OR NEW.verifier_retired_at IS NOT NULL THEN
      RAISE EXCEPTION 'device credentials may only transition from active to revoked';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.verifier_retired_at IS NULL
    AND NEW.state = 'revoked'
    AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
    AND NEW.revoked_by_user_id IS NOT DISTINCT FROM OLD.revoked_by_user_id
    AND NEW.secret_verifier IS NULL
    AND NEW.verifier_key_id IS NULL
    AND NEW.verifier_retired_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'revoked device credentials may only retire their verifier once';
END;
$remoteops_device_credential_lifecycle$;

CREATE TRIGGER device_credentials_lifecycle_guard
BEFORE UPDATE ON remoteops.device_credentials
FOR EACH ROW
EXECUTE FUNCTION remoteops.enforce_device_credential_lifecycle();

CREATE TABLE remoteops.device_registration_records (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES remoteops.organizations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  intended_asset_id uuid NOT NULL,
  operation text NOT NULL,
  target_device_id uuid NULL,
  predecessor_credential_id uuid NULL,
  material_selector uuid NOT NULL UNIQUE,
  material_verifier bytea NOT NULL,
  verifier_key_id text NOT NULL,
  issuing_user_id uuid NOT NULL REFERENCES remoteops.users (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz NULL,
  CONSTRAINT device_registration_records_organization_id_id_key UNIQUE (organization_id, id),
  CONSTRAINT device_registration_records_asset_scope_fk
    FOREIGN KEY (organization_id, intended_asset_id)
    REFERENCES remoteops.assets (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_registration_records_target_device_scope_fk
    FOREIGN KEY (organization_id, target_device_id)
    REFERENCES remoteops.devices (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_registration_records_predecessor_scope_fk
    FOREIGN KEY (target_device_id, predecessor_credential_id)
    REFERENCES remoteops.device_credentials (device_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_registration_records_operation_check CHECK (
    (operation = 'initial-device-enrollment' AND target_device_id IS NULL AND predecessor_credential_id IS NULL)
    OR (
      operation = 'credential-recovery'
      AND target_device_id IS NOT NULL
      AND predecessor_credential_id IS NOT NULL
    )
  ),
  CONSTRAINT device_registration_records_expires_after_created_check CHECK (
    expires_at > created_at
  )
);

CREATE INDEX device_registration_records_unconsumed_expires_at_idx
  ON remoteops.device_registration_records (expires_at)
  WHERE consumed_at IS NULL;

CREATE FUNCTION remoteops.enforce_device_registration_record_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $remoteops_device_registration_record_immutability$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.organization_id IS DISTINCT FROM NEW.organization_id
    OR OLD.intended_asset_id IS DISTINCT FROM NEW.intended_asset_id
    OR OLD.operation IS DISTINCT FROM NEW.operation
    OR OLD.target_device_id IS DISTINCT FROM NEW.target_device_id
    OR OLD.predecessor_credential_id IS DISTINCT FROM NEW.predecessor_credential_id
    OR OLD.material_selector IS DISTINCT FROM NEW.material_selector
    OR OLD.material_verifier IS DISTINCT FROM NEW.material_verifier
    OR OLD.verifier_key_id IS DISTINCT FROM NEW.verifier_key_id
    OR OLD.issuing_user_id IS DISTINCT FROM NEW.issuing_user_id
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR OLD.expires_at IS DISTINCT FROM NEW.expires_at THEN
    RAISE EXCEPTION 'device registration record fields are immutable';
  END IF;

  IF OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NULL THEN
    RAISE EXCEPTION 'device registration records may only be consumed once';
  END IF;

  RETURN NEW;
END;
$remoteops_device_registration_record_immutability$;

CREATE TRIGGER device_registration_records_consumption_guard
BEFORE UPDATE ON remoteops.device_registration_records
FOR EACH ROW
EXECUTE FUNCTION remoteops.enforce_device_registration_record_immutability();

CREATE TABLE remoteops.completed_registration_attempts (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  registration_record_id uuid NOT NULL UNIQUE,
  enrollment_attempt_id text NOT NULL,
  resulting_device_id uuid NOT NULL,
  resulting_credential_id uuid NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  recovery_expires_at timestamptz NOT NULL,
  CONSTRAINT completed_registration_attempts_organization_id_id_key UNIQUE (organization_id, id),
  CONSTRAINT completed_registration_attempts_record_scope_fk
    FOREIGN KEY (organization_id, registration_record_id)
    REFERENCES remoteops.device_registration_records (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT completed_registration_attempts_device_scope_fk
    FOREIGN KEY (organization_id, resulting_device_id)
    REFERENCES remoteops.devices (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT completed_registration_attempts_credential_scope_fk
    FOREIGN KEY (resulting_device_id, resulting_credential_id)
    REFERENCES remoteops.device_credentials (device_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT completed_registration_attempts_enrollment_attempt_id_check CHECK (
    enrollment_attempt_id ~ '^[A-Za-z0-9_-]{22,128}$'
  ),
  CONSTRAINT completed_registration_attempts_recovery_expiry_check CHECK (
    recovery_expires_at > completed_at
  )
);

CREATE TABLE remoteops.device_lifecycle_audit_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES remoteops.organizations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  occurred_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  actor_kind text NOT NULL,
  actor_user_id uuid NULL REFERENCES remoteops.users (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  event_type text NOT NULL,
  outcome text NOT NULL,
  reason_code text NOT NULL,
  registration_record_id uuid NULL,
  device_id uuid NULL,
  credential_id uuid NULL,
  completed_registration_attempt_id uuid NULL,
  correlation_id uuid NOT NULL,
  CONSTRAINT device_lifecycle_audit_events_registration_record_scope_fk
    FOREIGN KEY (organization_id, registration_record_id)
    REFERENCES remoteops.device_registration_records (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_lifecycle_audit_events_device_scope_fk
    FOREIGN KEY (organization_id, device_id)
    REFERENCES remoteops.devices (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_lifecycle_audit_events_credential_scope_fk
    FOREIGN KEY (device_id, credential_id)
    REFERENCES remoteops.device_credentials (device_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_lifecycle_audit_events_completed_attempt_scope_fk
    FOREIGN KEY (organization_id, completed_registration_attempt_id)
    REFERENCES remoteops.completed_registration_attempts (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_lifecycle_audit_events_actor_check CHECK (
    (actor_kind = 'trusted-user' AND actor_user_id IS NOT NULL)
    OR (actor_kind = 'device' AND actor_user_id IS NULL AND device_id IS NOT NULL)
    OR (actor_kind = 'system' AND actor_user_id IS NULL)
  ),
  CONSTRAINT device_lifecycle_audit_events_event_type_check CHECK (
    event_type IN (
      'registration-material-issued',
      'initial-enrollment-completed',
      'credential-issued',
      'credential-revoked',
      'credential-recovery-authorized',
      'credential-replaced',
      'idempotent-recovery-confirmed',
      'privileged-lifecycle-transition-denied'
    )
  ),
  CONSTRAINT device_lifecycle_audit_events_outcome_check CHECK (
    outcome IN ('succeeded', 'denied')
  ),
  CONSTRAINT device_lifecycle_audit_events_reason_code_check CHECK (
    (outcome = 'succeeded' AND reason_code = 'none')
    OR (
      outcome = 'denied'
      AND reason_code IN ('policy-denied', 'precondition-failed', 'scope-denied')
    )
  ),
  CONSTRAINT device_lifecycle_audit_events_completion_reference_check CHECK (
    event_type NOT IN ('initial-enrollment-completed', 'idempotent-recovery-confirmed')
    OR completed_registration_attempt_id IS NOT NULL
  ),
  CONSTRAINT device_lifecycle_audit_events_credential_requires_device_check CHECK (
    credential_id IS NULL OR device_id IS NOT NULL
  )
);

CREATE INDEX device_lifecycle_audit_events_organization_occurred_at_idx
  ON remoteops.device_lifecycle_audit_events (organization_id, occurred_at DESC);

CREATE UNIQUE INDEX device_lifecycle_audit_events_completion_semantic_idx
  ON remoteops.device_lifecycle_audit_events (completed_registration_attempt_id, event_type)
  WHERE event_type IN ('initial-enrollment-completed', 'idempotent-recovery-confirmed');

GRANT SELECT, INSERT ON TABLE remoteops.devices TO remoteops_runtime;
GRANT SELECT, INSERT ON TABLE remoteops.device_asset_bindings TO remoteops_runtime;
GRANT SELECT, INSERT, UPDATE (state, revoked_at, revoked_by_user_id, secret_verifier, verifier_key_id, verifier_retired_at)
  ON TABLE remoteops.device_credentials TO remoteops_runtime;
GRANT SELECT, INSERT, UPDATE (consumed_at)
  ON TABLE remoteops.device_registration_records TO remoteops_runtime;
GRANT SELECT, INSERT ON TABLE remoteops.completed_registration_attempts TO remoteops_runtime;
GRANT SELECT, INSERT ON TABLE remoteops.device_lifecycle_audit_events TO remoteops_runtime;
