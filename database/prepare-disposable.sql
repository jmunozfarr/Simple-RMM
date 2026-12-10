\set ON_ERROR_STOP on
\set QUIET on

BEGIN;
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database()) \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO remoteops_migrator', current_database()) \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO remoteops_runtime', current_database()) \gexec
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA remoteops AUTHORIZATION remoteops_migrator;
REVOKE ALL ON SCHEMA remoteops FROM PUBLIC;
REVOKE ALL ON SCHEMA remoteops FROM remoteops_runtime;
GRANT USAGE ON SCHEMA remoteops TO remoteops_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE remoteops_migrator
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
COMMIT;
