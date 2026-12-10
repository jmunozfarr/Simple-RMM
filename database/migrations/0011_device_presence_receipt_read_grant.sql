GRANT SELECT (
  organization_id,
  device_id,
  received_at
) ON TABLE remoteops.device_heartbeat_receipts TO remoteops_runtime;
