\set ON_ERROR_STOP on
\set QUIET on

BEGIN;
SELECT pg_advisory_xact_lock(82003001);
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
REVOKE ALL ON DATABASE template1 FROM PUBLIC;
REVOKE ALL ON DATABASE template0 FROM PUBLIC;
REVOKE ALL ON DATABASE remoteops FROM PUBLIC;
REVOKE ALL ON DATABASE remoteops FROM remoteops_migrator;
REVOKE ALL ON DATABASE remoteops FROM remoteops_runtime;
GRANT CONNECT ON DATABASE remoteops TO remoteops_migrator;
GRANT CONNECT ON DATABASE remoteops TO remoteops_runtime;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA remoteops FROM PUBLIC;
REVOKE ALL ON SCHEMA remoteops FROM remoteops_runtime;
GRANT USAGE ON SCHEMA remoteops TO remoteops_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE remoteops_migrator
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER ROLE remoteops_migrator SET search_path = remoteops, pg_catalog;
ALTER ROLE remoteops_runtime SET search_path = pg_catalog;
COMMIT;
