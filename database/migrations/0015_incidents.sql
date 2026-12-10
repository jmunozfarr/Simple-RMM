CREATE TABLE remoteops.incidents (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  device_id uuid NULL,
  device_asset_binding_id uuid NULL,
  summary text NOT NULL,
  state text NOT NULL,
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT incidents_organization_id_fk
    FOREIGN KEY (organization_id)
    REFERENCES remoteops.organizations (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT incidents_organization_id_id_key UNIQUE (organization_id, id),
  CONSTRAINT incidents_asset_scope_fk
    FOREIGN KEY (organization_id, asset_id)
    REFERENCES remoteops.assets (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT incidents_device_scope_fk
    FOREIGN KEY (organization_id, device_id)
    REFERENCES remoteops.devices (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT incidents_binding_scope_fk
    FOREIGN KEY (organization_id, device_id, asset_id, device_asset_binding_id)
    REFERENCES remoteops.device_asset_bindings (organization_id, device_id, asset_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT incidents_created_by_user_id_fk
    FOREIGN KEY (created_by_user_id)
    REFERENCES remoteops.users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT incidents_device_context_coherence_check CHECK (
    (device_id IS NULL AND device_asset_binding_id IS NULL)
    OR (device_id IS NOT NULL AND device_asset_binding_id IS NOT NULL)
  ),
  CONSTRAINT incidents_summary_check CHECK (
    char_length(summary) BETWEEN 1 AND 1024
    AND summary = btrim(summary)
  ),
  CONSTRAINT incidents_state_check CHECK (state IN ('open', 'acknowledged', 'resolved'))
);

CREATE INDEX incidents_organization_updated_at_idx
  ON remoteops.incidents (organization_id, updated_at DESC, id);

CREATE FUNCTION remoteops.enforce_incident_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
AS $remoteops_incident_lifecycle$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'open' THEN
      RAISE EXCEPTION 'incidents must be created open';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.organization_id IS DISTINCT FROM NEW.organization_id
    OR OLD.asset_id IS DISTINCT FROM NEW.asset_id
    OR OLD.device_id IS DISTINCT FROM NEW.device_id
    OR OLD.device_asset_binding_id IS DISTINCT FROM NEW.device_asset_binding_id
    OR OLD.summary IS DISTINCT FROM NEW.summary
    OR OLD.created_by_user_id IS DISTINCT FROM NEW.created_by_user_id
    OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
    RAISE EXCEPTION 'incident identity and target fields are immutable';
  END IF;

  IF NEW.updated_at <= OLD.updated_at THEN
    RAISE EXCEPTION 'incident updates require a newer server timestamp';
  END IF;

  IF (OLD.state = 'open' AND NEW.state IN ('acknowledged', 'resolved'))
    OR (OLD.state = 'acknowledged' AND NEW.state = 'resolved') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'incident state transition is not permitted';
END;
$remoteops_incident_lifecycle$;

CREATE TRIGGER incidents_lifecycle_guard
BEFORE INSERT OR UPDATE ON remoteops.incidents
FOR EACH ROW
EXECUTE FUNCTION remoteops.enforce_incident_lifecycle();

CREATE TABLE remoteops.incident_lifecycle_audit_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  actor_user_id uuid NOT NULL,
  event_type text NOT NULL,
  from_state text NOT NULL,
  to_state text NOT NULL,
  outcome text NOT NULL,
  authorization_context text NOT NULL,
  correlation_id uuid NOT NULL,
  CONSTRAINT incident_lifecycle_audit_events_organization_id_fk
    FOREIGN KEY (organization_id)
    REFERENCES remoteops.organizations (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT incident_lifecycle_audit_events_organization_id_id_key UNIQUE (organization_id, id),
  CONSTRAINT incident_lifecycle_audit_events_incident_scope_fk
    FOREIGN KEY (organization_id, incident_id)
    REFERENCES remoteops.incidents (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT incident_lifecycle_audit_events_actor_user_id_fk
    FOREIGN KEY (actor_user_id)
    REFERENCES remoteops.users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT incident_lifecycle_audit_events_event_type_check CHECK (
    event_type = 'incident-state-transition'
  ),
  CONSTRAINT incident_lifecycle_audit_events_transition_check CHECK (
    (from_state = 'open' AND to_state IN ('acknowledged', 'resolved'))
    OR (from_state = 'acknowledged' AND to_state = 'resolved')
  ),
  CONSTRAINT incident_lifecycle_audit_events_outcome_check CHECK (outcome = 'succeeded'),
  CONSTRAINT incident_lifecycle_audit_events_authorization_context_check CHECK (
    authorization_context = 'current-organization-membership'
  )
);

CREATE INDEX incident_lifecycle_audit_events_incident_occurred_at_idx
  ON remoteops.incident_lifecycle_audit_events (organization_id, incident_id, occurred_at, id);

REVOKE ALL ON TABLE remoteops.incidents FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.incidents FROM remoteops_runtime;
GRANT INSERT (
  id,
  organization_id,
  asset_id,
  device_id,
  device_asset_binding_id,
  summary,
  state,
  created_by_user_id
) ON TABLE remoteops.incidents TO remoteops_runtime;
GRANT SELECT (
  id,
  organization_id,
  asset_id,
  device_id,
  device_asset_binding_id,
  summary,
  state,
  created_by_user_id,
  created_at,
  updated_at
) ON TABLE remoteops.incidents TO remoteops_runtime;
GRANT UPDATE (state, updated_at) ON TABLE remoteops.incidents TO remoteops_runtime;

REVOKE ALL ON TABLE remoteops.incident_lifecycle_audit_events FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.incident_lifecycle_audit_events FROM remoteops_runtime;
GRANT INSERT (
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
) ON TABLE remoteops.incident_lifecycle_audit_events TO remoteops_runtime;
GRANT SELECT (
  id,
  organization_id,
  incident_id,
  occurred_at,
  actor_user_id,
  event_type,
  from_state,
  to_state,
  outcome,
  authorization_context,
  correlation_id
) ON TABLE remoteops.incident_lifecycle_audit_events TO remoteops_runtime;
