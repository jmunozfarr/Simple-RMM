DO $task007_upgrade_preflight$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM remoteops.device_registration_records AS record
    LEFT JOIN remoteops.completed_registration_attempts AS attempt
      ON attempt.organization_id = record.organization_id
     AND attempt.registration_record_id = record.id
    WHERE record.consumed_at IS NOT NULL
    GROUP BY record.id
    HAVING count(attempt.id) <> 1
  ) THEN
    RAISE EXCEPTION 'legacy consumed registration record has no completed attempt; operator review and correction are required'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM remoteops.completed_registration_attempts AS attempt
    JOIN remoteops.device_registration_records AS record
      ON record.id = attempt.registration_record_id
     AND record.organization_id = attempt.organization_id
    WHERE record.consumed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'legacy completed registration attempt references an unconsumed registration record; operator review and correction are required'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM remoteops.completed_registration_attempts AS attempt
    JOIN remoteops.device_registration_records AS record
      ON record.id = attempt.registration_record_id
     AND record.organization_id = attempt.organization_id
    LEFT JOIN remoteops.devices AS result_device
      ON result_device.id = attempt.resulting_device_id
     AND result_device.organization_id = attempt.organization_id
    LEFT JOIN remoteops.device_credentials AS result_credential
      ON result_credential.id = attempt.resulting_credential_id
     AND result_credential.device_id = attempt.resulting_device_id
    LEFT JOIN remoteops.device_asset_bindings AS binding
      ON binding.organization_id = record.organization_id
     AND binding.device_id = attempt.resulting_device_id
     AND binding.asset_id = record.intended_asset_id
     AND binding.ended_at IS NULL
    LEFT JOIN remoteops.device_credentials AS predecessor
      ON predecessor.id = record.predecessor_credential_id
     AND predecessor.device_id = record.target_device_id
    WHERE result_device.id IS NULL
       OR result_device.state <> 'active'
       OR result_credential.id IS NULL
       OR result_credential.state <> 'active'
       OR binding.id IS NULL
       OR (
         record.operation = 'initial-device-enrollment'
         AND result_credential.predecessor_credential_id IS NOT NULL
       )
       OR (
         record.operation = 'credential-recovery'
         AND (
           attempt.resulting_device_id <> record.target_device_id
           OR result_credential.predecessor_credential_id <> record.predecessor_credential_id
           OR predecessor.id IS NULL
           OR predecessor.state <> 'revoked'
         )
       )
  ) THEN
    RAISE EXCEPTION 'legacy completed registration result is incoherent with its record; operator review and correction are required'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM remoteops.device_credentials AS credential
    WHERE credential.state = 'revoked'
      AND credential.predecessor_credential_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'legacy revoked successor credential has a predecessor; operator review and reissue are required'
      USING ERRCODE = '23514';
  END IF;
END
$task007_upgrade_preflight$;

ALTER TABLE remoteops.device_lifecycle_audit_events
  ADD CONSTRAINT device_audit_completion_outcome_check CHECK (
    event_type NOT IN ('initial-enrollment-completed', 'idempotent-recovery-confirmed')
    OR (outcome = 'succeeded' AND reason_code = 'none')
  );
