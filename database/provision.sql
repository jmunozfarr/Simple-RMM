\set ON_ERROR_STOP on
\set QUIET on
\set migrator_password `cat /run/secrets/database-migrator/password`
\set runtime_password `cat /run/secrets/database-runtime/password`

BEGIN;
SELECT pg_advisory_xact_lock(82003001);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('remoteops_migrator', 'remoteops_runtime')) THEN
    RAISE EXCEPTION 'the migrator and runtime roles already exist; provisioning refuses to rotate or replace credentials';
  END IF;
END
$$;

CREATE ROLE remoteops_migrator
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
  PASSWORD :'migrator_password';
CREATE ROLE remoteops_runtime
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
  PASSWORD :'runtime_password';

-- Login roles must not inherit PostgreSQL's cluster-wide PUBLIC CONNECT or
-- TEMPORARY grants.  The bootstrap administrator remains an owner/superuser;
-- neither login role needs these maintenance databases.
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
REVOKE ALL ON DATABASE template1 FROM PUBLIC;
REVOKE ALL ON DATABASE template0 FROM PUBLIC;
REVOKE ALL ON DATABASE remoteops FROM PUBLIC;
REVOKE ALL ON DATABASE remoteops FROM remoteops_migrator;
REVOKE ALL ON DATABASE remoteops FROM remoteops_runtime;
GRANT CONNECT ON DATABASE remoteops TO remoteops_migrator;
GRANT CONNECT ON DATABASE remoteops TO remoteops_runtime;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA remoteops AUTHORIZATION remoteops_migrator;
REVOKE ALL ON SCHEMA remoteops FROM PUBLIC;
REVOKE ALL ON SCHEMA remoteops FROM remoteops_runtime;
GRANT USAGE ON SCHEMA remoteops TO remoteops_runtime;
-- PostgreSQL otherwise grants PUBLIC EXECUTE on newly created functions.
-- Keep the neutral runtime role unable to invoke future migrator routines.
ALTER DEFAULT PRIVILEGES FOR ROLE remoteops_migrator
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER ROLE remoteops_migrator SET search_path = remoteops, pg_catalog;
ALTER ROLE remoteops_runtime SET search_path = pg_catalog;

COMMIT;

\unset migrator_password
\unset runtime_password
