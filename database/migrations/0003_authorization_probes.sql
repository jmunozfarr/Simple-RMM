CREATE TABLE remoteops.authorization_probes (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES remoteops.organizations (id),
  value text NOT NULL
);

CREATE INDEX authorization_probes_organization_id_id_idx
  ON remoteops.authorization_probes (organization_id, id);

GRANT SELECT, INSERT, UPDATE ON TABLE remoteops.authorization_probes TO remoteops_runtime;
