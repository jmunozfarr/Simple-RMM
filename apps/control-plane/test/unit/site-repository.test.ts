import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import { SiteRepository } from "../../src/inventory/site-repository.js";

import { authorizationScopeFor } from "./support.js";

interface RecordedQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

class SiteDatabase {
  readonly queries: RecordedQuery[] = [];

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.queries.push({ text, values });

    return Promise.resolve({
      command: "INSERT",
      fields: [],
      oid: 0,
      rowCount: 1,
      rows: [
        {
          created_at: new Date("2026-07-20T00:00:00.000Z"),
          display_name: values[2],
          id: values[0],
          organization_id: values[1],
        } as unknown as Row,
      ],
    });
  }
}

class SiteCollectionDatabase {
  readonly queries: RecordedQuery[] = [];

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
      rows: [
        {
          created_at: new Date("2026-07-20T00:00:00.000Z"),
          display_name: "Site A",
          id: "33333333-3333-4333-8333-333333333333",
          organization_id: "22222222-2222-4222-8222-222222222222",
        } as unknown as Row,
      ],
    });
  }
}

class SiteUpdateDatabase {
  readonly queries: RecordedQuery[] = [];

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.queries.push({ text, values });

    return Promise.resolve({
      command: "UPDATE",
      fields: [],
      oid: 0,
      rowCount: 1,
      rows: [
        {
          created_at: new Date("2026-07-20T00:00:00.000Z"),
          display_name: values[2],
          id: values[1],
          organization_id: "22222222-2222-4222-8222-222222222222",
        } as unknown as Row,
      ],
    });
  }
}

describe("site repository", () => {
  it("creates a site with an application-generated identifier through an organization and membership-correlated statement", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const organizationId = "22222222-2222-4222-8222-222222222222";
    const displayName = "Site with a parameter-looking $1 name";
    const database = new SiteDatabase();
    const repository = new SiteRepository(database);

    const site = await repository.create(await authorizationScopeFor(principalId, "site:create"), {
      displayName,
      organizationId,
    });

    expect(site).toBeDefined();
    if (site === undefined) {
      throw new Error("the site repository did not return the created site");
    }
    expect(site.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(site).toMatchObject({ displayName, organizationId });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([
      site.id,
      organizationId,
      displayName,
      principalId,
      ["administrator"],
    ]);
    expect(database.queries[0]?.text).toContain("INSERT INTO remoteops.sites");
    expect(database.queries[0]?.text).toContain("SELECT $1, organization.id, $3");
    expect(database.queries[0]?.text).toContain("organization.id = $2");
    expect(database.queries[0]?.text).toContain("membership.organization_id = organization.id");
    expect(database.queries[0]?.text).toContain("membership.user_id = $4");
    expect(database.queries[0]?.text).not.toContain(displayName);
  });

  it("updates only a direct site display name through a membership-correlated statement", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const siteId = "33333333-3333-4333-8333-333333333333";
    const displayName = "Updated Site A";
    const database = new SiteUpdateDatabase();
    const repository = new SiteRepository(database);

    const site = await repository.updateDisplayName(
      await authorizationScopeFor(principalId, "site:create"),
      siteId,
      displayName,
    );

    expect(site).toMatchObject({ displayName, id: siteId });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([
      principalId,
      siteId,
      displayName,
      ["administrator"],
    ]);
    expect(database.queries[0]?.text).toContain("UPDATE remoteops.sites AS site");
    expect(database.queries[0]?.text).toContain("SET display_name = $3");
    expect(database.queries[0]?.text).toContain("site.id = $2");
    expect(database.queries[0]?.text).toContain(
      "membership.organization_id = site.organization_id",
    );
    expect(database.queries[0]?.text).toContain("membership.user_id = $1");
  });

  it("reads a direct site only through a membership-correlated query", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const siteId = "33333333-3333-4333-8333-333333333333";
    const database = new SiteCollectionDatabase();
    const repository = new SiteRepository(database);

    const site = await repository.findById(
      await authorizationScopeFor(principalId, "site:create"),
      siteId,
    );

    expect(site).toMatchObject({
      id: siteId,
      organizationId: "22222222-2222-4222-8222-222222222222",
    });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([principalId, siteId, ["administrator"]]);
    expect(database.queries[0]?.text).toContain("site.id = $2");
    expect(database.queries[0]?.text).toContain(
      "membership.organization_id = site.organization_id",
    );
    expect(database.queries[0]?.text).toContain("membership.user_id = $1");
  });

  it("lists sites only through a collection query correlated to current membership", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const database = new SiteCollectionDatabase();
    const repository = new SiteRepository(database);

    const sites = await repository.list(await authorizationScopeFor(principalId, "site:create"));

    expect(sites).toEqual([
      expect.objectContaining({
        displayName: "Site A",
        id: "33333333-3333-4333-8333-333333333333",
        organizationId: "22222222-2222-4222-8222-222222222222",
      }),
    ]);
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([principalId, ["administrator"]]);
    expect(database.queries[0]?.text).toContain("FROM remoteops.sites AS site");
    expect(database.queries[0]?.text).toContain(
      "membership.organization_id = site.organization_id",
    );
    expect(database.queries[0]?.text).toContain("membership.user_id = $1");
    expect(database.queries[0]?.text).toContain("ORDER BY site.organization_id, site.id");
  });
});
