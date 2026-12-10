CREATE TABLE remoteops.device_health_snapshots (
  device_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  device_asset_binding_id uuid NOT NULL,
  schema_version smallint NOT NULL,
  service_state text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT device_health_snapshots_organization_id_fk
    FOREIGN KEY (organization_id)
    REFERENCES remoteops.organizations (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_health_snapshots_organization_device_key
    UNIQUE (organization_id, device_id),
  CONSTRAINT device_health_snapshots_device_scope_fk
    FOREIGN KEY (organization_id, device_id)
    REFERENCES remoteops.devices (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_health_snapshots_asset_scope_fk
    FOREIGN KEY (organization_id, asset_id)
    REFERENCES remoteops.assets (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_health_snapshots_binding_scope_fk
    FOREIGN KEY (organization_id, device_id, asset_id, device_asset_binding_id)
    REFERENCES remoteops.device_asset_bindings (organization_id, device_id, asset_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_health_snapshots_schema_version_check
    CHECK (schema_version = 1),
  CONSTRAINT device_health_snapshots_service_state_check
    CHECK (service_state IN ('healthy', 'degraded', 'unhealthy'))
);

REVOKE ALL ON TABLE remoteops.device_health_snapshots FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.device_health_snapshots FROM remoteops_runtime;
GRANT INSERT (
  organization_id,
  device_id,
  asset_id,
  device_asset_binding_id,
  schema_version,
  service_state
) ON TABLE remoteops.device_health_snapshots TO remoteops_runtime;
GRANT UPDATE (
  asset_id,
  device_asset_binding_id,
  schema_version,
  service_state,
  received_at
) ON TABLE remoteops.device_health_snapshots TO remoteops_runtime;
GRANT SELECT (
  organization_id,
  device_id,
  asset_id,
  device_asset_binding_id,
  schema_version,
  service_state,
  received_at
) ON TABLE remoteops.device_health_snapshots TO remoteops_runtime;
