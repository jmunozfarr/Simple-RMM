CREATE TABLE remoteops.sites (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES remoteops.organizations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (organization_id, id)
);

CREATE TABLE remoteops.assets (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES remoteops.organizations (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  site_id uuid NULL,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organization_id, site_id)
    REFERENCES remoteops.sites (organization_id, id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
);

CREATE INDEX assets_organization_id_id_idx
  ON remoteops.assets (organization_id, id);

CREATE INDEX assets_organization_id_site_id_idx
  ON remoteops.assets (organization_id, site_id);

GRANT SELECT, INSERT ON TABLE remoteops.sites TO remoteops_runtime;
GRANT UPDATE (display_name) ON TABLE remoteops.sites TO remoteops_runtime;
GRANT SELECT, INSERT ON TABLE remoteops.assets TO remoteops_runtime;
GRANT UPDATE (display_name, site_id) ON TABLE remoteops.assets TO remoteops_runtime;
