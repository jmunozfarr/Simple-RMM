CREATE TABLE remoteops.organizations (
  id uuid PRIMARY KEY,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE remoteops.users (
  id uuid PRIMARY KEY,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE remoteops.organization_memberships (
  organization_id uuid NOT NULL REFERENCES remoteops.organizations (id),
  user_id uuid NOT NULL REFERENCES remoteops.users (id),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (organization_id, user_id)
);

GRANT SELECT, INSERT ON TABLE remoteops.organizations TO remoteops_runtime;
GRANT SELECT, INSERT ON TABLE remoteops.users TO remoteops_runtime;
GRANT SELECT, INSERT ON TABLE remoteops.organization_memberships TO remoteops_runtime;
