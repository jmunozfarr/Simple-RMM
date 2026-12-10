import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";

const base64Url43Pattern = /^[A-Za-z0-9_-]{43}$/;
const canonicalUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const pkceVerifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;

export interface NewOperatorAuthenticationTransaction {
  readonly nonce: string;
  readonly pkceVerifier: string;
  readonly stateDigest: Buffer;
}

export interface ConsumedOperatorAuthenticationTransaction {
  readonly nonce: string;
  readonly pkceVerifier: string;
}

export interface NewOperatorSession {
  readonly authenticatedAt: Date;
  readonly issuer: string;
  readonly subject: string;
  readonly tokenDigest: Buffer;
}

interface OperatorSessionCreationRow extends QueryResultRow {
  readonly created: unknown;
}

interface OperatorSessionResolutionRow extends QueryResultRow {
  readonly user_id: unknown;
}

interface OperatorAuthenticationTransactionRow extends QueryResultRow {
  readonly nonce: unknown;
  readonly pkce_verifier: unknown;
}

function isSha256Digest(value: unknown): value is Buffer {
  return Buffer.isBuffer(value) && value.byteLength === 32;
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function isCanonicalHttpsIssuer(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048) {
    return false;
  }

  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      url.href === value
    );
  } catch {
    return false;
  }
}

function isOperatorSubject(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,255}$/.test(value);
}

export class OperatorAuthenticationRepository {
  constructor(private readonly database: SqlQueryable) {}

  async storeTransaction(transaction: NewOperatorAuthenticationTransaction): Promise<void> {
    if (
      !isSha256Digest(transaction.stateDigest) ||
      !pkceVerifierPattern.test(transaction.pkceVerifier) ||
      !base64Url43Pattern.test(transaction.nonce)
    ) {
      throw new Error("invalid operator authentication transaction");
    }

    await this.database.query(
      `WITH expired AS (
         DELETE FROM remoteops.operator_authentication_transactions
         WHERE expires_at <= statement_timestamp()
       )
       INSERT INTO remoteops.operator_authentication_transactions (
         state_digest,
         pkce_verifier,
         nonce,
         created_at,
         expires_at
       )
       VALUES ($1, $2, $3, statement_timestamp(), statement_timestamp() + interval '10 minutes')`,
      [transaction.stateDigest, transaction.pkceVerifier, transaction.nonce],
    );
  }

  async consumeTransaction(
    stateDigest: Buffer,
  ): Promise<ConsumedOperatorAuthenticationTransaction | undefined> {
    if (!isSha256Digest(stateDigest)) {
      throw new Error("invalid operator authentication transaction");
    }

    const result = await this.database.query<OperatorAuthenticationTransactionRow>(
      `WITH consumed AS (
         DELETE FROM remoteops.operator_authentication_transactions
         WHERE state_digest = $1
         RETURNING pkce_verifier, nonce, expires_at
       )
       SELECT pkce_verifier, nonce
       FROM consumed
       WHERE expires_at > statement_timestamp()`,
      [stateDigest],
    );

    if (result.rows.length === 0) {
      return undefined;
    }
    if (result.rows.length !== 1) {
      throw new Error("operator authentication transaction query returned an invalid result");
    }

    const row = result.rows[0];
    if (
      row === undefined ||
      typeof row.pkce_verifier !== "string" ||
      !pkceVerifierPattern.test(row.pkce_verifier) ||
      typeof row.nonce !== "string" ||
      !base64Url43Pattern.test(row.nonce)
    ) {
      throw new Error("operator authentication transaction query returned an invalid row");
    }

    return {
      nonce: row.nonce,
      pkceVerifier: row.pkce_verifier,
    };
  }

  async createSession(session: NewOperatorSession): Promise<boolean> {
    if (
      !isSha256Digest(session.tokenDigest) ||
      !isCanonicalHttpsIssuer(session.issuer) ||
      !isOperatorSubject(session.subject) ||
      !isValidDate(session.authenticatedAt)
    ) {
      throw new Error("invalid operator authentication session");
    }

    const result = await this.database.query<OperatorSessionCreationRow>(
      `WITH expired AS (
         DELETE FROM remoteops.operator_sessions
         WHERE expires_at <= statement_timestamp()
       ),
       configured_identity AS (
         SELECT issuer, subject
         FROM remoteops.operator_identities
         WHERE issuer = $2
           AND subject = $3
       )
       INSERT INTO remoteops.operator_sessions (
         token_digest,
         issuer,
         subject,
         authenticated_at,
         created_at,
         expires_at
       )
       SELECT $1,
              configured_identity.issuer,
              configured_identity.subject,
              $4,
              statement_timestamp(),
              statement_timestamp() + interval '8 hours'
       FROM configured_identity
       RETURNING true AS created`,
      [session.tokenDigest, session.issuer, session.subject, session.authenticatedAt],
    );

    if (result.rows.length === 0) {
      return false;
    }
    if (result.rows.length !== 1 || result.rows[0]?.created !== true) {
      throw new Error("operator authentication session query returned an invalid result");
    }
    return true;
  }

  async resolveSession(tokenDigest: Buffer): Promise<string | undefined> {
    if (!isSha256Digest(tokenDigest)) {
      throw new Error("invalid operator authentication session");
    }

    const result = await this.database.query<OperatorSessionResolutionRow>(
      `WITH active AS MATERIALIZED (
         SELECT identity.user_id
         FROM remoteops.operator_sessions AS session
         JOIN remoteops.operator_identities AS identity
           ON identity.issuer = session.issuer
          AND identity.subject = session.subject
         WHERE session.token_digest = $1
           AND session.expires_at > statement_timestamp()
       ),
       discarded AS (
         DELETE FROM remoteops.operator_sessions
         WHERE token_digest = $1
           AND NOT EXISTS (SELECT 1 FROM active)
       )
       SELECT user_id
       FROM active`,
      [tokenDigest],
    );

    if (result.rows.length === 0) {
      return undefined;
    }
    const userId = result.rows[0]?.user_id;
    if (
      result.rows.length !== 1 ||
      typeof userId !== "string" ||
      !canonicalUuidPattern.test(userId)
    ) {
      throw new Error("operator authentication session query returned an invalid row");
    }
    return userId;
  }

  async revokeSession(tokenDigest: Buffer): Promise<void> {
    if (!isSha256Digest(tokenDigest)) {
      throw new Error("invalid operator authentication session");
    }

    await this.database.query(
      `DELETE FROM remoteops.operator_sessions
       WHERE token_digest = $1`,
      [tokenDigest],
    );
  }
}
