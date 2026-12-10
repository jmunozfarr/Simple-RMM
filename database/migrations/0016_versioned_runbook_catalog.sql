CREATE TABLE remoteops.runbook_operation_registry (
  operation_key text NOT NULL,
  revision integer NOT NULL,
  PRIMARY KEY (operation_key, revision),
  CONSTRAINT runbook_operation_registry_key_shape CHECK (
    operation_key ~ '^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$'
    AND char_length(operation_key) <= 128
  ),
  CONSTRAINT runbook_operation_registry_revision_positive CHECK (revision > 0)
);

CREATE TABLE remoteops.runbook_input_contract_registry (
  contract_key text NOT NULL,
  revision integer NOT NULL,
  PRIMARY KEY (contract_key, revision),
  CONSTRAINT runbook_input_contract_registry_key_shape CHECK (
    contract_key ~ '^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$'
    AND char_length(contract_key) <= 128
  ),
  CONSTRAINT runbook_input_contract_registry_revision_positive CHECK (revision > 0)
);

CREATE TABLE remoteops.runbook_result_contract_registry (
  contract_key text NOT NULL,
  revision integer NOT NULL,
  PRIMARY KEY (contract_key, revision),
  CONSTRAINT runbook_result_contract_registry_key_shape CHECK (
    contract_key ~ '^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$'
    AND char_length(contract_key) <= 128
  ),
  CONSTRAINT runbook_result_contract_registry_revision_positive CHECK (revision > 0)
);

CREATE TABLE remoteops.runbook_definitions (
  id uuid PRIMARY KEY,
  runbook_key text NOT NULL UNIQUE,
  CONSTRAINT runbook_definitions_key_shape CHECK (
    runbook_key ~ '^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$'
    AND char_length(runbook_key) <= 128
  )
);

CREATE TABLE remoteops.runbook_versions (
  runbook_id uuid NOT NULL,
  version integer NOT NULL,
  schema_version integer NOT NULL,
  operation_key text NOT NULL,
  operation_revision integer NOT NULL,
  input_contract_key text NOT NULL,
  input_contract_revision integer NOT NULL,
  result_contract_key text NOT NULL,
  result_contract_revision integer NOT NULL,
  title text NOT NULL,
  summary text NOT NULL,
  approval_required boolean NOT NULL,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (runbook_id, version),
  CONSTRAINT runbook_versions_definition_fk
    FOREIGN KEY (runbook_id)
    REFERENCES remoteops.runbook_definitions (id)
    ON DELETE RESTRICT,
  CONSTRAINT runbook_versions_operation_fk
    FOREIGN KEY (operation_key, operation_revision)
    REFERENCES remoteops.runbook_operation_registry (operation_key, revision)
    ON DELETE RESTRICT,
  CONSTRAINT runbook_versions_input_contract_fk
    FOREIGN KEY (input_contract_key, input_contract_revision)
    REFERENCES remoteops.runbook_input_contract_registry (contract_key, revision)
    ON DELETE RESTRICT,
  CONSTRAINT runbook_versions_result_contract_fk
    FOREIGN KEY (result_contract_key, result_contract_revision)
    REFERENCES remoteops.runbook_result_contract_registry (contract_key, revision)
    ON DELETE RESTRICT,
  CONSTRAINT runbook_versions_version_positive CHECK (version > 0),
  CONSTRAINT runbook_versions_schema_version_positive CHECK (schema_version > 0),
  CONSTRAINT runbook_versions_title_bounded CHECK (
    char_length(title) BETWEEN 1 AND 200
    AND title = btrim(title)
  ),
  CONSTRAINT runbook_versions_summary_bounded CHECK (
    char_length(summary) BETWEEN 1 AND 2000
    AND summary = btrim(summary)
  )
);

CREATE TABLE remoteops.runbook_version_eligibility (
  runbook_id uuid NOT NULL,
  version integer NOT NULL,
  state text NOT NULL,
  withdrawn_at timestamptz,
  withdrawal_reason text,
  PRIMARY KEY (runbook_id, version),
  CONSTRAINT runbook_version_eligibility_version_fk
    FOREIGN KEY (runbook_id, version)
    REFERENCES remoteops.runbook_versions (runbook_id, version)
    ON DELETE RESTRICT,
  CONSTRAINT runbook_version_eligibility_state_shape CHECK (
    (state = 'active' AND withdrawn_at IS NULL AND withdrawal_reason IS NULL)
    OR
    (
      state = 'withdrawn'
      AND withdrawn_at IS NOT NULL
      AND withdrawal_reason IS NOT NULL
      AND char_length(withdrawal_reason) BETWEEN 1 AND 1024
      AND withdrawal_reason = btrim(withdrawal_reason)
    )
  )
);

ALTER TABLE remoteops.runbook_versions
  ADD CONSTRAINT runbook_versions_require_eligibility_fk
  FOREIGN KEY (runbook_id, version)
  REFERENCES remoteops.runbook_version_eligibility (runbook_id, version)
  ON DELETE RESTRICT
  DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION remoteops.reject_runbook_catalog_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'published runbook catalogue records are immutable'
    USING ERRCODE = 'P0001';
END
$$;

CREATE FUNCTION remoteops.prepare_runbook_version_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  current_version integer;
BEGIN
  PERFORM 1
  FROM remoteops.runbook_definitions
  WHERE id = NEW.runbook_id
  FOR UPDATE;

  SELECT max(version)
  INTO current_version
  FROM remoteops.runbook_versions
  WHERE runbook_id = NEW.runbook_id;

  IF current_version IS NOT NULL AND NEW.version <= current_version THEN
    RAISE EXCEPTION 'runbook version must strictly increase'
      USING ERRCODE = 'P0001';
  END IF;

  NEW.published_at := clock_timestamp();
  RETURN NEW;
END
$$;

CREATE FUNCTION remoteops.enforce_runbook_eligibility_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'active'
       OR NEW.withdrawn_at IS NOT NULL
       OR NEW.withdrawal_reason IS NOT NULL THEN
      RAISE EXCEPTION 'runbook eligibility must start active'
        USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.state <> 'active'
     OR NEW.state <> 'withdrawn'
     OR NEW.runbook_id <> OLD.runbook_id
     OR NEW.version <> OLD.version
     OR NEW.withdrawn_at IS NOT NULL
     OR NEW.withdrawal_reason IS NULL
     OR char_length(NEW.withdrawal_reason) NOT BETWEEN 1 AND 1024
     OR NEW.withdrawal_reason <> btrim(NEW.withdrawal_reason) THEN
    RAISE EXCEPTION 'runbook eligibility may only transition once from active to withdrawn'
      USING ERRCODE = 'P0001';
  END IF;

  NEW.withdrawn_at := clock_timestamp();
  RETURN NEW;
END
$$;

CREATE TRIGGER runbook_operation_registry_immutable
BEFORE UPDATE OR DELETE ON remoteops.runbook_operation_registry
FOR EACH ROW
EXECUTE FUNCTION remoteops.reject_runbook_catalog_mutation();

CREATE TRIGGER runbook_input_contract_registry_immutable
BEFORE UPDATE OR DELETE ON remoteops.runbook_input_contract_registry
FOR EACH ROW
EXECUTE FUNCTION remoteops.reject_runbook_catalog_mutation();

CREATE TRIGGER runbook_result_contract_registry_immutable
BEFORE UPDATE OR DELETE ON remoteops.runbook_result_contract_registry
FOR EACH ROW
EXECUTE FUNCTION remoteops.reject_runbook_catalog_mutation();

CREATE TRIGGER runbook_definitions_immutable
BEFORE UPDATE OR DELETE ON remoteops.runbook_definitions
FOR EACH ROW
EXECUTE FUNCTION remoteops.reject_runbook_catalog_mutation();

CREATE TRIGGER runbook_versions_prepare_insert
BEFORE INSERT ON remoteops.runbook_versions
FOR EACH ROW
EXECUTE FUNCTION remoteops.prepare_runbook_version_insert();

CREATE TRIGGER runbook_versions_immutable
BEFORE UPDATE OR DELETE ON remoteops.runbook_versions
FOR EACH ROW
EXECUTE FUNCTION remoteops.reject_runbook_catalog_mutation();

CREATE TRIGGER runbook_version_eligibility_transition
BEFORE INSERT OR UPDATE ON remoteops.runbook_version_eligibility
FOR EACH ROW
EXECUTE FUNCTION remoteops.enforce_runbook_eligibility_transition();

CREATE TRIGGER runbook_version_eligibility_delete_protected
BEFORE DELETE ON remoteops.runbook_version_eligibility
FOR EACH ROW
EXECUTE FUNCTION remoteops.reject_runbook_catalog_mutation();

REVOKE ALL ON TABLE remoteops.runbook_operation_registry FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.runbook_operation_registry FROM remoteops_runtime;
GRANT SELECT (operation_key, revision)
  ON TABLE remoteops.runbook_operation_registry TO remoteops_runtime;

REVOKE ALL ON TABLE remoteops.runbook_input_contract_registry FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.runbook_input_contract_registry FROM remoteops_runtime;
GRANT SELECT (contract_key, revision)
  ON TABLE remoteops.runbook_input_contract_registry TO remoteops_runtime;

REVOKE ALL ON TABLE remoteops.runbook_result_contract_registry FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.runbook_result_contract_registry FROM remoteops_runtime;
GRANT SELECT (contract_key, revision)
  ON TABLE remoteops.runbook_result_contract_registry TO remoteops_runtime;

REVOKE ALL ON TABLE remoteops.runbook_definitions FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.runbook_definitions FROM remoteops_runtime;
GRANT SELECT (id, runbook_key)
  ON TABLE remoteops.runbook_definitions TO remoteops_runtime;

REVOKE ALL ON TABLE remoteops.runbook_versions FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.runbook_versions FROM remoteops_runtime;
GRANT SELECT (
  runbook_id,
  version,
  schema_version,
  operation_key,
  operation_revision,
  input_contract_key,
  input_contract_revision,
  result_contract_key,
  result_contract_revision,
  title,
  summary,
  approval_required,
  published_at
) ON TABLE remoteops.runbook_versions TO remoteops_runtime;

REVOKE ALL ON TABLE remoteops.runbook_version_eligibility FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.runbook_version_eligibility FROM remoteops_runtime;
GRANT SELECT (runbook_id, version, state, withdrawn_at, withdrawal_reason)
  ON TABLE remoteops.runbook_version_eligibility TO remoteops_runtime;
