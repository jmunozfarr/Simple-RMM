CREATE TABLE remoteops.contract_copy_probe (line text);
COPY remoteops.contract_copy_probe FROM STDIN;
$h$
\.
COMMIT;
SELECT 1 AS close$h$;
