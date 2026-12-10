import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { RunbookCatalogRepository } from "../../src/runbooks/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type MembershipAuthorizationPolicy,
} from "../../src/tenant-authorization/policy.js";

import { createMigratorPool } from "./support.js";

const organizationAId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const organizationBId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const userAId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc3";
const userBId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd4";
const nonMemberId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5";
const runbookId = "11111111-1111-4111-8111-111111111111";
// The synthetic development runbooks (ADR-005) may also be active in this shared
// local database; assertions about the fixture's catalogue ignore exactly those.
const developmentRunbookIds = new Set([
  "5eed0000-0000-4000-8000-00000000c001",
  "5eed0000-0000-4000-8000-00000000c002",
]);

function withoutDevelopmentRunbooks(body: unknown): unknown[] {
  return (body as { runbookId: string }[]).filter(
    (version) => !developmentRunbookIds.has(version.runbookId),
  );
}

async function seedFixture(client: PoolClient): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.organizations (id, display_name)
     VALUES ($1, 'Runbook organization A'), ($2, 'Runbook organization B')`,
    [organizationAId, organizationBId],
  );
  await client.query(
    `INSERT INTO remoteops.users (id, display_name)
     VALUES ($1, 'Runbook user A'), ($2, 'Runbook user B'), ($3, 'Runbook nonmember')`,
    [userAId, userBId, nonMemberId],
  );
  await client.query(
    `INSERT INTO remoteops.organization_memberships (organization_id, user_id, role)
     VALUES ($1, $2, 'administrator'), ($3, $4, 'administrator')`,
    [organizationAId, userAId, organizationBId, userBId],
  );
  await client.query(
    `INSERT INTO remoteops.runbook_operation_registry (operation_key, revision)
     VALUES ('collect-service-health', 1)`,
  );
  await client.query(
    `INSERT INTO remoteops.runbook_input_contract_registry (contract_key, revision)
     VALUES ('collect-service-health-input', 1)`,
  );
  await client.query(
    `INSERT INTO remoteops.runbook_result_contract_registry (contract_key, revision)
     VALUES ('collect-service-health-result', 1)`,
  );
  await client.query(
    `INSERT INTO remoteops.runbook_definitions (id, runbook_key)
     VALUES ($1, 'collect-service-health')`,
    [runbookId],
  );

  for (const version of [1, 2]) {
    await client.query(
      `INSERT INTO remoteops.runbook_versions (
         runbook_id, version, schema_version,
         operation_key, operation_revision,
         input_contract_key, input_contract_revision,
         result_contract_key, result_contract_revision,
         title, summary, approval_required
       ) VALUES ($1, $2, 1, 'collect-service-health', 1,
                 'collect-service-health-input', 1,
                 'collect-service-health-result', 1,
                 'Collect service health', 'Collect bounded service health facts', $3)`,
      [runbookId, version, version === 2],
    );
    await client.query(
      `INSERT INTO remoteops.runbook_version_eligibility (runbook_id, version, state)
       VALUES ($1, $2, 'active')`,
      [runbookId, version],
    );
  }

  await client.query(
    `UPDATE remoteops.runbook_version_eligibility
     SET state = 'withdrawn', withdrawal_reason = 'Unsafe operation contract'
     WHERE runbook_id = $1 AND version = 2`,
    [runbookId],
  );
  await client.query("SET CONSTRAINTS ALL IMMEDIATE");
}

function createFixtureApp(
  client: PoolClient,
  userId: string,
  authorizationPolicy: MembershipAuthorizationPolicy = createMembershipAuthorizationPolicy(client),
): FastifyInstance {
  return createApp({
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy,
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    runbookRepository: new RunbookCatalogRepository(client),
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => userId,
  });
}

async function closeApps(apps: readonly FastifyInstance[]): Promise<void> {
  await Promise.all(apps.map(async (app) => app.close()));
}

describe.sequential("runbook catalogue authorized database reads", () => {
  const migratorPool = createMigratorPool();

  afterAll(async () => {
    await migratorPool.end();
  });

  it("returns the same global active catalogue to current members and preserves withdrawn history", async () => {
    const client = await migratorPool.connect();
    const apps: FastifyInstance[] = [];
    try {
      await client.query("BEGIN");
      await seedFixture(client);

      const appA = createFixtureApp(client, userAId);
      const appB = createFixtureApp(client, userBId);
      const nonMemberApp = createFixtureApp(client, nonMemberId);
      apps.push(appA, appB, nonMemberApp);

      const memberAList = await appA.inject({ method: "GET", url: "/runbooks" });
      const memberBList = await appB.inject({ method: "GET", url: "/runbooks" });
      const withdrawn = await appA.inject({
        method: "GET",
        url: `/runbooks/${runbookId}/versions/2`,
      });
      const nonMember = await nonMemberApp.inject({ method: "GET", url: "/runbooks" });

      expect(memberAList.statusCode).toBe(200);
      expect(memberBList.statusCode).toBe(200);
      expect(memberAList.json()).toEqual(memberBList.json());
      expect(withoutDevelopmentRunbooks(memberAList.json())).toEqual([
        expect.objectContaining({
          approvalRequired: false,
          eligibility: { state: "active" },
          runbookId,
          runbookKey: "collect-service-health",
          version: 1,
        }),
      ]);
      expect(withdrawn.statusCode).toBe(200);
      const withdrawnBody = withdrawn.json<{
        approvalRequired: boolean;
        eligibility: { reason: string; state: string; withdrawnAt: string };
        runbookId: string;
        version: number;
      }>();
      expect(withdrawnBody).toMatchObject({
        approvalRequired: true,
        eligibility: {
          reason: "Unsafe operation contract",
          state: "withdrawn",
        },
        runbookId,
        version: 2,
      });
      expect(withdrawnBody.eligibility.withdrawnAt).toMatch(/Z$/);
      expect(nonMember.statusCode).toBe(403);
      expect(nonMember.json()).toEqual({ error: "forbidden" });
      expect(memberAList.headers["cache-control"]).toBe("no-store");
      expect(withdrawn.headers["cache-control"]).toBe("no-store");
    } finally {
      await closeApps(apps);
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("shows every member the whole catalogue on the console page, withdrawn versions too", async () => {
    const client = await migratorPool.connect();
    const apps: FastifyInstance[] = [];
    try {
      await client.query("BEGIN");
      await seedFixture(client);
      const policy = createMembershipAuthorizationPolicy(client);
      const readerScope = async (userId: string) => {
        const scope = await policy.authorize({ kind: "operator", userId }, "runbook:read");
        if (scope === undefined) {
          throw new Error("the fixture membership did not authorize runbook:read");
        }
        return scope;
      };

      // ADR-008: each version, newest first, with its withdrawal.
      const repository = new RunbookCatalogRepository(client);
      const catalogueA = await repository.listCatalogue(await readerScope(userAId));
      expect(withoutDevelopmentRunbooks(catalogueA)).toEqual([
        expect.objectContaining({
          approvalRequired: true,
          eligibility: expect.objectContaining({
            reason: "Unsafe operation contract",
            state: "withdrawn",
          }) as unknown,
          runbookId,
          version: 2,
        }),
        expect.objectContaining({ eligibility: { state: "active" }, runbookId, version: 1 }),
      ]);
      await expect(repository.listCatalogue(await readerScope(userBId))).resolves.toEqual(
        catalogueA,
      );

      const appA = createFixtureApp(client, userAId);
      const nonMemberApp = createFixtureApp(client, nonMemberId);
      apps.push(appA, nonMemberApp);
      const page = await appA.inject({ method: "GET", url: "/dashboard/runbooks" });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain(
        `<span id="runbook-${runbookId}-v2">Collect service health</span>`,
      );
      expect(page.body).toContain(
        `<span id="runbook-${runbookId}-v1">Collect service health</span>`,
      );
      expect(page.body).toContain('<span class="sub">Unsafe operation contract</span>');
      const refused = await nonMemberApp.inject({ method: "GET", url: "/dashboard/runbooks" });
      expect(refused.statusCode).toBe(403);
      expect(refused.body).not.toContain("Collect service health");
    } finally {
      await closeApps(apps);
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("fails closed when membership disappears after policy authorization but before catalogue SQL", async () => {
    const client = await migratorPool.connect();
    const apps: FastifyInstance[] = [];
    try {
      await client.query("BEGIN");
      await seedFixture(client);
      const membershipPolicy = createMembershipAuthorizationPolicy(client);
      const revokeAfterAuthorization: MembershipAuthorizationPolicy = {
        async authorize(principal, action) {
          const scope = await membershipPolicy.authorize(principal, action);
          if (scope !== undefined) {
            await client.query(
              "DELETE FROM remoteops.organization_memberships WHERE user_id = $1",
              [principal.userId],
            );
          }
          return scope;
        },
      };
      const app = createFixtureApp(client, userAId, revokeAfterAuthorization);
      apps.push(app);

      const list = await app.inject({ method: "GET", url: "/runbooks" });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toEqual([]);

      await client.query(
        `INSERT INTO remoteops.organization_memberships (organization_id, user_id, role)
         VALUES ($1, $2, 'administrator')`,
        [organizationAId, userAId],
      );
      const exact = await app.inject({
        method: "GET",
        url: `/runbooks/${runbookId}/versions/1`,
      });
      expect(exact.statusCode).toBe(404);
      expect(exact.json()).toEqual({ error: "not found" });

      // The console page reads the catalogue under the same predicate.
      await client.query(
        `INSERT INTO remoteops.organization_memberships (organization_id, user_id, role)
         VALUES ($1, $2, 'administrator')`,
        [organizationAId, userAId],
      );
      const page = await app.inject({ method: "GET", url: "/dashboard/runbooks" });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("The catalogue has no runbooks yet.");
      expect(page.body).not.toContain("Collect service health");
    } finally {
      await closeApps(apps);
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
