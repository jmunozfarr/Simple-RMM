import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";
import type { OperatorPrincipal } from "./context.js";

const authorizationScopeBrand: unique symbol = Symbol("authorization-scope");

export const membershipRoles = ["administrator", "operator"] as const;

export type MembershipRole = (typeof membershipRoles)[number];

const everyRole: readonly MembershipRole[] = Object.freeze(["administrator", "operator"]);
const administratorOnly: readonly MembershipRole[] = Object.freeze(["administrator"]);

// ADR-002: one reviewed table maps every action to the roles that may perform it.
const actionRoles = {
  "site:read": everyRole,
  "site:create": administratorOnly,
  "site:update": administratorOnly,
  "asset:read": everyRole,
  "asset:create": administratorOnly,
  "asset:update": administratorOnly,
  "device-health:read": everyRole,
  "device-presence:read": everyRole,
  "incident:read": everyRole,
  "incident:create": everyRole,
  "incident:transition": everyRole,
  "runbook:read": everyRole,
  "remote-job:read": everyRole,
  "remote-job:create": everyRole,
  "remote-job:review": administratorOnly,
  "remote-job:revoke": everyRole,
  "remote-job:resolve": administratorOnly,
  "device-registration:issue": administratorOnly,
  "device-credential:revoke": administratorOnly,
  "device-credential:authorize-recovery": administratorOnly,
} as const satisfies Record<string, readonly MembershipRole[]>;

export type MembershipAuthorizationAction = keyof typeof actionRoles;

/**
 * Proof that the policy authorized a principal for one action. Repositories
 * must apply `allowedRoles` in the same SQL statement as the tenant predicate.
 */
export interface AuthorizationScope {
  readonly allowedRoles: readonly MembershipRole[];
  readonly principalId: string;
  readonly [authorizationScopeBrand]: true;
}

export interface MembershipAuthorizationPolicy {
  authorize(principal: OperatorPrincipal, action: string): Promise<AuthorizationScope | undefined>;
}

interface MembershipCheckRow extends QueryResultRow {
  readonly has_membership: boolean;
}

function isMembershipAuthorizationAction(action: string): action is MembershipAuthorizationAction {
  return Object.hasOwn(actionRoles, action);
}

export function membershipRolesForAction(
  action: MembershipAuthorizationAction,
): readonly MembershipRole[] {
  return actionRoles[action];
}

function createAuthorizationScope(
  principalId: string,
  allowedRoles: readonly MembershipRole[],
): AuthorizationScope {
  return {
    [authorizationScopeBrand]: true,
    allowedRoles,
    principalId,
  };
}

export function createMembershipAuthorizationPolicy(
  database: SqlQueryable,
): MembershipAuthorizationPolicy {
  return {
    async authorize(
      principal: OperatorPrincipal,
      action: string,
    ): Promise<AuthorizationScope | undefined> {
      if (!isMembershipAuthorizationAction(action)) {
        return undefined;
      }

      const allowedRoles = membershipRolesForAction(action);
      const result = await database.query<MembershipCheckRow>(
        `SELECT EXISTS (
           SELECT 1
           FROM remoteops.organization_memberships
           WHERE user_id = $1
             AND role = ANY($2::text[])
         ) AS has_membership`,
        [principal.userId, [...allowedRoles]],
      );

      if (result.rows[0]?.has_membership !== true) {
        return undefined;
      }

      return createAuthorizationScope(principal.userId, allowedRoles);
    },
  };
}
