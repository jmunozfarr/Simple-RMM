import { randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";
import { SiteRepository } from "../../src/inventory/site-repository.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";

const organizationAId = randomUUID();
const organizationBId = randomUUID();
const mixedRoleUserId = randomUUID();
const operatorOnlyUserId = randomUUID();
const roots = {
  memberships: [
    { organizationId: organizationAId, role: "administrator" as const, userId: mixedRoleUserId },
    { organizationId: organizationBId, role: "operator" as const, userId: mixedRoleUserId },
    { organizationId: organizationAId, role: "operator" as const, userId: operatorOnlyUserId },
  ],
  organizations: [
    { displayName: "Role test organization A", id: organizationAId },
    { displayName: "Role test organization B", id: organizationBId },
  ],
  users: [
    { displayName: "Administrator in A, operator in B", id: mixedRoleUserId },
    { displayName: "Operator in A", id: operatorOnlyUserId },
  ],
};

describe("organization membership roles with runtime-role SQL", () => {
  let pool: Pool;

  beforeAll(async () => {
    await provisionFixtureRoots(roots);
    pool = createRuntimePool();
  });

  afterAll(async () => {
    await pool?.end();
    await removeFixtureRoots(roots);
  });

  it("applies a role only in the organization where it is held", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const policy = createMembershipAuthorizationPolicy(client);
      const sites = new SiteRepository(client);
      const mixed = { kind: "operator" as const, userId: mixedRoleUserId };

      const createScope = await policy.authorize(mixed, "site:create");
      expect(createScope?.allowedRoles).toEqual(["administrator"]);
      if (createScope === undefined) {
        throw new Error("expected an administrator scope");
      }

      const siteInA = await sites.create(createScope, {
        displayName: "Created by administrator",
        organizationId: organizationAId,
      });
      expect(siteInA?.organizationId).toBe(organizationAId);
      await expect(
        sites.create(createScope, {
          displayName: "Must not be created by an operator",
          organizationId: organizationBId,
        }),
      ).resolves.toBeUndefined();

      const siteInBId = randomUUID();
      await client.query(
        "INSERT INTO remoteops.sites (id, organization_id, display_name) VALUES ($1, $2, $3)",
        [siteInBId, organizationBId, "Existing site in B"],
      );

      const updateScope = await policy.authorize(mixed, "site:update");
      if (updateScope === undefined || siteInA === undefined) {
        throw new Error("expected an update scope and a site in A");
      }
      await expect(
        sites.updateDisplayName(updateScope, siteInBId, "Renamed by operator"),
      ).resolves.toBe(undefined);
      await expect(
        sites.updateDisplayName(updateScope, siteInA.id, "Renamed by administrator"),
      ).resolves.toEqual(expect.objectContaining({ displayName: "Renamed by administrator" }));

      const readScope = await policy.authorize(mixed, "site:read");
      expect(readScope?.allowedRoles).toEqual(["administrator", "operator"]);
      if (readScope === undefined) {
        throw new Error("expected a read scope");
      }
      const visible = (await sites.list(readScope)).map((site) => site.id).sort();
      expect(visible).toEqual([siteInA.id, siteInBId].sort());
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("denies administrator actions to a user who is only an operator", async () => {
    const policy = createMembershipAuthorizationPolicy(pool);
    const operator = { kind: "operator" as const, userId: operatorOnlyUserId };

    for (const action of [
      "site:create",
      "site:update",
      "asset:create",
      "asset:update",
      "device-registration:issue",
      "device-credential:revoke",
      "device-credential:authorize-recovery",
    ]) {
      await expect(policy.authorize(operator, action), action).resolves.toBeUndefined();
    }
    for (const action of ["site:read", "asset:read", "incident:create", "incident:transition"]) {
      await expect(policy.authorize(operator, action), action).resolves.toBeDefined();
    }
  });
});
