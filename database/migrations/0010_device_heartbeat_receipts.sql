ALTER TABLE remoteops.device_asset_bindings
  ADD CONSTRAINT device_asset_bindings_organization_device_asset_id_key
  UNIQUE (organization_id, device_id, asset_id, id);

CREATE TABLE remoteops.device_heartbeat_receipts (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  device_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  device_asset_binding_id uuid NOT NULL,
  credential_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT device_heartbeat_receipts_organization_id_fk
    FOREIGN KEY (organization_id)
    REFERENCES remoteops.organizations (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_heartbeat_receipts_device_scope_fk
    FOREIGN KEY (organization_id, device_id)
    REFERENCES remoteops.devices (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_heartbeat_receipts_asset_scope_fk
    FOREIGN KEY (organization_id, asset_id)
    REFERENCES remoteops.assets (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_heartbeat_receipts_credential_scope_fk
    FOREIGN KEY (device_id, credential_id)
    REFERENCES remoteops.device_credentials (device_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT device_heartbeat_receipts_binding_scope_fk
    FOREIGN KEY (organization_id, device_id, asset_id, device_asset_binding_id)
    REFERENCES remoteops.device_asset_bindings (organization_id, device_id, asset_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
);

CREATE INDEX device_heartbeat_receipts_organization_device_received_at_idx
  ON remoteops.device_heartbeat_receipts (organization_id, device_id, received_at DESC);

CREATE FUNCTION remoteops.lock_active_heartbeat_context(
  expected_organization_id uuid,
  expected_device_id uuid,
  expected_asset_id uuid,
  expected_binding_id uuid,
  expected_credential_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $lock_active_heartbeat_context$
BEGIN
  PERFORM 1
  FROM remoteops.devices AS device
  WHERE device.organization_id = expected_organization_id
    AND device.id = expected_device_id
    AND device.state = 'active'
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM remoteops.assets AS asset
  WHERE asset.organization_id = expected_organization_id
    AND asset.id = expected_asset_id
    AND asset.is_active
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM remoteops.device_asset_bindings AS binding
  WHERE binding.organization_id = expected_organization_id
    AND binding.device_id = expected_device_id
    AND binding.asset_id = expected_asset_id
    AND binding.id = expected_binding_id
    AND binding.ended_at IS NULL
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM remoteops.device_credentials AS credential
  WHERE credential.device_id = expected_device_id
    AND credential.id = expected_credential_id
    AND credential.state = 'active'
  FOR SHARE;

  RETURN FOUND;
END;
$lock_active_heartbeat_context$;

REVOKE ALL ON FUNCTION remoteops.lock_active_heartbeat_context(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION remoteops.lock_active_heartbeat_context(uuid, uuid, uuid, uuid, uuid) TO remoteops_runtime;

REVOKE ALL ON TABLE remoteops.device_heartbeat_receipts FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.device_heartbeat_receipts FROM remoteops_runtime;
GRANT INSERT (
  id,
  organization_id,
  device_id,
  asset_id,
  device_asset_binding_id,
  credential_id
) ON TABLE remoteops.device_heartbeat_receipts TO remoteops_runtime;
