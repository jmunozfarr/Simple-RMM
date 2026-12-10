-- ADR-0023 (TASK-018, Q1 a): the device and incident lifecycle audit tables
-- refuse UPDATE, DELETE and TRUNCATE for every role, as the remote job audit
-- history and results have since migration 0020. Every audit table now has the
-- same guards.
--
-- The guards stop ordinary application paths and mistakes. The table owner can
-- still disable or drop them, and a superuser can do anything, so this is not
-- append-only enforcement, tamper evidence or retention (ADR-0023).
--
-- No grant, column or row changes: the runtime keeps only INSERT and SELECT on
-- both tables, and existing rows are kept as they are.

CREATE FUNCTION remoteops.reject_audit_event_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'audit events cannot be changed or deleted'
    USING ERRCODE = 'P0001';
END
$$;

CREATE TRIGGER device_lifecycle_audit_events_immutable
BEFORE UPDATE OR DELETE ON remoteops.device_lifecycle_audit_events
FOR EACH ROW
EXECUTE FUNCTION remoteops.reject_audit_event_change();

CREATE TRIGGER device_lifecycle_audit_events_truncate_protected
BEFORE TRUNCATE ON remoteops.device_lifecycle_audit_events
FOR EACH STATEMENT
EXECUTE FUNCTION remoteops.reject_audit_event_change();

CREATE TRIGGER incident_lifecycle_audit_events_immutable
BEFORE UPDATE OR DELETE ON remoteops.incident_lifecycle_audit_events
FOR EACH ROW
EXECUTE FUNCTION remoteops.reject_audit_event_change();

CREATE TRIGGER incident_lifecycle_audit_events_truncate_protected
BEFORE TRUNCATE ON remoteops.incident_lifecycle_audit_events
FOR EACH STATEMENT
EXECUTE FUNCTION remoteops.reject_audit_event_change();
