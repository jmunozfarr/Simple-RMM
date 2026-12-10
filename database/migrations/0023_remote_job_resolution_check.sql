-- ADR-0025: migration 0022's resolution check accepted a resolved job with a
-- NULL resolution. A CHECK constraint passes when its expression is NULL, and
-- `NULL IN (...)` is NULL. The resolved branch now requires a value. The
-- privileged test that found this, before 0022 left the development PC, keeps
-- it covered. No row changes: the runtime always writes one of the three values,
-- and adding the constraint validates every existing row.
ALTER TABLE remoteops.remote_jobs
  DROP CONSTRAINT remote_jobs_resolution_check,
  ADD CONSTRAINT remote_jobs_resolution_check CHECK (
    (
      state = 'resolved'
      AND resolution IS NOT NULL
      AND resolution IN ('effect-applied', 'effect-not-applied', 'unverified')
      AND resolution_reason IS NOT NULL
      AND resolved_by_user_id IS NOT NULL
      AND resolved_at IS NOT NULL
    )
    OR (
      state <> 'resolved'
      AND resolution IS NULL
      AND resolution_reason IS NULL
      AND resolved_by_user_id IS NULL
      AND resolved_at IS NULL
    )
  );
