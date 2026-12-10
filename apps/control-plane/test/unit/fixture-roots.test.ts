import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type QueryRecord = Readonly<{
  readonly parameters: readonly unknown[] | undefined;
  readonly statement: string;
}>;

type CapturedPool = {
  ended: boolean;
  queries: QueryRecord[];
};

const fixture = vi.hoisted(() => ({
  deleteFailure: undefined as Error | undefined,
  pools: [] as CapturedPool[],
  verificationCount: 0,
}));

vi.mock("node:fs", () => ({
  readFileSync: () => "fixture-migrator-password",
}));

vi.mock("pg", () => ({
  Pool: class {
    readonly captured: CapturedPool;

    constructor() {
      this.captured = { ended: false, queries: [] };
      fixture.pools.push(this.captured);
    }

    async connect() {
      return {
        query: async (statement: string, parameters?: readonly unknown[]) => {
          this.captured.queries.push({ parameters, statement });
          if (
            fixture.deleteFailure !== undefined &&
            statement.startsWith("DELETE FROM remoteops.organization_memberships")
          ) {
            throw fixture.deleteFailure;
          }
          if (statement.includes("fixture_roots")) {
            return { rows: [{ root_count: String(fixture.verificationCount) }] };
          }
          return { rows: [] };
        },
        release: () => undefined,
      };
    }

    async end() {
      this.captured.ended = true;
    }
  },
}));

import { removeFixtureRoots } from "../privileged-integration/fixture-roots.js";

const roots = {
  organizations: [
    { displayName: "Fixture organization", id: "11111111-1111-4111-8111-111111111111" },
  ],
  users: [{ displayName: "Fixture user", id: "22222222-2222-4222-8222-222222222222" }],
};

function captureFailure(operation: () => Promise<void>): Promise<unknown> {
  return operation().then(
    () => {
      throw new Error("expected fixture root removal to fail");
    },
    (error: unknown) => error,
  );
}

describe("privileged fixture root removal", () => {
  beforeEach(() => {
    fixture.deleteFailure = undefined;
    fixture.pools = [];
    fixture.verificationCount = 0;
    vi.stubEnv("REMOTEOPS_MIGRATOR_DATABASE_HOST", "postgres");
    vi.stubEnv("REMOTEOPS_MIGRATOR_DATABASE_NAME", "remoteops");
    vi.stubEnv("REMOTEOPS_MIGRATOR_DATABASE_PORT", "5432");
    vi.stubEnv(
      "REMOTEOPS_MIGRATOR_DATABASE_SECRET_FILE",
      "/run/secrets/database-migrator/password",
    );
    vi.stubEnv("REMOTEOPS_MIGRATOR_DATABASE_USER", "remoteops_migrator");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("verifies exact root absence through a fresh privileged connection after deletion", async () => {
    await removeFixtureRoots(roots);

    expect(fixture.pools).toHaveLength(2);
    expect(fixture.pools.every((pool) => pool.ended)).toBe(true);
    const verificationQuery = fixture.pools[1]?.queries[0];
    expect(verificationQuery?.parameters).toEqual([
      ["11111111-1111-4111-8111-111111111111"],
      ["22222222-2222-4222-8222-222222222222"],
    ]);
    expect(verificationQuery?.statement).toContain("fixture_roots");
  });

  it("preserves a cleanup failure while still attempting fresh-connection absence verification", async () => {
    const deleteFailure = new Error("fixture delete failed");
    fixture.deleteFailure = deleteFailure;
    fixture.verificationCount = 1;

    const failure = await captureFailure(() => removeFixtureRoots(roots));

    expect(fixture.pools).toHaveLength(2);
    expect(fixture.pools.every((pool) => pool.ended)).toBe(true);
    expect(fixture.pools[1]?.queries[0]?.statement).toContain("fixture_roots");
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors[0]).toBe(deleteFailure);
  });
});
