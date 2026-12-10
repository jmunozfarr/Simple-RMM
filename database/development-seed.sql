-- Synthetic development seed data (ADR-011). Applied by `./scripts/database seed`
-- through the migrator client against the local database only.
--
-- Idempotent: every row has a fixed identifier and `ON CONFLICT DO NOTHING`, so
-- re-running creates whatever is missing and never changes existing rows.
-- It contains no credentials, devices or real identities.
--
-- Organizations:
--   Acme Field Services    5eed0000-0000-4000-8000-0000000000a1
--   Borealis Maintenance   5eed0000-0000-4000-8000-0000000000b1
-- Users and roles:
--   Ana Admin       administrator in Acme
--   Oscar Operator  operator in Acme
--   Morgan Mixed    administrator in Acme, operator in Borealis
--   Bea Borealis    administrator in Borealis
BEGIN;

INSERT INTO remoteops.organizations (id, display_name) VALUES
  ('5eed0000-0000-4000-8000-0000000000a1', 'Acme Field Services'),
  ('5eed0000-0000-4000-8000-0000000000b1', 'Borealis Maintenance')
ON CONFLICT (id) DO NOTHING;

INSERT INTO remoteops.users (id, display_name) VALUES
  ('5eed0000-0000-4000-8000-000000000101', 'Ana Admin'),
  ('5eed0000-0000-4000-8000-000000000102', 'Oscar Operator'),
  ('5eed0000-0000-4000-8000-000000000103', 'Morgan Mixed'),
  ('5eed0000-0000-4000-8000-000000000104', 'Bea Borealis')
ON CONFLICT (id) DO NOTHING;

INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES
  ('5eed0000-0000-4000-8000-0000000000a1', '5eed0000-0000-4000-8000-000000000101', 'administrator'),
  ('5eed0000-0000-4000-8000-0000000000a1', '5eed0000-0000-4000-8000-000000000102', 'operator'),
  ('5eed0000-0000-4000-8000-0000000000a1', '5eed0000-0000-4000-8000-000000000103', 'administrator'),
  ('5eed0000-0000-4000-8000-0000000000b1', '5eed0000-0000-4000-8000-000000000103', 'operator'),
  ('5eed0000-0000-4000-8000-0000000000b1', '5eed0000-0000-4000-8000-000000000104', 'administrator')
ON CONFLICT (organization_id, user_id) DO NOTHING;

INSERT INTO remoteops.sites (id, organization_id, display_name) VALUES
  ('5eed0000-0000-4000-8000-00000000a201', '5eed0000-0000-4000-8000-0000000000a1', 'Barcelona depot'),
  ('5eed0000-0000-4000-8000-00000000a202', '5eed0000-0000-4000-8000-0000000000a1', 'Madrid warehouse'),
  ('5eed0000-0000-4000-8000-00000000b201', '5eed0000-0000-4000-8000-0000000000b1', 'Oslo plant')
ON CONFLICT (id) DO NOTHING;

INSERT INTO remoteops.assets (id, organization_id, site_id, display_name) VALUES
  ('5eed0000-0000-4000-8000-00000000a301', '5eed0000-0000-4000-8000-0000000000a1',
   '5eed0000-0000-4000-8000-00000000a201', 'Boiler room controller'),
  ('5eed0000-0000-4000-8000-00000000a302', '5eed0000-0000-4000-8000-0000000000a1',
   '5eed0000-0000-4000-8000-00000000a202', 'Cold storage unit'),
  ('5eed0000-0000-4000-8000-00000000b301', '5eed0000-0000-4000-8000-0000000000b1',
   '5eed0000-0000-4000-8000-00000000b201', 'Pump station 3')
ON CONFLICT (id) DO NOTHING;

COMMIT;
