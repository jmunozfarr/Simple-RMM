import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import {
  asError,
  createMigratorPool,
  databaseErrorCode,
  expectDatabaseFailureWithinSavepoint,
  rollbackAndRelease,
  throwFailures,
} from "./support.js";

interface HeartbeatContext {
  readonly assetId: string;
  readonly assetIsActive: boolean;
  readonly bindingId: string;
  readonly bindingIsCurrent: boolean;
  readonly credentialId: string;
  readonly credentialIsActive: boolean;
  readonly deviceId: string;
  readonly deviceIsActive: boolean;
  readonly organizationId: string;
}

interface HeartbeatReceiptFixture {
  readonly actorUserId: string;
  readonly endedBinding: HeartbeatContext;
  readonly inactiveAsset: HeartbeatContext;
  readonly invalidDevice: HeartbeatContext;
  readonly primary: HeartbeatContext;
  readonly receiptId: string;
  readonly revokedCredential: HeartbeatContext;
  readonly secondary: HeartbeatContext;
}

interface HeartbeatReceiptInput {
  readonly assetId: string;
  readonly bindingId: string;
  readonly credentialId: string;
  readonly deviceId: string;
  readonly id: string;
  readonly organizationId: string;
}

function createContext(
  organizationId: string,
  options: Partial<
    Pick<
      HeartbeatContext,
      "assetIsActive" | "bindingIsCurrent" | "credentialIsActive" | "deviceIsActive"
    >
  > = {},
): HeartbeatContext {
  return {
    assetId: randomUUID(),
    assetIsActive: options.assetIsActive ?? true,
    bindingId: randomUUID(),
    bindingIsCurrent: options.bindingIsCurrent ?? true,
    credentialId: randomUUID(),
    credentialIsActive: options.credentialIsActive ?? true,
    deviceId: randomUUID(),
    deviceIsActive: options.deviceIsActive ?? true,
    organizationId,
  };
}

function createFixture(): HeartbeatReceiptFixture {
  const primaryOrganizationId = randomUUID();
  const secondaryOrganizationId = randomUUID();

  return {
    actorUserId: randomUUID(),
    endedBinding: createContext(primaryOrganizationId, { bindingIsCurrent: false }),
    inactiveAsset: createContext(primaryOrganizationId, { assetIsActive: false }),
    invalidDevice: createContext(primaryOrganizationId, { deviceIsActive: false }),
    primary: createContext(primaryOrganizationId),
    receiptId: randomUUID(),
    revokedCredential: createContext(primaryOrganizationId, { credentialIsActive: false }),
    secondary: createContext(secondaryOrganizationId),
  };
}

function fixtureContexts(fixture: HeartbeatReceiptFixture): readonly HeartbeatContext[] {
  return [
    fixture.primary,
    fixture.secondary,
    fixture.invalidDevice,
    fixture.inactiveAsset,
    fixture.endedBinding,
    fixture.revokedCredential,
  ];
}

function createSyntheticVerifiers(): Buffer[] {
  return Array.from({ length: 6 }, (_, index) => Buffer.alloc(32, index + 1));
}

function wipeBuffers(buffers: readonly Buffer[]): void {
  for (const buffer of buffers) {
    buffer.fill(0);
  }
}

function databaseErrorMessage(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("message" in error)) {
    return undefined;
  }

  return typeof error.message === "string" ? error.message : undefined;
}

function normaliseCatalogExpression(expression: string): string {
  return expression.toLocaleLowerCase("en-US").replace(/\s+/gu, "").replaceAll('"', "");
}

async function seedHeartbeatContexts(
  client: PoolClient,
  fixture: HeartbeatReceiptFixture,
  syntheticVerifiers: readonly Buffer[],
): Promise<void> {
  const contexts = fixtureContexts(fixture);
  const primaryOrganizationId = fixture.primary.organizationId;
  const secondaryOrganizationId = fixture.secondary.organizationId;

  await provisionFixtureRoots({
    organizations: [
      { displayName: "Heartbeat receipt primary organization", id: primaryOrganizationId },
      { displayName: "Heartbeat receipt secondary organization", id: secondaryOrganizationId },
    ],
    users: [{ displayName: "Heartbeat receipt lifecycle actor", id: fixture.actorUserId }],
  });

  for (const context of contexts) {
    await client.query(
      `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
       VALUES ($1, $2, $3, $4)`,
      [context.assetId, context.organizationId, "Heartbeat receipt asset", context.assetIsActive],
    );
    await client.query(
      `INSERT INTO remoteops.devices (
         id,
         organization_id,
         state,
         invalidated_at,
         invalidated_by_user_id
       )
       VALUES (
         $1,
         $2,
         $3,
         CASE WHEN $3 = 'invalid' THEN CURRENT_TIMESTAMP ELSE NULL END,
         CASE WHEN $3 = 'invalid' THEN $4::uuid ELSE NULL END
       )`,
      [
        context.deviceId,
        context.organizationId,
        context.deviceIsActive ? "active" : "invalid",
        fixture.actorUserId,
      ],
    );

    if (context.bindingIsCurrent) {
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [context.bindingId, context.organizationId, context.deviceId, context.assetId],
      );
    } else {
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (
           id,
           organization_id,
           device_id,
           asset_id,
           activated_at,
           ended_at
         )
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP - INTERVAL '1 second', CURRENT_TIMESTAMP)`,
        [context.bindingId, context.organizationId, context.deviceId, context.assetId],
      );
    }
  }

  for (const [index, context] of contexts.entries()) {
    const syntheticVerifier = syntheticVerifiers[index];
    if (syntheticVerifier === undefined) {
      throw new Error(
        "a caller-owned synthetic verifier was not available for the heartbeat context",
      );
    }

    await client.query(
      `INSERT INTO remoteops.device_credentials (
         id,
         device_id,
         secret_verifier,
         verifier_key_id,
         state
       )
       VALUES ($1, $2, $3, $4, 'active')`,
      [context.credentialId, context.deviceId, syntheticVerifier, "v1"],
    );
  }

  await client.query(
    `UPDATE remoteops.device_credentials
     SET state = 'revoked', revoked_at = CURRENT_TIMESTAMP, revoked_by_user_id = $2
     WHERE id = $1`,
    [fixture.revokedCredential.credentialId, fixture.actorUserId],
  );
}

async function expectFixtureAbsent(fixture: HeartbeatReceiptFixture): Promise<void> {
  let verificationPool: Pool | undefined;
  const contexts = fixtureContexts(fixture);
  const teardownFailures: Error[] = [];

  try {
    verificationPool = createMigratorPool({ max: 1 });
    const [assets, devices, bindings, credentials, receipts] = await Promise.all([
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.assets WHERE id = ANY($1::uuid[])",
        [contexts.map((context) => context.assetId)],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.devices WHERE id = ANY($1::uuid[])",
        [contexts.map((context) => context.deviceId)],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_asset_bindings WHERE id = ANY($1::uuid[])",
        [contexts.map((context) => context.bindingId)],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_credentials WHERE id = ANY($1::uuid[])",
        [contexts.map((context) => context.credentialId)],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_heartbeat_receipts WHERE id = $1",
        [fixture.receiptId],
      ),
    ]);

    for (const result of [assets, devices, bindings, credentials, receipts]) {
      expect(result.rows[0]?.count).toBe("0");
    }
  } catch (error) {
    teardownFailures.push(
      asError(error, "heartbeat fixture generated-row absence verification failed"),
    );
  } finally {
    if (verificationPool !== undefined) {
      try {
        await verificationPool.end();
      } catch (error) {
        teardownFailures.push(
          asError(error, "heartbeat fixture verification pool shutdown failed"),
        );
      }
    }
  }

  const roots = {
    organizations: [
      {
        displayName: "Heartbeat receipt primary organization",
        id: fixture.primary.organizationId,
      },
      {
        displayName: "Heartbeat receipt secondary organization",
        id: fixture.secondary.organizationId,
      },
    ],
    users: [{ displayName: "Heartbeat receipt lifecycle actor", id: fixture.actorUserId }],
  };
  try {
    await removeFixtureRoots(roots);
  } catch (error) {
    teardownFailures.push(asError(error, "heartbeat fixture root cleanup failed"));
  }

  let rootVerificationPool: Pool | undefined;
  try {
    rootVerificationPool = createRuntimePool();
    const [organizations, users] = await Promise.all([
      rootVerificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = ANY($1::uuid[])",
        [[fixture.primary.organizationId, fixture.secondary.organizationId]],
      ),
      rootVerificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.users WHERE id = $1",
        [fixture.actorUserId],
      ),
    ]);
    for (const result of [organizations, users]) {
      expect(result.rows[0]?.count).toBe("0");
    }
  } catch (error) {
    teardownFailures.push(asError(error, "heartbeat fixture root absence verification failed"));
  } finally {
    if (rootVerificationPool !== undefined) {
      try {
        await rootVerificationPool.end();
      } catch (error) {
        teardownFailures.push(
          asError(error, "heartbeat fixture root verification pool shutdown failed"),
        );
      }
    }
  }

  throwFailures(undefined, teardownFailures, "heartbeat fixture cleanup");
}

async function withSeededHeartbeatContexts(
  pool: Pool,
  fixture: HeartbeatReceiptFixture,
  syntheticVerifiers: readonly Buffer[],
  assertion: (client: PoolClient) => Promise<void>,
): Promise<void> {
  let leasedClient: PoolClient | undefined;
  let transactionOpen = false;
  let primaryFailure: Error | undefined;
  const teardownFailures: Error[] = [];

  try {
    const client = await pool.connect();
    leasedClient = client;
    await client.query("BEGIN");
    transactionOpen = true;
    await seedHeartbeatContexts(client, fixture, syntheticVerifiers);
    await assertion(client);
    await client.query("ROLLBACK");
    transactionOpen = false;
  } catch (error) {
    primaryFailure = asError(error, "heartbeat fixture behavior failed");
  } finally {
    wipeBuffers(syntheticVerifiers);
    await rollbackAndRelease(leasedClient, transactionOpen, teardownFailures);
    try {
      await expectFixtureAbsent(fixture);
    } catch (error) {
      teardownFailures.push(asError(error, "heartbeat fixture cleanup failed"));
    }
  }

  throwFailures(primaryFailure, teardownFailures, "heartbeat fixture behavior");
}

function receiptForContext(context: HeartbeatContext, id: string): HeartbeatReceiptInput {
  return {
    assetId: context.assetId,
    bindingId: context.bindingId,
    credentialId: context.credentialId,
    deviceId: context.deviceId,
    id,
    organizationId: context.organizationId,
  };
}

async function insertHeartbeatReceipt(
  client: PoolClient,
  receipt: HeartbeatReceiptInput,
): Promise<void> {
  const inserted = await client.query(
    `INSERT INTO remoteops.device_heartbeat_receipts (
       id,
       organization_id,
       device_id,
       asset_id,
       device_asset_binding_id,
       credential_id
     )
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      receipt.id,
      receipt.organizationId,
      receipt.deviceId,
      receipt.assetId,
      receipt.bindingId,
      receipt.credentialId,
    ],
  );
  expect(inserted.rowCount).toBe(1);
}

async function expectReceiptRelation(client: PoolClient): Promise<void> {
  const relation = await client.query<{ receipt_relation: string | null }>(
    "SELECT to_regclass('remoteops.device_heartbeat_receipts')::text AS receipt_relation",
  );

  expect(relation.rows).toEqual([{ receipt_relation: "remoteops.device_heartbeat_receipts" }]);
}

describe("device heartbeat receipt schema and runtime boundary", () => {
  let pool: Pool | undefined;

  beforeAll(() => {
    pool = createRuntimePool();
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("characterizes the pre-migration runtime row-lock authority and exact context-table UPDATE grants", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    const syntheticVerifiers = createSyntheticVerifiers();

    await withSeededHeartbeatContexts(testPool, fixture, syntheticVerifiers, async (client) => {
      const contextUpdatePrivileges = await client.query<{
        relation_name: string;
        update_columns: string[];
      }>(
        `WITH heartbeat_context_tables (ordinality, relation_name, relation_oid) AS (
           VALUES
             (1, 'remoteops.assets'::text, 'remoteops.assets'::pg_catalog.regclass),
             (2, 'remoteops.device_credentials'::text, 'remoteops.device_credentials'::pg_catalog.regclass),
             (3, 'remoteops.devices'::text, 'remoteops.devices'::pg_catalog.regclass),
             (4, 'remoteops.device_asset_bindings'::text, 'remoteops.device_asset_bindings'::pg_catalog.regclass)
         )
         SELECT
           context_table.relation_name,
           COALESCE(
             array_agg(attribute.attname::text ORDER BY attribute.attnum)
               FILTER (
                 WHERE has_column_privilege(
                   'remoteops_runtime',
                   context_table.relation_oid,
                   attribute.attname,
                   'UPDATE'
                 )
               ),
             ARRAY[]::text[]
           ) AS update_columns
         FROM heartbeat_context_tables AS context_table
         JOIN pg_catalog.pg_attribute AS attribute
           ON attribute.attrelid = context_table.relation_oid
         WHERE attribute.attnum > 0
           AND NOT attribute.attisdropped
         GROUP BY context_table.ordinality, context_table.relation_name
         ORDER BY context_table.ordinality`,
      );
      expect(contextUpdatePrivileges.rows).toEqual([
        {
          relation_name: "remoteops.assets",
          update_columns: ["site_id", "display_name"],
        },
        {
          relation_name: "remoteops.device_credentials",
          update_columns: [
            "secret_verifier",
            "verifier_key_id",
            "state",
            "revoked_at",
            "revoked_by_user_id",
            "verifier_retired_at",
          ],
        },
        {
          relation_name: "remoteops.devices",
          update_columns: [],
        },
        {
          relation_name: "remoteops.device_asset_bindings",
          update_columns: [],
        },
      ]);

      const permittedLocks: ReadonlyArray<{
        readonly id: string;
        readonly table: "assets" | "device_credentials";
      }> = [
        { id: fixture.primary.assetId, table: "assets" },
        { id: fixture.primary.credentialId, table: "device_credentials" },
      ];
      for (const permittedLock of permittedLocks) {
        for (const mode of ["SHARE", "UPDATE"] as const) {
          const locked = await client.query<{ id: string }>(
            `SELECT id FROM remoteops.${permittedLock.table} WHERE id = $1 FOR ${mode}`,
            [permittedLock.id],
          );
          expect(locked.rows).toEqual([{ id: permittedLock.id }]);
        }
      }

      const deniedLocks: ReadonlyArray<{
        readonly id: string;
        readonly table: "device_asset_bindings" | "devices";
      }> = [
        { id: fixture.primary.deviceId, table: "devices" },
        { id: fixture.primary.bindingId, table: "device_asset_bindings" },
      ];
      for (const deniedLock of deniedLocks) {
        for (const mode of ["SHARE", "UPDATE"] as const) {
          await expectDatabaseFailureWithinSavepoint(
            client,
            `expected_direct_${deniedLock.table}_${mode.toLocaleLowerCase("en-US")}_lock_denial`,
            "42501",
            async () =>
              client.query(
                `SELECT id FROM remoteops.${deniedLock.table} WHERE id = $1 FOR ${mode}`,
                [deniedLock.id],
              ),
          );
        }
      }
    });
  });

  it("permits a coherent active device context to insert a receipt without supplying received_at", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    const syntheticVerifiers = createSyntheticVerifiers();

    await withSeededHeartbeatContexts(testPool, fixture, syntheticVerifiers, async (client) => {
      try {
        await insertHeartbeatReceipt(client, receiptForContext(fixture.primary, fixture.receiptId));
      } catch (error) {
        throw new Error(
          `heartbeat receipt INSERT failed with SQLSTATE ${databaseErrorCode(error) ?? "unknown"}: ${databaseErrorMessage(error) ?? "unknown database failure"}`,
          { cause: error },
        );
      }
    });
  });

  it("defines the exact receipt columns, constraints, default, and index", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    const syntheticVerifiers = createSyntheticVerifiers();

    await withSeededHeartbeatContexts(testPool, fixture, syntheticVerifiers, async (client) => {
      await expectReceiptRelation(client);

      const columns = await client.query<{
        column_name: string;
        data_type: string;
        default_expression: string | null;
        is_not_null: boolean;
        ordinal_position: number;
      }>(
        `SELECT
           attribute.attname AS column_name,
           pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS data_type,
           pg_catalog.pg_get_expr(default_value.adbin, default_value.adrelid) AS default_expression,
           attribute.attnotnull AS is_not_null,
           attribute.attnum AS ordinal_position
         FROM pg_catalog.pg_attribute AS attribute
         LEFT JOIN pg_catalog.pg_attrdef AS default_value
           ON default_value.adrelid = attribute.attrelid
          AND default_value.adnum = attribute.attnum
         WHERE attribute.attrelid = 'remoteops.device_heartbeat_receipts'::pg_catalog.regclass
           AND attribute.attnum > 0
           AND NOT attribute.attisdropped
         ORDER BY attribute.attnum`,
      );
      expect(
        columns.rows.map((column) => ({
          column_name: column.column_name,
          data_type: column.data_type,
          default_expression:
            column.default_expression === null
              ? null
              : normaliseCatalogExpression(column.default_expression),
          is_not_null: column.is_not_null,
          ordinal_position: column.ordinal_position,
        })),
      ).toEqual([
        {
          column_name: "id",
          data_type: "uuid",
          default_expression: null,
          is_not_null: true,
          ordinal_position: 1,
        },
        {
          column_name: "organization_id",
          data_type: "uuid",
          default_expression: null,
          is_not_null: true,
          ordinal_position: 2,
        },
        {
          column_name: "device_id",
          data_type: "uuid",
          default_expression: null,
          is_not_null: true,
          ordinal_position: 3,
        },
        {
          column_name: "asset_id",
          data_type: "uuid",
          default_expression: null,
          is_not_null: true,
          ordinal_position: 4,
        },
        {
          column_name: "device_asset_binding_id",
          data_type: "uuid",
          default_expression: null,
          is_not_null: true,
          ordinal_position: 5,
        },
        {
          column_name: "credential_id",
          data_type: "uuid",
          default_expression: null,
          is_not_null: true,
          ordinal_position: 6,
        },
        {
          column_name: "received_at",
          data_type: "timestamp with time zone",
          default_expression: "clock_timestamp()",
          is_not_null: true,
          ordinal_position: 7,
        },
      ]);

      const receiptConstraints = await client.query<{
        constraint_name: string;
        constraint_type: string;
        referenced_columns: string[] | null;
        referenced_table: string | null;
        source_columns: string[];
      }>(
        `WITH constraint_columns AS (
           SELECT
             constraint_catalog.oid,
             array_agg(source_attribute.attname::text ORDER BY source_key.ordinality) AS source_columns,
             array_agg(referenced_attribute.attname::text ORDER BY source_key.ordinality)
               FILTER (WHERE referenced_attribute.attname IS NOT NULL) AS referenced_columns
           FROM pg_catalog.pg_constraint AS constraint_catalog
           JOIN LATERAL unnest(constraint_catalog.conkey) WITH ORDINALITY
             AS source_key(attnum, ordinality) ON true
           JOIN pg_catalog.pg_attribute AS source_attribute
             ON source_attribute.attrelid = constraint_catalog.conrelid
            AND source_attribute.attnum = source_key.attnum
           LEFT JOIN LATERAL unnest(constraint_catalog.confkey) WITH ORDINALITY
             AS referenced_key(attnum, ordinality)
             ON referenced_key.ordinality = source_key.ordinality
           LEFT JOIN pg_catalog.pg_attribute AS referenced_attribute
             ON referenced_attribute.attrelid = constraint_catalog.confrelid
            AND referenced_attribute.attnum = referenced_key.attnum
           GROUP BY constraint_catalog.oid
         )
         SELECT
           constraint_catalog.conname AS constraint_name,
           constraint_catalog.contype AS constraint_type,
           CASE
             WHEN constraint_catalog.confrelid = 0 THEN NULL
             ELSE constraint_catalog.confrelid::pg_catalog.regclass::text
           END AS referenced_table,
           constraint_columns.source_columns,
           constraint_columns.referenced_columns
         FROM pg_catalog.pg_constraint AS constraint_catalog
         JOIN constraint_columns ON constraint_columns.oid = constraint_catalog.oid
         WHERE constraint_catalog.conrelid = 'remoteops.device_heartbeat_receipts'::pg_catalog.regclass
           AND constraint_catalog.contype IN ('p', 'f')
         ORDER BY constraint_catalog.conname`,
      );
      expect(receiptConstraints.rows).toEqual([
        {
          constraint_name: "device_heartbeat_receipts_asset_scope_fk",
          constraint_type: "f",
          referenced_columns: ["organization_id", "id"],
          referenced_table: "remoteops.assets",
          source_columns: ["organization_id", "asset_id"],
        },
        {
          constraint_name: "device_heartbeat_receipts_binding_scope_fk",
          constraint_type: "f",
          referenced_columns: ["organization_id", "device_id", "asset_id", "id"],
          referenced_table: "remoteops.device_asset_bindings",
          source_columns: ["organization_id", "device_id", "asset_id", "device_asset_binding_id"],
        },
        {
          constraint_name: "device_heartbeat_receipts_credential_scope_fk",
          constraint_type: "f",
          referenced_columns: ["device_id", "id"],
          referenced_table: "remoteops.device_credentials",
          source_columns: ["device_id", "credential_id"],
        },
        {
          constraint_name: "device_heartbeat_receipts_device_scope_fk",
          constraint_type: "f",
          referenced_columns: ["organization_id", "id"],
          referenced_table: "remoteops.devices",
          source_columns: ["organization_id", "device_id"],
        },
        {
          constraint_name: "device_heartbeat_receipts_organization_id_fk",
          constraint_type: "f",
          referenced_columns: ["id"],
          referenced_table: "remoteops.organizations",
          source_columns: ["organization_id"],
        },
        {
          constraint_name: "device_heartbeat_receipts_pkey",
          constraint_type: "p",
          referenced_columns: null,
          referenced_table: null,
          source_columns: ["id"],
        },
      ]);

      const bindingScopeKey = await client.query<{
        constraint_name: string;
        constraint_type: string;
        source_columns: string[];
      }>(
        `SELECT
           constraint_catalog.conname AS constraint_name,
           constraint_catalog.contype AS constraint_type,
           array_agg(attribute.attname::text ORDER BY key_column.ordinality) AS source_columns
         FROM pg_catalog.pg_constraint AS constraint_catalog
         JOIN LATERAL unnest(constraint_catalog.conkey) WITH ORDINALITY
           AS key_column(attnum, ordinality) ON true
         JOIN pg_catalog.pg_attribute AS attribute
           ON attribute.attrelid = constraint_catalog.conrelid
          AND attribute.attnum = key_column.attnum
         WHERE constraint_catalog.conrelid = 'remoteops.device_asset_bindings'::pg_catalog.regclass
           AND constraint_catalog.conname = 'device_asset_bindings_organization_device_asset_id_key'
           AND constraint_catalog.contype = 'u'
         GROUP BY constraint_catalog.oid`,
      );
      expect(bindingScopeKey.rows).toEqual([
        {
          constraint_name: "device_asset_bindings_organization_device_asset_id_key",
          constraint_type: "u",
          source_columns: ["organization_id", "device_id", "asset_id", "id"],
        },
      ]);

      const receiptIndex = await client.query<{
        index_name: string;
        is_descending: boolean[];
        is_unique: boolean;
        key_columns: string[];
      }>(
        `SELECT
           index_class.relname AS index_name,
           index_catalog.indisunique AS is_unique,
           array_agg(attribute.attname::text ORDER BY index_key.ordinality) AS key_columns,
           array_agg((index_catalog.indoption[index_key.ordinality - 1] & 1) = 1
             ORDER BY index_key.ordinality) AS is_descending
         FROM pg_catalog.pg_index AS index_catalog
         JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_catalog.indexrelid
         JOIN LATERAL unnest(index_catalog.indkey) WITH ORDINALITY
           AS index_key(attnum, ordinality)
           ON index_key.ordinality <= index_catalog.indnkeyatts
         JOIN pg_catalog.pg_attribute AS attribute
           ON attribute.attrelid = index_catalog.indrelid
          AND attribute.attnum = index_key.attnum
         WHERE index_class.oid = to_regclass('remoteops.device_heartbeat_receipts_organization_device_received_at_idx')
         GROUP BY index_catalog.indexrelid, index_class.relname, index_catalog.indisunique`,
      );
      expect(receiptIndex.rows).toEqual([
        {
          index_name: "device_heartbeat_receipts_organization_device_received_at_idx",
          is_descending: [false, false, true],
          is_unique: false,
          key_columns: ["organization_id", "device_id", "received_at"],
        },
      ]);
    });
  });

  it("grants only the six application receipt INSERT columns and three presence SELECT columns to the runtime role", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    const syntheticVerifiers = createSyntheticVerifiers();

    await withSeededHeartbeatContexts(testPool, fixture, syntheticVerifiers, async (client) => {
      await expectReceiptRelation(client);

      const tablePrivileges = await client.query<{
        can_delete: boolean;
        can_insert_table: boolean;
        can_reference: boolean;
        can_select: boolean;
        can_trigger: boolean;
        can_truncate: boolean;
        can_update: boolean;
        owner: string;
        runtime_can_create_in_remoteops: boolean;
        runtime_is_owner_member: boolean;
        runtime_is_superuser: boolean;
      }>(
        `SELECT
           has_table_privilege('remoteops_runtime', 'remoteops.device_heartbeat_receipts', 'DELETE') AS can_delete,
           has_table_privilege('remoteops_runtime', 'remoteops.device_heartbeat_receipts', 'INSERT') AS can_insert_table,
           has_table_privilege('remoteops_runtime', 'remoteops.device_heartbeat_receipts', 'REFERENCES') AS can_reference,
           has_table_privilege('remoteops_runtime', 'remoteops.device_heartbeat_receipts', 'SELECT') AS can_select,
           has_table_privilege('remoteops_runtime', 'remoteops.device_heartbeat_receipts', 'TRIGGER') AS can_trigger,
           has_table_privilege('remoteops_runtime', 'remoteops.device_heartbeat_receipts', 'TRUNCATE') AS can_truncate,
           has_table_privilege('remoteops_runtime', 'remoteops.device_heartbeat_receipts', 'UPDATE') AS can_update,
           owner_role.rolname AS owner,
           has_schema_privilege('remoteops_runtime', 'remoteops', 'CREATE') AS runtime_can_create_in_remoteops,
           pg_has_role('remoteops_runtime', relation_class.relowner, 'MEMBER') AS runtime_is_owner_member,
           runtime_role.rolsuper AS runtime_is_superuser
         FROM pg_catalog.pg_class AS relation_class
         JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = relation_class.relowner
         JOIN pg_catalog.pg_roles AS runtime_role ON runtime_role.rolname = 'remoteops_runtime'
         WHERE relation_class.oid = 'remoteops.device_heartbeat_receipts'::pg_catalog.regclass`,
      );
      expect(tablePrivileges.rows).toEqual([
        {
          can_delete: false,
          can_insert_table: false,
          can_reference: false,
          can_select: false,
          can_trigger: false,
          can_truncate: false,
          can_update: false,
          owner: "remoteops_migrator",
          runtime_can_create_in_remoteops: false,
          runtime_is_owner_member: false,
          runtime_is_superuser: false,
        },
      ]);

      const columnPrivileges = await client.query<{
        can_insert: boolean;
        can_reference: boolean;
        can_select: boolean;
        can_update: boolean;
        column_name: string;
      }>(
        `SELECT
           attribute.attname AS column_name,
           has_column_privilege(
             'remoteops_runtime',
             'remoteops.device_heartbeat_receipts',
             attribute.attname,
             'INSERT'
           ) AS can_insert,
           has_column_privilege(
             'remoteops_runtime',
             'remoteops.device_heartbeat_receipts',
             attribute.attname,
             'REFERENCES'
           ) AS can_reference,
           has_column_privilege(
             'remoteops_runtime',
             'remoteops.device_heartbeat_receipts',
             attribute.attname,
             'SELECT'
           ) AS can_select,
           has_column_privilege(
             'remoteops_runtime',
             'remoteops.device_heartbeat_receipts',
             attribute.attname,
             'UPDATE'
           ) AS can_update
         FROM pg_catalog.pg_attribute AS attribute
         WHERE attribute.attrelid = 'remoteops.device_heartbeat_receipts'::pg_catalog.regclass
           AND attribute.attnum > 0
           AND NOT attribute.attisdropped
         ORDER BY attribute.attnum`,
      );
      expect(columnPrivileges.rows).toEqual([
        {
          can_insert: true,
          can_reference: false,
          can_select: false,
          can_update: false,
          column_name: "id",
        },
        {
          can_insert: true,
          can_reference: false,
          can_select: true,
          can_update: false,
          column_name: "organization_id",
        },
        {
          can_insert: true,
          can_reference: false,
          can_select: true,
          can_update: false,
          column_name: "device_id",
        },
        {
          can_insert: true,
          can_reference: false,
          can_select: false,
          can_update: false,
          column_name: "asset_id",
        },
        {
          can_insert: true,
          can_reference: false,
          can_select: false,
          can_update: false,
          column_name: "device_asset_binding_id",
        },
        {
          can_insert: true,
          can_reference: false,
          can_select: false,
          can_update: false,
          column_name: "credential_id",
        },
        {
          can_insert: false,
          can_reference: false,
          can_select: true,
          can_update: false,
          column_name: "received_at",
        },
      ]);

      const allowedPresenceColumns = await client.query(
        `SELECT organization_id, device_id, received_at
         FROM remoteops.device_heartbeat_receipts
         WHERE false`,
      );
      expect(allowedPresenceColumns.rows).toEqual([]);

      const deniedStatements: ReadonlyArray<{
        readonly savepoint: string;
        readonly statement: () => Promise<unknown>;
      }> = [
        {
          savepoint: "expected_received_at_insert_denial",
          statement: async () =>
            client.query(
              `INSERT INTO remoteops.device_heartbeat_receipts (
                 id,
                 organization_id,
                 device_id,
                 asset_id,
                 device_asset_binding_id,
                 credential_id,
                 received_at
               )
               VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())`,
              [
                fixture.receiptId,
                fixture.primary.organizationId,
                fixture.primary.deviceId,
                fixture.primary.assetId,
                fixture.primary.bindingId,
                fixture.primary.credentialId,
              ],
            ),
        },
        {
          savepoint: "expected_receipt_select_denial",
          statement: async () =>
            client.query("SELECT id FROM remoteops.device_heartbeat_receipts WHERE false"),
        },
        {
          savepoint: "expected_receipt_update_denial",
          statement: async () =>
            client.query(
              "UPDATE remoteops.device_heartbeat_receipts SET received_at = clock_timestamp() WHERE false",
            ),
        },
        {
          savepoint: "expected_receipt_delete_denial",
          statement: async () =>
            client.query("DELETE FROM remoteops.device_heartbeat_receipts WHERE false"),
        },
        {
          savepoint: "expected_receipt_truncate_denial",
          statement: async () => client.query("TRUNCATE remoteops.device_heartbeat_receipts"),
        },
        {
          savepoint: "expected_receipt_ddl_denial",
          statement: async () =>
            client.query(
              "ALTER TABLE remoteops.device_heartbeat_receipts ADD COLUMN runtime_ddl_probe uuid",
            ),
        },
      ];
      for (const deniedStatement of deniedStatements) {
        await expectDatabaseFailureWithinSavepoint(
          client,
          deniedStatement.savepoint,
          "42501",
          deniedStatement.statement,
        );
      }
    });
  });

  it("rejects every independent cross-context receipt mismatch with its named foreign key", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    const syntheticVerifiers = createSyntheticVerifiers();

    await withSeededHeartbeatContexts(testPool, fixture, syntheticVerifiers, async (client) => {
      const mismatches: ReadonlyArray<{
        readonly constraint: string;
        readonly receipt: HeartbeatReceiptInput;
        readonly savepoint: string;
      }> = [
        {
          constraint: "device_heartbeat_receipts_device_scope_fk",
          receipt: {
            ...receiptForContext(fixture.primary, randomUUID()),
            deviceId: fixture.secondary.deviceId,
          },
          savepoint: "expected_organization_device_mismatch",
        },
        {
          constraint: "device_heartbeat_receipts_asset_scope_fk",
          receipt: {
            ...receiptForContext(fixture.primary, randomUUID()),
            assetId: fixture.secondary.assetId,
          },
          savepoint: "expected_organization_asset_mismatch",
        },
        {
          constraint: "device_heartbeat_receipts_credential_scope_fk",
          receipt: {
            ...receiptForContext(fixture.primary, randomUUID()),
            credentialId: fixture.secondary.credentialId,
          },
          savepoint: "expected_device_credential_mismatch",
        },
        {
          constraint: "device_heartbeat_receipts_binding_scope_fk",
          receipt: {
            ...receiptForContext(fixture.primary, randomUUID()),
            bindingId: fixture.secondary.bindingId,
          },
          savepoint: "expected_exact_binding_context_mismatch",
        },
      ];

      for (const mismatch of mismatches) {
        await expectDatabaseFailureWithinSavepoint(
          client,
          mismatch.savepoint,
          "23503",
          async () => insertHeartbeatReceipt(client, mismatch.receipt),
          mismatch.constraint,
        );
      }
    });
  });

  it("locks only an exact active heartbeat context through the runtime function", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    const syntheticVerifiers = createSyntheticVerifiers();

    await withSeededHeartbeatContexts(testPool, fixture, syntheticVerifiers, async (client) => {
      let exactLock: { rows: Array<{ locked: boolean }> };
      try {
        exactLock = await client.query<{ locked: boolean }>(
          `SELECT remoteops.lock_active_heartbeat_context($1, $2, $3, $4, $5) AS locked`,
          [
            fixture.primary.organizationId,
            fixture.primary.deviceId,
            fixture.primary.assetId,
            fixture.primary.bindingId,
            fixture.primary.credentialId,
          ],
        );
      } catch (error) {
        throw new Error(
          `active heartbeat context lock failed with SQLSTATE ${databaseErrorCode(error) ?? "unknown"}: ${databaseErrorMessage(error) ?? "unknown database failure"}`,
          { cause: error },
        );
      }
      expect(exactLock.rows).toEqual([{ locked: true }]);

      const deniedInputs: ReadonlyArray<readonly [string, string, string, string, string]> = [
        [
          fixture.secondary.organizationId,
          fixture.primary.deviceId,
          fixture.primary.assetId,
          fixture.primary.bindingId,
          fixture.primary.credentialId,
        ],
        [
          fixture.primary.organizationId,
          randomUUID(),
          fixture.primary.assetId,
          fixture.primary.bindingId,
          fixture.primary.credentialId,
        ],
        [
          fixture.primary.organizationId,
          fixture.primary.deviceId,
          fixture.secondary.assetId,
          fixture.primary.bindingId,
          fixture.primary.credentialId,
        ],
        [
          fixture.primary.organizationId,
          fixture.primary.deviceId,
          fixture.primary.assetId,
          fixture.secondary.bindingId,
          fixture.primary.credentialId,
        ],
        [
          fixture.primary.organizationId,
          fixture.primary.deviceId,
          fixture.primary.assetId,
          fixture.primary.bindingId,
          fixture.secondary.credentialId,
        ],
        [
          fixture.invalidDevice.organizationId,
          fixture.invalidDevice.deviceId,
          fixture.invalidDevice.assetId,
          fixture.invalidDevice.bindingId,
          fixture.invalidDevice.credentialId,
        ],
        [
          fixture.inactiveAsset.organizationId,
          fixture.inactiveAsset.deviceId,
          fixture.inactiveAsset.assetId,
          fixture.inactiveAsset.bindingId,
          fixture.inactiveAsset.credentialId,
        ],
        [
          fixture.endedBinding.organizationId,
          fixture.endedBinding.deviceId,
          fixture.endedBinding.assetId,
          fixture.endedBinding.bindingId,
          fixture.endedBinding.credentialId,
        ],
        [
          fixture.revokedCredential.organizationId,
          fixture.revokedCredential.deviceId,
          fixture.revokedCredential.assetId,
          fixture.revokedCredential.bindingId,
          fixture.revokedCredential.credentialId,
        ],
      ];
      for (const input of deniedInputs) {
        const result = await client.query<{ locked: boolean }>(
          "SELECT remoteops.lock_active_heartbeat_context($1, $2, $3, $4, $5) AS locked",
          [...input],
        );
        expect(result.rows).toEqual([{ locked: false }]);
      }
    });
  });

  it("exposes only the exact static security-definer heartbeat lock boundary", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    const syntheticVerifiers = createSyntheticVerifiers();

    await withSeededHeartbeatContexts(testPool, fixture, syntheticVerifiers, async (client) => {
      const lockFunctionRegistration = await client.query<{ lock_function: string | null }>(
        `SELECT to_regprocedure(
           'remoteops.lock_active_heartbeat_context(uuid,uuid,uuid,uuid,uuid)'
         )::text AS lock_function`,
      );
      expect(lockFunctionRegistration.rows).toEqual([
        { lock_function: "remoteops.lock_active_heartbeat_context(uuid,uuid,uuid,uuid,uuid)" },
      ]);

      const lockFunction = await client.query<{
        definition: string;
        is_leakproof: boolean;
        is_security_definer: boolean;
        owner: string;
        proconfig: string[] | null;
        proparallel: string;
        provolatile: string;
        public_can_execute: boolean;
        runtime_can_execute: boolean;
      }>(
        `SELECT
           pg_catalog.pg_get_functiondef(procedure.oid) AS definition,
           procedure.proleakproof AS is_leakproof,
           procedure.prosecdef AS is_security_definer,
           owner_role.rolname AS owner,
           procedure.proconfig,
           procedure.proparallel,
           procedure.provolatile,
           EXISTS (
             SELECT 1
             FROM pg_catalog.aclexplode(
               COALESCE(procedure.proacl, pg_catalog.acldefault('f', procedure.proowner))
             ) AS privilege
             WHERE privilege.grantee = 0
               AND privilege.privilege_type = 'EXECUTE'
           ) AS public_can_execute,
           has_function_privilege('remoteops_runtime', procedure.oid, 'EXECUTE') AS runtime_can_execute
         FROM pg_catalog.pg_proc AS procedure
         JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = procedure.proowner
         WHERE procedure.oid =
           'remoteops.lock_active_heartbeat_context(uuid,uuid,uuid,uuid,uuid)'::pg_catalog.regprocedure`,
      );
      expect(lockFunction.rows).toHaveLength(1);
      const functionRow = lockFunction.rows[0];
      if (functionRow === undefined) {
        throw new Error("the active heartbeat context lock function was not found");
      }
      expect({
        is_leakproof: functionRow.is_leakproof,
        is_security_definer: functionRow.is_security_definer,
        owner: functionRow.owner,
        proconfig: functionRow.proconfig,
        proparallel: functionRow.proparallel,
        provolatile: functionRow.provolatile,
        public_can_execute: functionRow.public_can_execute,
        runtime_can_execute: functionRow.runtime_can_execute,
      }).toEqual({
        is_leakproof: false,
        is_security_definer: true,
        owner: "remoteops_migrator",
        proconfig: ["search_path=pg_catalog"],
        proparallel: "u",
        provolatile: "v",
        public_can_execute: false,
        runtime_can_execute: true,
      });

      const expectedLockSources = [
        "FROM remoteops.devices AS device",
        "FROM remoteops.assets AS asset",
        "FROM remoteops.device_asset_bindings AS binding",
        "FROM remoteops.device_credentials AS credential",
      ];
      const lockSourcePositions = expectedLockSources.map((source) =>
        functionRow.definition.indexOf(source),
      );
      expect(lockSourcePositions.every((position) => position >= 0)).toBe(true);
      expect(lockSourcePositions).toEqual(
        [...lockSourcePositions].sort((left, right) => left - right),
      );
      expect(functionRow.definition.match(/\bFOR SHARE\b/gu)?.length ?? 0).toBe(4);
      expect(functionRow.definition).not.toMatch(/\bEXECUTE\b/gu);

      const directLockStatements: ReadonlyArray<{
        readonly id: string;
        readonly table: "device_asset_bindings" | "devices";
      }> = [
        { id: fixture.primary.deviceId, table: "devices" },
        { id: fixture.primary.bindingId, table: "device_asset_bindings" },
      ];
      for (const directLock of directLockStatements) {
        for (const mode of ["SHARE", "UPDATE"] as const) {
          await expectDatabaseFailureWithinSavepoint(
            client,
            `expected_direct_${directLock.table}_${mode.toLocaleLowerCase("en-US")}_lock_denial`,
            "42501",
            async () =>
              client.query(
                `SELECT id FROM remoteops.${directLock.table} WHERE id = $1 FOR ${mode}`,
                [directLock.id],
              ),
          );
        }
      }
    });
  });
});
