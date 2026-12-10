import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import { AssetRepository } from "../../src/inventory/asset-repository.js";

import { authorizationScopeFor } from "./support.js";

interface RecordedQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

class AssetCreateDatabase {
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
          display_name: values[3],
          id: values[0],
          organization_id: values[1],
          site_id: values[2],
        } as unknown as Row,
      ],
    });
  }
}

class AssetCollectionDatabase {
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
          display_name: "Asset A",
          id: "44444444-4444-4444-8444-444444444444",
          organization_id: "22222222-2222-4222-8222-222222222222",
          site_id: null,
        } as unknown as Row,
      ],
    });
  }
}

class AssetUpdateDatabase {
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
          site_id: null,
        } as unknown as Row,
      ],
    });
  }
}

class AssetSiteUpdateDatabase {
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
          display_name: "Asset A",
          id: values[1],
          organization_id: "22222222-2222-4222-8222-222222222222",
          site_id: values[2],
        } as unknown as Row,
      ],
    });
  }
}

describe("asset repository", () => {
  it("creates an asset with an application-generated identifier through an organization, membership, and same-organization-site-correlated statement", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const organizationId = "22222222-2222-4222-8222-222222222222";
    const siteId = "33333333-3333-4333-8333-333333333333";
    const displayName = "Asset with a parameter-looking $1 name";
    const database = new AssetCreateDatabase();
    const repository = new AssetRepository(database);

    const asset = await repository.create(
      await authorizationScopeFor(principalId, "asset:create"),
      {
        displayName,
        organizationId,
        siteId,
      },
    );

    expect(asset).toBeDefined();
    if (asset === undefined) {
      throw new Error("the asset repository did not return the created asset");
    }
    expect(asset.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(asset).toMatchObject({ displayName, organizationId, siteId });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([
      asset.id,
      organizationId,
      siteId,
      displayName,
      principalId,
      ["administrator"],
    ]);
    expect(database.queries[0]?.text).toContain("INSERT INTO remoteops.assets");
    expect(database.queries[0]?.text).toContain("SELECT $1, organization.id, $3, $4");
    expect(database.queries[0]?.text).toContain("organization.id = $2");
    expect(database.queries[0]?.text).toContain("membership.organization_id = organization.id");
    expect(database.queries[0]?.text).toContain("membership.user_id = $5");
    expect(database.queries[0]?.text).toContain("site.organization_id = organization.id");
    expect(database.queries[0]?.text).toContain("site.id = $3");
    expect(database.queries[0]?.text).not.toContain(displayName);
  });

  it("updates only a direct asset display name through a membership-correlated statement", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const assetId = "44444444-4444-4444-8444-444444444444";
    const displayName = "Updated Asset A";
    const database = new AssetUpdateDatabase();
    const repository = new AssetRepository(database);

    const asset = await repository.updateDisplayName(
      await authorizationScopeFor(principalId, "asset:create"),
      assetId,
      displayName,
    );

    expect(asset).toMatchObject({ displayName, id: assetId, siteId: null });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([
      principalId,
      assetId,
      displayName,
      ["administrator"],
    ]);
    expect(database.queries[0]?.text).toContain("UPDATE remoteops.assets AS asset");
    expect(database.queries[0]?.text).toContain("SET display_name = $3");
    expect(database.queries[0]?.text).toContain("asset.id = $2");
    expect(database.queries[0]?.text).toContain(
      "membership.organization_id = asset.organization_id",
    );
    expect(database.queries[0]?.text).toContain("membership.user_id = $1");
  });

  it("updates an asset site only through one membership- and same-organization-site-correlated statement", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const assetId = "44444444-4444-4444-8444-444444444444";
    const siteId = "33333333-3333-4333-8333-333333333333";
    const database = new AssetSiteUpdateDatabase();
    const repository = new AssetRepository(database);

    const asset = await repository.updateSiteId(
      await authorizationScopeFor(principalId, "asset:create"),
      assetId,
      siteId,
    );

    expect(asset).toMatchObject({ id: assetId, siteId });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([principalId, assetId, siteId, ["administrator"]]);
    expect(database.queries[0]?.text).toContain("UPDATE remoteops.assets AS asset");
    expect(database.queries[0]?.text).toContain("SET site_id = $3");
    expect(database.queries[0]?.text).toContain("asset.id = $2");
    expect(database.queries[0]?.text).toContain(
      "membership.organization_id = asset.organization_id",
    );
    expect(database.queries[0]?.text).toContain("membership.user_id = $1");
    expect(database.queries[0]?.text).toContain("$3::uuid IS NULL");
    expect(database.queries[0]?.text).toContain("site.id = $3");
    expect(database.queries[0]?.text).toContain("site.organization_id = asset.organization_id");
  });

  it("reads a direct asset only through a membership-correlated query", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const assetId = "44444444-4444-4444-8444-444444444444";
    const database = new AssetCollectionDatabase();
    const repository = new AssetRepository(database);

    const asset = await repository.findById(
      await authorizationScopeFor(principalId, "asset:create"),
      assetId,
    );

    expect(asset).toMatchObject({
      id: assetId,
      organizationId: "22222222-2222-4222-8222-222222222222",
      siteId: null,
    });
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([principalId, assetId, ["administrator"]]);
    expect(database.queries[0]?.text).toContain("asset.id = $2");
    expect(database.queries[0]?.text).toContain(
      "membership.organization_id = asset.organization_id",
    );
    expect(database.queries[0]?.text).toContain("membership.user_id = $1");
  });

  it("lists assets only through a collection query correlated to current membership", async () => {
    const principalId = "11111111-1111-4111-8111-111111111111";
    const database = new AssetCollectionDatabase();
    const repository = new AssetRepository(database);

    const assets = await repository.list(await authorizationScopeFor(principalId, "asset:create"));

    expect(assets).toEqual([
      expect.objectContaining({
        displayName: "Asset A",
        id: "44444444-4444-4444-8444-444444444444",
        organizationId: "22222222-2222-4222-8222-222222222222",
        siteId: null,
      }),
    ]);
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.values).toEqual([principalId, ["administrator"]]);
    expect(database.queries[0]?.text).toContain("FROM remoteops.assets AS asset");
    expect(database.queries[0]?.text).toContain(
      "membership.organization_id = asset.organization_id",
    );
    expect(database.queries[0]?.text).toContain("membership.user_id = $1");
    expect(database.queries[0]?.text).toContain("ORDER BY asset.organization_id, asset.id");
  });
});
