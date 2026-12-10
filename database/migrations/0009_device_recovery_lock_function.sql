CREATE FUNCTION remoteops.lock_active_device_binding(
  expected_organization_id uuid,
  expected_device_id uuid,
  expected_asset_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $lock_active_device_binding$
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
  FROM remoteops.device_asset_bindings AS binding
  WHERE binding.organization_id = expected_organization_id
    AND binding.device_id = expected_device_id
    AND binding.asset_id = expected_asset_id
    AND binding.ended_at IS NULL
  FOR SHARE;

  RETURN FOUND;
END;
$lock_active_device_binding$;

REVOKE ALL ON FUNCTION remoteops.lock_active_device_binding(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION remoteops.lock_active_device_binding(uuid, uuid, uuid) TO remoteops_runtime;
