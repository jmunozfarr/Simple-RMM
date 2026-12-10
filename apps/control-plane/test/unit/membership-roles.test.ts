import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createApp } from "../../src/app.js";
import {
  membershipRolesForAction,
  type MembershipAuthorizationAction,
} from "../../src/tenant-authorization/policy.js";

const sourceRoot = resolve(fileURLToPath(import.meta.url), "../../../src");
const both = ["administrator", "operator"];
const administratorOnly = ["administrator"];

// The matrix approved in ADR-002, extended by later ADRs (`remote-job:resolve`
// in ADR-005). Changing it is an authorization change.
const approvedMatrix: Record<MembershipAuthorizationAction, readonly string[]> = {
  "asset:create": administratorOnly,
  "asset:read": both,
  "asset:update": administratorOnly,
  "device-credential:authorize-recovery": administratorOnly,
  "device-credential:revoke": administratorOnly,
  "device-health:read": both,
  "device-presence:read": both,
  "device-registration:issue": administratorOnly,
  "incident:create": both,
  "incident:read": both,
  "incident:transition": both,
  "remote-job:create": both,
  "remote-job:read": both,
  "remote-job:resolve": administratorOnly,
  "remote-job:review": administratorOnly,
  "remote-job:revoke": both,
  "runbook:read": both,
  "site:create": administratorOnly,
  "site:read": both,
  "site:update": administratorOnly,
};

// The routes that only administrators may use, with the action that each must
// ask for. `remote-job-dashboard.test.ts` checks the forms of a job's page.
const administratorRoutes = [
  ["asset:create", "POST", "/organizations/:id/assets"],
  ["asset:update", "PATCH", "/assets/:id"],
  [
    "device-credential:authorize-recovery",
    "POST",
    "/organizations/:id/devices/:id/credentials/:id/recovery-material",
  ],
  ["device-credential:revoke", "POST", "/organizations/:id/devices/:id/credentials/:id/revoke"],
  [
    "device-registration:issue",
    "POST",
    "/organizations/:id/assets/:id/device-registration-material",
  ],
  ["remote-job:resolve", "POST", "/remote-jobs/:id/resolve"],
  ["remote-job:review", "POST", "/remote-jobs/:id/approve"],
  ["remote-job:review", "POST", "/remote-jobs/:id/reject"],
  ["site:create", "POST", "/organizations/:id/sites"],
  ["site:update", "PATCH", "/sites/:id"],
] as const;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : [];
  });
}

function sqlTemplates(source: string): string[] {
  return [...source.matchAll(/`([^`]*)`/g)].map((match) => match[1] ?? "");
}

describe("membership roles", () => {
  it("maps every action to exactly the roles approved in ADR-002", () => {
    for (const [action, roles] of Object.entries(approvedMatrix)) {
      expect(
        [...membershipRolesForAction(action as MembershipAuthorizationAction)],
        action,
      ).toEqual(roles);
    }
  });

  it("asks for the approved action in every route that only administrators may use", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const asked: string[] = [];
    // Every request is refused, so no route gets to use the others.
    const unused = {} as never;
    const app = createApp({
      assetRepository: unused,
      authorizationPolicy: {
        authorize: (_principal, action) => {
          asked.push(action);
          return Promise.resolve(undefined);
        },
      },
      credentialRecoveryAuthorizationService: unused,
      credentialRevocationService: unused,
      registrationMaterialIssuanceService: unused,
      remoteJobRepository: unused,
      siteRepository: unused,
      trustedPrincipalResolver: () => id,
    });

    try {
      for (const [action, method, path] of administratorRoutes) {
        asked.length = 0;
        const response = await app.inject({ method, url: path.replaceAll(":id", id) });
        expect(response.statusCode, path).toBe(403);
        expect(asked, path).toEqual([action]);
      }
    } finally {
      await app.close();
    }

    const administratorActions = Object.entries(approvedMatrix)
      .filter(([, roles]) => roles === administratorOnly)
      .map(([action]) => action);
    expect(new Set(administratorRoutes.map(([action]) => action))).toEqual(
      new Set(administratorActions),
    );
  });

  it("checks the membership role in every SQL statement that checks a membership", () => {
    const unguarded: string[] = [];
    let checked = 0;

    for (const file of sourceFiles(sourceRoot)) {
      for (const template of sqlTemplates(readFileSync(file, "utf8"))) {
        if (!template.includes("organization_memberships") || !/user_id = \$\d+/.test(template)) {
          continue;
        }
        checked += 1;
        if (!/role = ANY\(\$\d+::text\[\]\)/.test(template)) {
          unguarded.push(relative(sourceRoot, file));
        }
      }
    }

    expect(checked).toBeGreaterThan(30);
    expect(unguarded).toEqual([]);
  });
});
