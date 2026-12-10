ALTER TABLE remoteops.device_credentials
  ADD CONSTRAINT device_credentials_predecessor_not_self_check CHECK (
    predecessor_credential_id IS NULL OR predecessor_credential_id <> id
  );

CREATE FUNCTION remoteops.enforce_device_credential_insert_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
AS $remoteops_device_credential_insert_lifecycle$
DECLARE
  predecessor_state text;
BEGIN
  IF NEW.state <> 'active'
    OR NEW.secret_verifier IS NULL
    OR NEW.verifier_key_id IS NULL
    OR NEW.revoked_at IS NOT NULL
    OR NEW.revoked_by_user_id IS NOT NULL
    OR NEW.verifier_retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'device credentials must be inserted as active issued credentials'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.predecessor_credential_id IS NOT NULL THEN
    IF NEW.predecessor_credential_id = NEW.id THEN
      RAISE EXCEPTION 'device credentials cannot precede themselves'
        USING ERRCODE = '23514';
    END IF;

    SELECT credential.state
    INTO predecessor_state
    FROM remoteops.device_credentials AS credential
    WHERE credential.device_id = NEW.device_id
      AND credential.id = NEW.predecessor_credential_id
    FOR SHARE;

    IF FOUND AND predecessor_state <> 'revoked' THEN
      RAISE EXCEPTION 'replacement credentials require a revoked predecessor'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$remoteops_device_credential_insert_lifecycle$;

CREATE TRIGGER device_credentials_insert_lifecycle_guard
BEFORE INSERT ON remoteops.device_credentials
FOR EACH ROW
EXECUTE FUNCTION remoteops.enforce_device_credential_insert_lifecycle();

REVOKE INSERT ON TABLE remoteops.device_registration_records FROM remoteops_runtime;

GRANT INSERT (
  id,
  organization_id,
  intended_asset_id,
  operation,
  target_device_id,
  predecessor_credential_id,
  material_selector,
  material_verifier,
  verifier_key_id,
  issuing_user_id,
  expires_at
) ON TABLE remoteops.device_registration_records TO remoteops_runtime;

CREATE FUNCTION remoteops.enforce_completed_registration_attempt_integrity()
RETURNS trigger
LANGUAGE plpgsql
AS $remoteops_completed_registration_attempt_integrity$
DECLARE
  registration_operation text;
  registration_target_device_id uuid;
  registration_predecessor_credential_id uuid;
  registration_consumed_at timestamptz;
BEGIN
  SELECT
    record.operation,
    record.target_device_id,
    record.predecessor_credential_id,
    record.consumed_at
  INTO
    registration_operation,
    registration_target_device_id,
    registration_predecessor_credential_id,
    registration_consumed_at
  FROM remoteops.device_registration_records AS record
  WHERE record.id = NEW.registration_record_id
    AND record.organization_id = NEW.organization_id
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF registration_consumed_at IS NULL THEN
    RAISE EXCEPTION 'completed registration attempts require a consumed registration record'
      USING ERRCODE = '23514';
  END IF;

  PERFORM 1
  FROM remoteops.devices AS device
  JOIN remoteops.device_credentials AS credential
    ON credential.id = NEW.resulting_credential_id
   AND credential.device_id = NEW.resulting_device_id
  WHERE device.id = NEW.resulting_device_id
    AND device.organization_id = NEW.organization_id;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  PERFORM 1
  FROM remoteops.device_registration_records AS record
  JOIN remoteops.devices AS device
    ON device.id = NEW.resulting_device_id
   AND device.organization_id = record.organization_id
  JOIN remoteops.device_credentials AS credential
    ON credential.id = NEW.resulting_credential_id
   AND credential.device_id = NEW.resulting_device_id
  JOIN remoteops.device_asset_bindings AS binding
    ON binding.organization_id = record.organization_id
   AND binding.device_id = NEW.resulting_device_id
   AND binding.asset_id = record.intended_asset_id
   AND binding.ended_at IS NULL
  LEFT JOIN remoteops.device_credentials AS predecessor
    ON predecessor.id = record.predecessor_credential_id
   AND predecessor.device_id = record.target_device_id
  WHERE record.id = NEW.registration_record_id
    AND record.organization_id = NEW.organization_id
    AND record.consumed_at IS NOT NULL
    AND device.state = 'active'
    AND credential.state = 'active'
    AND (
      (
        record.operation = 'initial-device-enrollment'
        AND credential.predecessor_credential_id IS NULL
      )
      OR (
        record.operation = 'credential-recovery'
        AND NEW.resulting_device_id = record.target_device_id
        AND credential.predecessor_credential_id = record.predecessor_credential_id
        AND predecessor.state = 'revoked'
      )
    );

  IF NOT FOUND THEN
    RAISE EXCEPTION 'completed registration attempt results are not coherent with their registration record'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$remoteops_completed_registration_attempt_integrity$;

CREATE TRIGGER completed_registration_attempts_integrity_guard
BEFORE INSERT ON remoteops.completed_registration_attempts
FOR EACH ROW
EXECUTE FUNCTION remoteops.enforce_completed_registration_attempt_integrity();

CREATE FUNCTION remoteops.enforce_consumed_registration_record_completion()
RETURNS trigger
LANGUAGE plpgsql
AS $remoteops_consumed_registration_record_completion$
DECLARE
  completed_attempt_count integer;
BEGIN
  SELECT count(*)
  INTO completed_attempt_count
  FROM remoteops.completed_registration_attempts AS attempt
  WHERE attempt.organization_id = NEW.organization_id
    AND attempt.registration_record_id = NEW.id;

  IF completed_attempt_count <> 1 THEN
    RAISE EXCEPTION 'consumed registration records require exactly one completed attempt'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$remoteops_consumed_registration_record_completion$;

CREATE CONSTRAINT TRIGGER device_registration_records_consumption_completion_guard
AFTER UPDATE OF consumed_at ON remoteops.device_registration_records
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL)
EXECUTE FUNCTION remoteops.enforce_consumed_registration_record_completion();

ALTER TABLE remoteops.completed_registration_attempts
  ADD CONSTRAINT completed_registration_attempts_completion_result_key UNIQUE (
    organization_id,
    id,
    registration_record_id,
    resulting_device_id,
    resulting_credential_id
  );

ALTER TABLE remoteops.device_lifecycle_audit_events
  ADD CONSTRAINT device_lifecycle_audit_events_completion_reference_integrity_check CHECK (
    (
      event_type IN ('initial-enrollment-completed', 'idempotent-recovery-confirmed')
      AND registration_record_id IS NOT NULL
      AND device_id IS NOT NULL
      AND credential_id IS NOT NULL
      AND completed_registration_attempt_id IS NOT NULL
    )
    OR (
      event_type NOT IN ('initial-enrollment-completed', 'idempotent-recovery-confirmed')
      AND completed_registration_attempt_id IS NULL
    )
  ),
  ADD CONSTRAINT device_lifecycle_audit_events_completed_attempt_result_scope_fk
    FOREIGN KEY (
      organization_id,
      completed_registration_attempt_id,
      registration_record_id,
      device_id,
      credential_id
    )
    REFERENCES remoteops.completed_registration_attempts (
      organization_id,
      id,
      registration_record_id,
      resulting_device_id,
      resulting_credential_id
    )
    ON DELETE RESTRICT
    ON UPDATE RESTRICT;
