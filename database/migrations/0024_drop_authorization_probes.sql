-- Migration 0003 created this table for the first tenant-isolation tests, before
-- sites and assets existed. Nothing created rows in it but tests that rolled
-- back, and no other object refers to it. Its routes and the two
-- `authorization-probe` actions go with it, and their tests now use sites.
DROP TABLE remoteops.authorization_probes;
