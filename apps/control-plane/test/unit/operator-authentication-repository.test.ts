import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import { OperatorAuthenticationRepository } from "../../src/operator-authentication/repository.js";

interface RecordedQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

class RecordingDatabase {
  readonly queries: RecordedQuery[] = [];

  constructor(private readonly queuedRows: QueryResultRow[][] = []) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.queries.push({ text, values });
    const rows = this.queuedRows.shift() ?? [];
    return Promise.resolve({
      command: "QUERY",
      fields: [],
      oid: 0,
      rowCount: rows.length,
      rows: rows as Row[],
    });
  }
}

describe("operator authentication repository", () => {
  it("stores a digest-only one-time authentication transaction with database-clock expiry", async () => {
    const database = new RecordingDatabase();
    const repository = new OperatorAuthenticationRepository(database);
    const stateDigest = Buffer.alloc(32, 0x11);

    await repository.storeTransaction({
      nonce: "B".repeat(43),
      pkceVerifier: "A".repeat(43),
      stateDigest,
    });

    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([stateDigest, "A".repeat(43), "B".repeat(43)]);
    expect(database.queries[0]?.text).toContain(
      "DELETE FROM remoteops.operator_authentication_transactions",
    );
    expect(database.queries[0]?.text).toContain(
      "INSERT INTO remoteops.operator_authentication_transactions",
    );
    expect(database.queries[0]?.text).toContain("interval '10 minutes'");
    expect(database.queries[0]?.text).not.toContain(stateDigest.toString("hex"));
  });

  it("atomically deletes a matching transaction while returning only unexpired material", async () => {
    const database = new RecordingDatabase([
      [{ nonce: "B".repeat(43), pkce_verifier: "A".repeat(43) }],
    ]);
    const repository = new OperatorAuthenticationRepository(database);
    const stateDigest = Buffer.alloc(32, 0x22);

    await expect(repository.consumeTransaction(stateDigest)).resolves.toEqual({
      nonce: "B".repeat(43),
      pkceVerifier: "A".repeat(43),
    });

    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([stateDigest]);
    expect(database.queries[0]?.text).toContain(
      "DELETE FROM remoteops.operator_authentication_transactions",
    );
    expect(database.queries[0]?.text).toContain("WITH consumed AS");
    expect(database.queries[0]?.text).toContain("WHERE state_digest = $1");
    expect(database.queries[0]?.text).toContain("RETURNING pkce_verifier, nonce, expires_at");
    expect(database.queries[0]?.text).toContain("FROM consumed");
    expect(database.queries[0]?.text).toContain("expires_at > statement_timestamp()");
    expect(database.queries[0]?.text).not.toContain(
      "state_digest = $1\n         AND expires_at > statement_timestamp()",
    );
    expect(database.queries[0]?.text).toContain("RETURNING pkce_verifier, nonce");
    expect(database.queries[0]?.text).not.toContain(stateDigest.toString("hex"));
  });

  it("creates an eight-hour session only from an exact pre-provisioned identity", async () => {
    const database = new RecordingDatabase([[{ created: true }]]);
    const repository = new OperatorAuthenticationRepository(database);
    const tokenDigest = Buffer.alloc(32, 0x33);
    const authenticatedAt = new Date("2026-08-05T13:00:00.000Z");

    await expect(
      repository.createSession({
        authenticatedAt,
        issuer: "https://identity.example.test/tenant",
        subject: "operator-subject",
        tokenDigest,
      }),
    ).resolves.toBe(true);

    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([
      tokenDigest,
      "https://identity.example.test/tenant",
      "operator-subject",
      authenticatedAt,
    ]);
    expect(database.queries[0]?.text).toContain("FROM remoteops.operator_identities");
    expect(database.queries[0]?.text).toContain("issuer = $2");
    expect(database.queries[0]?.text).toContain("subject = $3");
    expect(database.queries[0]?.text).toContain("INSERT INTO remoteops.operator_sessions");
    expect(database.queries[0]?.text).toContain("interval '8 hours'");
    expect(database.queries[0]?.text).not.toContain("INSERT INTO remoteops.users");
    expect(database.queries[0]?.text).not.toContain("organization_memberships");
  });

  it("resolves a live digest through the current identity mapping and revokes it by digest", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const database = new RecordingDatabase([[{ user_id: userId }], []]);
    const repository = new OperatorAuthenticationRepository(database);
    const tokenDigest = Buffer.alloc(32, 0x44);

    await expect(repository.resolveSession(tokenDigest)).resolves.toBe(userId);
    await expect(repository.revokeSession(tokenDigest)).resolves.toBeUndefined();

    expect(database.queries).toHaveLength(2);
    expect(database.queries[0]?.values).toEqual([tokenDigest]);
    expect(database.queries[0]?.text).toContain("FROM remoteops.operator_sessions AS session");
    expect(database.queries[0]?.text).toContain("JOIN remoteops.operator_identities AS identity");
    expect(database.queries[0]?.text).toContain("expires_at > statement_timestamp()");
    expect(database.queries[0]?.text).toContain("DELETE FROM remoteops.operator_sessions");
    expect(database.queries[1]?.values).toEqual([tokenDigest]);
    expect(database.queries[1]?.text).toContain("DELETE FROM remoteops.operator_sessions");
    expect(database.queries[1]?.text).not.toContain(tokenDigest.toString("hex"));
  });
});
