-- ADR-0016: every organization membership carries exactly one role.
-- Existing memberships become administrators so that no member loses authority.
-- New memberships must state their role; there is deliberately no default.
ALTER TABLE remoteops.organization_memberships ADD COLUMN role text;

UPDATE remoteops.organization_memberships SET role = 'administrator';

ALTER TABLE remoteops.organization_memberships
  ALTER COLUMN role SET NOT NULL,
  ADD CONSTRAINT organization_memberships_role_check
    CHECK (role IN ('administrator', 'operator'));
