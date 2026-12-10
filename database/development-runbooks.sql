-- Synthetic runbook catalogue entries for local development and the remote-job
-- integration tests (ADR-005). `./scripts/database seed` applies this file
-- through the migrator client to the local database only. It is never a
-- migration: the production catalogue stays empty (ADR-005). No adapter exists
-- for the `development-` operation, so nothing can run these runbooks.
--
-- Idempotent. Catalogue rows are immutable, and the version insert trigger
-- rejects a repeated version even under ON CONFLICT, so versions and their
-- eligibility are inserted only when missing.
--
--   development-collect-diagnostics  5eed0000-0000-4000-8000-00000000c001  v1, no approval
--   development-restart-service      5eed0000-0000-4000-8000-00000000c002  v1, approval required
BEGIN;

INSERT INTO remoteops.runbook_operation_registry (operation_key, revision)
VALUES ('development-simulated-operation', 1)
ON CONFLICT DO NOTHING;

INSERT INTO remoteops.runbook_input_contract_registry (contract_key, revision)
VALUES ('development-no-input', 1)
ON CONFLICT DO NOTHING;

INSERT INTO remoteops.runbook_result_contract_registry (contract_key, revision)
VALUES ('development-simulated-result', 1)
ON CONFLICT DO NOTHING;

INSERT INTO remoteops.runbook_definitions (id, runbook_key) VALUES
  ('5eed0000-0000-4000-8000-00000000c001', 'development-collect-diagnostics'),
  ('5eed0000-0000-4000-8000-00000000c002', 'development-restart-service')
ON CONFLICT DO NOTHING;

INSERT INTO remoteops.runbook_versions (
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
  approval_required
)
SELECT runbook.id,
       1,
       1,
       'development-simulated-operation',
       1,
       'development-no-input',
       1,
       'development-simulated-result',
       1,
       runbook.title,
       runbook.summary,
       runbook.approval_required
FROM (VALUES
  (
    '5eed0000-0000-4000-8000-00000000c001'::uuid,
    'Collect diagnostics (development)',
    'Synthetic development runbook without approval. It has no adapter and never runs.',
    false
  ),
  (
    '5eed0000-0000-4000-8000-00000000c002'::uuid,
    'Restart service (development)',
    'Synthetic development runbook that requires approval. It has no adapter and never runs.',
    true
  )
) AS runbook (id, title, summary, approval_required)
WHERE NOT EXISTS (
  SELECT 1
  FROM remoteops.runbook_versions AS existing
  WHERE existing.runbook_id = runbook.id
    AND existing.version = 1
);

INSERT INTO remoteops.runbook_version_eligibility (runbook_id, version, state)
SELECT runbook.id, 1, 'active'
FROM (VALUES
  ('5eed0000-0000-4000-8000-00000000c001'::uuid),
  ('5eed0000-0000-4000-8000-00000000c002'::uuid)
) AS runbook (id)
WHERE NOT EXISTS (
  SELECT 1
  FROM remoteops.runbook_version_eligibility AS existing
  WHERE existing.runbook_id = runbook.id
    AND existing.version = 1
);

COMMIT;
