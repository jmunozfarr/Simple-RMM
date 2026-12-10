DO $task007_recovery_upgrade_guard$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM remoteops.completed_registration_attempts AS attempt
    JOIN remoteops.device_registration_records AS record
      ON record.id = attempt.registration_record_id
     AND record.organization_id = attempt.organization_id
    JOIN remoteops.devices AS result_device
      ON result_device.id = attempt.resulting_device_id
     AND result_device.organization_id = attempt.organization_id
    JOIN remoteops.device_credentials AS result_credential
      ON result_credential.id = attempt.resulting_credential_id
     AND result_credential.device_id = attempt.resulting_device_id
    WHERE record.operation = 'credential-recovery'
      AND result_device.state = 'active'
      AND result_credential.state = 'active'
      AND attempt.resulting_device_id = record.target_device_id
      AND result_credential.predecessor_credential_id IS DISTINCT FROM record.predecessor_credential_id
  ) THEN
    RAISE EXCEPTION 'legacy completed registration result is incoherent with its record; operator review and correction are required'
      USING ERRCODE = '23514';
  END IF;
END
$task007_recovery_upgrade_guard$;
