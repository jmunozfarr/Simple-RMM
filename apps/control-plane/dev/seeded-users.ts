import type { MembershipRole } from "../src/tenant-authorization/policy.js";

export interface DevelopmentSeedMembership {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly role: MembershipRole;
}

export interface DevelopmentSeedUser {
  readonly displayName: string;
  readonly id: string;
  readonly memberships: readonly DevelopmentSeedMembership[];
}

const acme = {
  organizationId: "5eed0000-0000-4000-8000-0000000000a1",
  organizationName: "Acme Field Services",
};
const borealis = {
  organizationId: "5eed0000-0000-4000-8000-0000000000b1",
  organizationName: "Borealis Maintenance",
};

// The synthetic users of database/development-seed.sql (ADR-011). Development
// sign-in accepts only these identifiers. A unit test keeps this list identical
// to the seed.
export const developmentSeedUsers: readonly DevelopmentSeedUser[] = Object.freeze([
  {
    displayName: "Ana Admin",
    id: "5eed0000-0000-4000-8000-000000000101",
    memberships: [{ ...acme, role: "administrator" }],
  },
  {
    displayName: "Oscar Operator",
    id: "5eed0000-0000-4000-8000-000000000102",
    memberships: [{ ...acme, role: "operator" }],
  },
  {
    displayName: "Morgan Mixed",
    id: "5eed0000-0000-4000-8000-000000000103",
    memberships: [
      { ...acme, role: "administrator" },
      { ...borealis, role: "operator" },
    ],
  },
  {
    displayName: "Bea Borealis",
    id: "5eed0000-0000-4000-8000-000000000104",
    memberships: [{ ...borealis, role: "administrator" }],
  },
]);
