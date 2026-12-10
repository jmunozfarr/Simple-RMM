CREATE FUNCTION remoteops.contract_accept_begin_atomic_probe()
RETURNS integer
LANGUAGE sql
BEGIN ATOMIC
  SELECT 1;
END;
