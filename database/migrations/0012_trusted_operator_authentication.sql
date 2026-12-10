CREATE TABLE remoteops.operator_identities (
  issuer text NOT NULL,
  subject text NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT operator_identities_pk PRIMARY KEY (issuer, subject),
  CONSTRAINT operator_identities_user_id_key UNIQUE (user_id),
  CONSTRAINT operator_identities_issuer_check CHECK (
    octet_length(issuer) BETWEEN 9 AND 2048
    AND issuer LIKE 'https://%'
    AND issuer = btrim(issuer)
    AND issuer !~ '[[:cntrl:][:space:]]'
  ),
  CONSTRAINT operator_identities_subject_check CHECK (
    octet_length(subject) BETWEEN 1 AND 255
    AND subject = btrim(subject)
    AND subject !~ '[[:cntrl:][:space:]]'
  ),
  CONSTRAINT operator_identities_user_id_fk
    FOREIGN KEY (user_id)
    REFERENCES remoteops.users (id)
    ON DELETE CASCADE
    ON UPDATE RESTRICT
);

CREATE TABLE remoteops.operator_authentication_transactions (
  state_digest bytea NOT NULL,
  pkce_verifier text NOT NULL,
  nonce text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  CONSTRAINT operator_authentication_transactions_pk PRIMARY KEY (state_digest),
  CONSTRAINT operator_authentication_transactions_state_digest_check
    CHECK (octet_length(state_digest) = 32),
  CONSTRAINT operator_authentication_transactions_pkce_verifier_check
    CHECK (pkce_verifier ~ '^[A-Za-z0-9._~-]{43,128}$'),
  CONSTRAINT operator_authentication_transactions_nonce_check
    CHECK (nonce ~ '^[A-Za-z0-9_-]{43}$'),
  CONSTRAINT operator_authentication_transactions_lifetime_check CHECK (
    expires_at > created_at
    AND expires_at <= created_at + interval '10 minutes'
  )
);

CREATE INDEX operator_authentication_transactions_expires_at_idx
  ON remoteops.operator_authentication_transactions (expires_at);

CREATE TABLE remoteops.operator_sessions (
  token_digest bytea NOT NULL,
  issuer text NOT NULL,
  subject text NOT NULL,
  authenticated_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  CONSTRAINT operator_sessions_pk PRIMARY KEY (token_digest),
  CONSTRAINT operator_sessions_token_digest_check
    CHECK (octet_length(token_digest) = 32),
  CONSTRAINT operator_sessions_identity_fk
    FOREIGN KEY (issuer, subject)
    REFERENCES remoteops.operator_identities (issuer, subject)
    ON DELETE CASCADE
    ON UPDATE RESTRICT,
  CONSTRAINT operator_sessions_authentication_freshness_check CHECK (
    authenticated_at >= created_at - interval '5 minutes'
    AND authenticated_at <= created_at + interval '1 minute'
  ),
  CONSTRAINT operator_sessions_lifetime_check CHECK (
    expires_at > created_at
    AND expires_at <= created_at + interval '8 hours'
  )
);

CREATE INDEX operator_sessions_identity_idx
  ON remoteops.operator_sessions (issuer, subject);

CREATE INDEX operator_sessions_expires_at_idx
  ON remoteops.operator_sessions (expires_at);

REVOKE ALL ON TABLE remoteops.operator_identities FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.operator_identities FROM remoteops_runtime;
GRANT SELECT (
  issuer,
  subject,
  user_id
) ON TABLE remoteops.operator_identities TO remoteops_runtime;

REVOKE ALL ON TABLE remoteops.operator_authentication_transactions FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.operator_authentication_transactions FROM remoteops_runtime;
GRANT SELECT (
  state_digest,
  pkce_verifier,
  nonce,
  created_at,
  expires_at
) ON TABLE remoteops.operator_authentication_transactions TO remoteops_runtime;
GRANT INSERT (
  state_digest,
  pkce_verifier,
  nonce,
  created_at,
  expires_at
) ON TABLE remoteops.operator_authentication_transactions TO remoteops_runtime;
GRANT DELETE ON TABLE remoteops.operator_authentication_transactions TO remoteops_runtime;

REVOKE ALL ON TABLE remoteops.operator_sessions FROM PUBLIC;
REVOKE ALL ON TABLE remoteops.operator_sessions FROM remoteops_runtime;
GRANT SELECT (
  token_digest,
  issuer,
  subject,
  authenticated_at,
  created_at,
  expires_at
) ON TABLE remoteops.operator_sessions TO remoteops_runtime;
GRANT INSERT (
  token_digest,
  issuer,
  subject,
  authenticated_at,
  created_at,
  expires_at
) ON TABLE remoteops.operator_sessions TO remoteops_runtime;
GRANT DELETE ON TABLE remoteops.operator_sessions TO remoteops_runtime;
