import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import {
  createMembershipAuthorizationPolicy,
  type MembershipAuthorizationPolicy,
} from "../../src/tenant-authorization/policy.js";

interface RecordedQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

class MembershipDatabase {
  readonly queries: RecordedQuery[] = [];

  constructor(private readonly hasMembership: boolean) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.queries.push({ text, values });

    return Promise.resolve({
      command: "SELECT",
      fields: [],
      oid: 0,
      rowCount: 1,
      rows: [{ has_membership: this.hasMembership } as unknown as Row],
    });
  }
}

function authorizeForMembership(hasMembership: boolean): Promise<{
  readonly policy: MembershipAuthorizationPolicy;
  readonly database: MembershipDatabase;
}> {
  const database = new MembershipDatabase(hasMembership);
  const policy = createMembershipAuthorizationPolicy(database);

  return Promise.resolve({ database, policy });
}

describe("membership authorization policy", () => {
  it("returns scope only for an operator with a current explicit membership", async () => {
    const operatorId = "11111111-1111-4111-8111-111111111111";
    const member = await authorizeForMembership(true);
    const nonMember = await authorizeForMembership(false);

    const allowedScope = await member.policy.authorize(
      { kind: "operator", userId: operatorId },
      "site:read",
    );
    const deniedScope = await nonMember.policy.authorize(
      { kind: "operator", userId: operatorId },
      "site:read",
    );

    expect(allowedScope).toMatchObject({ principalId: operatorId });
    expect(deniedScope).toBeUndefined();
    expect(member.database.queries).toHaveLength(1);
    expect(member.database.queries[0]).toMatchObject({
      values: [operatorId, ["administrator", "operator"]],
    });
    expect(member.database.queries[0]?.text).toContain("remoteops.organization_memberships");
    expect(member.database.queries[0]?.text).toContain("WHERE user_id = $1");
    expect(member.database.queries[0]?.text).toContain("AND role = ANY($2::text[])");
  });

  it("permits each approved inventory and device-registration action through the current-membership policy", async () => {
    const operatorId = "11111111-1111-4111-8111-111111111111";
    const member = await authorizeForMembership(true);
    const approvedActions = [
      "site:read",
      "site:create",
      "site:update",
      "asset:read",
      "asset:create",
      "asset:update",
      "device-health:read",
      "device-presence:read",
      "incident:read",
      "incident:create",
      "incident:transition",
      "runbook:read",
      "device-registration:issue",
      "device-credential:revoke",
      "device-credential:authorize-recovery",
    ];

    const scopes = await Promise.all(
      approvedActions.map(async (action) =>
        member.policy.authorize({ kind: "operator", userId: operatorId }, action),
      ),
    );

    for (const scope of scopes) {
      expect(scope).toMatchObject({ principalId: operatorId });
    }
    expect(member.database.queries).toHaveLength(approvedActions.length);
  });

  it("denies unsupported actions without treating membership as global authority", async () => {
    const operatorId = "11111111-1111-4111-8111-111111111111";
    const member = await authorizeForMembership(true);

    const scope = await member.policy.authorize(
      { kind: "operator", userId: operatorId },
      "site:delete",
    );

    expect(scope).toBeUndefined();
    expect(member.database.queries).toHaveLength(0);
  });
});
