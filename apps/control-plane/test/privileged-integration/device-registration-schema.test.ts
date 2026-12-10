import { randomUUID } from "node:crypto";

import { type Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import {
  asError,
  databaseErrorCode,
  expectDatabaseFailureWithinSavepoint,
  rollbackAndRelease,
  throwFailures,
} from "./support.js";

interface DeviceRegistrationFixture {
  readonly activeAssetAId: string;
  readonly activeAssetBId: string;
  readonly auditCompletionId: string;
  readonly auditRecoveryId: string;
  readonly bindingAId: string;
  readonly completedAttemptInitialId: string;
  readonly completedAttemptRecoveryId: string;
  readonly credentialAId: string;
  readonly credentialBId: string;
  readonly credentialInitialResultId: string;
  readonly credentialMissingBindingId: string;
  readonly credentialSameOrganizationId: string;
  readonly credentialSuccessorId: string;
  readonly credentialWrongBindingId: string;
  readonly deviceAId: string;
  readonly deviceBId: string;
  readonly deviceInitialResultId: string;
  readonly deviceMissingBindingId: string;
  readonly deviceSameOrganizationId: string;
  readonly deviceWrongBindingId: string;
  readonly inactiveAssetAId: string;
  readonly organizationAId: string;
  readonly organizationBId: string;
  readonly registrationRecordAId: string;
  readonly registrationRecordRecoveryId: string;
  readonly registrationRecordInitialResultId: string;
  readonly registrationRecordMissingBindingId: string;
  readonly registrationRecordWrongBindingId: string;
  readonly registrationRecordWrongRecoveryId: string;
  readonly userAId: string;
  readonly userBId: string;
}

function createFixture(): DeviceRegistrationFixture {
  return {
    activeAssetAId: randomUUID(),
    activeAssetBId: randomUUID(),
    auditCompletionId: randomUUID(),
    auditRecoveryId: randomUUID(),
    bindingAId: randomUUID(),
    completedAttemptInitialId: randomUUID(),
    completedAttemptRecoveryId: randomUUID(),
    credentialAId: randomUUID(),
    credentialBId: randomUUID(),
    credentialInitialResultId: randomUUID(),
    credentialMissingBindingId: randomUUID(),
    credentialSameOrganizationId: randomUUID(),
    credentialSuccessorId: randomUUID(),
    credentialWrongBindingId: randomUUID(),
    deviceAId: randomUUID(),
    deviceBId: randomUUID(),
    deviceInitialResultId: randomUUID(),
    deviceMissingBindingId: randomUUID(),
    deviceSameOrganizationId: randomUUID(),
    deviceWrongBindingId: randomUUID(),
    inactiveAssetAId: randomUUID(),
    organizationAId: randomUUID(),
    organizationBId: randomUUID(),
    registrationRecordAId: randomUUID(),
    registrationRecordRecoveryId: randomUUID(),
    registrationRecordInitialResultId: randomUUID(),
    registrationRecordMissingBindingId: randomUUID(),
    registrationRecordWrongBindingId: randomUUID(),
    registrationRecordWrongRecoveryId: randomUUID(),
    userAId: randomUUID(),
    userBId: randomUUID(),
  };
}

async function expectGeneratedRowsAbsent(fixture: DeviceRegistrationFixture): Promise<void> {
  let verificationPool: Pool | undefined;
  const teardownFailures: Error[] = [];

  try {
    verificationPool = createRuntimePool();
    const schema = await verificationPool.query<{ devices: string | null }>(
      "SELECT to_regclass('remoteops.devices')::text AS devices",
    );
    const [assets] = await Promise.all([
      verificationPool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM remoteops.assets
         WHERE id = ANY($1::uuid[]) OR organization_id = ANY($2::uuid[])`,
        [
          [fixture.activeAssetAId, fixture.activeAssetBId, fixture.inactiveAssetAId],
          [fixture.organizationAId, fixture.organizationBId],
        ],
      ),
    ]);

    expect(assets.rows[0]?.count).toBe("0");

    if (schema.rows[0]?.devices !== null) {
      const organizationIds = [fixture.organizationAId, fixture.organizationBId];
      const [devices, bindings, credentials, records, attempts, audits] = await Promise.all([
        verificationPool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM remoteops.devices WHERE organization_id = ANY($1::uuid[])",
          [organizationIds],
        ),
        verificationPool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM remoteops.device_asset_bindings WHERE organization_id = ANY($1::uuid[])",
          [organizationIds],
        ),
        verificationPool.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM remoteops.device_credentials credential
           JOIN remoteops.devices device ON device.id = credential.device_id
           WHERE device.organization_id = ANY($1::uuid[])`,
          [organizationIds],
        ),
        verificationPool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM remoteops.device_registration_records WHERE organization_id = ANY($1::uuid[])",
          [organizationIds],
        ),
        verificationPool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM remoteops.completed_registration_attempts WHERE organization_id = ANY($1::uuid[])",
          [organizationIds],
        ),
        verificationPool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM remoteops.device_lifecycle_audit_events WHERE organization_id = ANY($1::uuid[])",
          [organizationIds],
        ),
      ]);

      expect(devices.rows[0]?.count).toBe("0");
      expect(bindings.rows[0]?.count).toBe("0");
      expect(credentials.rows[0]?.count).toBe("0");
      expect(records.rows[0]?.count).toBe("0");
      expect(attempts.rows[0]?.count).toBe("0");
      expect(audits.rows[0]?.count).toBe("0");
    }
  } catch (error) {
    teardownFailures.push(
      asError(error, "device-registration schema generated-row absence verification failed"),
    );
  } finally {
    if (verificationPool !== undefined) {
      try {
        await verificationPool.end();
      } catch (error) {
        teardownFailures.push(
          asError(error, "device-registration schema verification pool shutdown failed"),
        );
      }
    }
  }

  try {
    await removeFixtureRoots(fixtureRoots(fixture));
  } catch (error) {
    teardownFailures.push(asError(error, "device-registration schema fixture root cleanup failed"));
  }

  let rootVerificationPool: Pool | undefined;
  try {
    rootVerificationPool = createRuntimePool();
    const [organizations, users] = await Promise.all([
      rootVerificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = ANY($1::uuid[])",
        [[fixture.organizationAId, fixture.organizationBId]],
      ),
      rootVerificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.users WHERE id = ANY($1::uuid[])",
        [[fixture.userAId, fixture.userBId]],
      ),
    ]);
    expect(organizations.rows[0]?.count).toBe("0");
    expect(users.rows[0]?.count).toBe("0");
  } catch (error) {
    teardownFailures.push(
      asError(error, "device-registration schema root absence verification failed"),
    );
  } finally {
    if (rootVerificationPool !== undefined) {
      try {
        await rootVerificationPool.end();
      } catch (error) {
        teardownFailures.push(
          asError(error, "device-registration schema root verification pool shutdown failed"),
        );
      }
    }
  }

  throwFailures(undefined, teardownFailures, "device-registration schema fixture cleanup");
}

function fixtureRoots(fixture: DeviceRegistrationFixture) {
  return {
    organizations: [
      { displayName: "Device registration organization A", id: fixture.organizationAId },
      { displayName: "Device registration organization B", id: fixture.organizationBId },
    ],
    users: [
      { displayName: "Device registration user A", id: fixture.userAId },
      { displayName: "Device registration user B", id: fixture.userBId },
    ],
  };
}

async function seedTenantRoots(
  client: PoolClient,
  fixture: DeviceRegistrationFixture,
): Promise<void> {
  await provisionFixtureRoots(fixtureRoots(fixture));
  await client.query(
    `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
     VALUES ($1, $2, $3, DEFAULT), ($4, $5, $6, true), ($7, $8, $9, false)`,
    [
      fixture.activeAssetAId,
      fixture.organizationAId,
      "Active asset A",
      fixture.activeAssetBId,
      fixture.organizationBId,
      "Active asset B",
      fixture.inactiveAssetAId,
      fixture.organizationAId,
      "Inactive asset A",
    ],
  );
}

async function assertSchemaIndexes(client: PoolClient): Promise<void> {
  const indexes = await client.query<{ indexname: string }>(
    `SELECT indexname
     FROM pg_indexes
     WHERE schemaname = 'remoteops'
       AND tablename IN (
         'device_asset_bindings',
         'device_credentials',
         'device_registration_records',
         'device_lifecycle_audit_events'
       )`,
  );
  const names = indexes.rows.map((row) => row.indexname);

  expect(names).toEqual(
    expect.arrayContaining([
      "device_asset_bindings_active_organization_asset_idx",
      "device_asset_bindings_one_active_per_device_idx",
      "device_credentials_one_active_per_device_idx",
      "device_lifecycle_audit_events_completion_semantic_idx",
      "device_lifecycle_audit_events_organization_occurred_at_idx",
      "device_registration_records_unconsumed_expires_at_idx",
    ]),
  );

  const constraints = await client.query<{ conname: string }>(
    `SELECT conname
     FROM pg_constraint
     WHERE connamespace = 'remoteops'::regnamespace
       AND conname = ANY($1::text[])`,
    [
      [
        "assets_organization_id_id_key",
        "devices_organization_id_id_key",
        "device_credentials_predecessor_unique",
        "device_registration_records_organization_id_id_key",
        "completed_registration_attempts_organization_id_id_key",
      ],
    ],
  );
  expect(constraints.rows.map((row) => row.conname).sort()).toEqual(
    [
      "assets_organization_id_id_key",
      "completed_registration_attempts_organization_id_id_key",
      "device_credentials_predecessor_unique",
      "device_registration_records_organization_id_id_key",
      "devices_organization_id_id_key",
    ].sort(),
  );
}

async function assertAuditSurface(client: PoolClient): Promise<void> {
  const columns = await client.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'remoteops'
       AND table_name = 'device_lifecycle_audit_events'
     ORDER BY ordinal_position`,
  );

  expect(columns.rows.map((row) => row.column_name)).toEqual([
    "id",
    "organization_id",
    "occurred_at",
    "actor_kind",
    "actor_user_id",
    "event_type",
    "outcome",
    "reason_code",
    "registration_record_id",
    "device_id",
    "credential_id",
    "completed_registration_attempt_id",
    "correlation_id",
  ]);
}

async function insertActiveDevice(
  client: PoolClient,
  id: string,
  organizationId: string,
): Promise<void> {
  await client.query(
    "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
    [id, organizationId],
  );
}

async function insertActiveBinding(
  client: PoolClient,
  organizationId: string,
  deviceId: string,
  assetId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), organizationId, deviceId, assetId],
  );
}

async function insertActiveCredential(
  client: PoolClient,
  id: string,
  deviceId: string,
  verifierSeed: number,
  predecessorCredentialId: string | null = null,
): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.device_credentials (
       id,
       device_id,
       secret_verifier,
       verifier_key_id,
       state,
       predecessor_credential_id
     )
     VALUES ($1, $2, $3, $4, 'active', $5)`,
    [id, deviceId, Buffer.alloc(32, verifierSeed), "v1", predecessorCredentialId],
  );
}

type RegistrationOperation = "credential-recovery" | "initial-device-enrollment";

interface RegistrationRecordInput {
  readonly id: string;
  readonly intendedAssetId: string;
  readonly operation: RegistrationOperation;
  readonly organizationId: string;
  readonly predecessorCredentialId?: string | null;
  readonly targetDeviceId?: string | null;
  readonly userId: string;
  readonly verifierSeed: number;
}

async function insertRegistrationRecord(
  client: PoolClient,
  input: RegistrationRecordInput,
): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.device_registration_records (
       id,
       organization_id,
       intended_asset_id,
       operation,
       target_device_id,
       predecessor_credential_id,
       material_selector,
       material_verifier,
       verifier_key_id,
       issuing_user_id,
       expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'v1', $9, CURRENT_TIMESTAMP + INTERVAL '1 hour')`,
    [
      input.id,
      input.organizationId,
      input.intendedAssetId,
      input.operation,
      input.targetDeviceId ?? null,
      input.predecessorCredentialId ?? null,
      randomUUID(),
      Buffer.alloc(32, input.verifierSeed),
      input.userId,
    ],
  );
}

interface CompletedAttemptInput {
  readonly credentialId: string;
  readonly deviceId: string;
  readonly id: string;
  readonly organizationId: string;
  readonly recordId: string;
}

async function insertCompletedAttempt(
  client: PoolClient,
  input: CompletedAttemptInput,
): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.completed_registration_attempts (
       id,
       organization_id,
       registration_record_id,
       enrollment_attempt_id,
       resulting_device_id,
       resulting_credential_id,
       recovery_expires_at
     )
     VALUES ($1, $2, $3, 'abcdefghijklmnopqrstuv', $4, $5, CURRENT_TIMESTAMP + INTERVAL '7 days')`,
    [input.id, input.organizationId, input.recordId, input.deviceId, input.credentialId],
  );
}

async function expectCompletionFailureAfterConsumption(
  client: PoolClient,
  savepoint: string,
  recordId: string,
  statement: () => Promise<unknown>,
): Promise<void> {
  await client.query(`SAVEPOINT ${savepoint}`);

  let primaryFailure: Error | undefined;
  try {
    await client.query(
      "UPDATE remoteops.device_registration_records SET consumed_at = CURRENT_TIMESTAMP WHERE id = $1",
      [recordId],
    );
    await statement();
    throw new Error("expected completed-attempt integrity enforcement to fail");
  } catch (error) {
    try {
      expect(databaseErrorCode(error)).toBe("23514");
    } catch (assertionError) {
      primaryFailure = asError(
        assertionError,
        "completed-attempt savepoint failure assertion failed",
      );
    }
  }

  const teardownFailures: Error[] = [];
  try {
    await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
  } catch (error) {
    teardownFailures.push(asError(error, "completed-attempt savepoint rollback failed"));
  }
  try {
    await client.query(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (error) {
    teardownFailures.push(asError(error, "completed-attempt savepoint release failed"));
  }
  throwFailures(primaryFailure, teardownFailures, "completed-attempt savepoint failure assertion");
}

describe("device registration schema and runtime grant boundary", () => {
  let pool: Pool | undefined;

  beforeAll(() => {
    pool = createRuntimePool();
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("enforces ownership, finite lifecycle coherence, bounded runtime privileges, and rollback cleanup", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    const completionBindingId = randomUUID();
    const completionCredentialId = randomUUID();
    const completionDeviceId = randomUUID();
    const crossPredecessorDeviceId = randomUUID();
    const recoveryConstraintCredentialId = randomUUID();
    let leasedClient: PoolClient | undefined;
    let transactionOpen = false;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      const client = await testPool.connect();
      leasedClient = client;
      await client.query("BEGIN");
      transactionOpen = true;
      await seedTenantRoots(client, fixture);

      const assetActivity = await client.query<{ id: string; is_active: boolean }>(
        "SELECT id, is_active FROM remoteops.assets WHERE id = ANY($1::uuid[]) ORDER BY id",
        [[fixture.activeAssetAId, fixture.inactiveAssetAId]],
      );
      expect(assetActivity.rows).toEqual(
        expect.arrayContaining([
          { id: fixture.activeAssetAId, is_active: true },
          { id: fixture.inactiveAssetAId, is_active: false },
        ]),
      );
      await assertSchemaIndexes(client);
      await assertAuditSurface(client);

      await client.query(
        `INSERT INTO remoteops.devices (id, organization_id, state)
         VALUES ($1, $2, 'active'), ($3, $4, 'active'), ($5, $2, 'active')`,
        [
          fixture.deviceAId,
          fixture.organizationAId,
          fixture.deviceBId,
          fixture.organizationBId,
          crossPredecessorDeviceId,
        ],
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_invalid_device_coherence",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.devices (id, organization_id, state)
             VALUES ($1, $2, 'invalid')`,
            [randomUUID(), fixture.organizationAId],
          ),
      );

      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_cross_tenant_binding",
        "23503",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
             VALUES ($1, $2, $3, $4)`,
            [randomUUID(), fixture.organizationAId, fixture.deviceAId, fixture.activeAssetBId],
          ),
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [fixture.bindingAId, fixture.organizationAId, fixture.deviceAId, fixture.activeAssetAId],
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_one_active_binding",
        "23505",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
             VALUES ($1, $2, $3, $4)`,
            [randomUUID(), fixture.organizationAId, fixture.deviceAId, fixture.activeAssetAId],
          ),
      );

      await client.query(
        `INSERT INTO remoteops.device_credentials (
           id,
           device_id,
           secret_verifier,
           verifier_key_id,
           state
         )
         VALUES ($1, $2, $3, $4, 'active'), ($5, $6, $7, $8, 'active')`,
        [
          fixture.credentialAId,
          fixture.deviceAId,
          Buffer.alloc(32, 1),
          "v1",
          fixture.credentialBId,
          fixture.deviceBId,
          Buffer.alloc(32, 2),
          "v1",
        ],
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_one_active_credential",
        "23505",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_credentials (
               id,
               device_id,
               secret_verifier,
               verifier_key_id,
               state
             )
             VALUES ($1, $2, $3, $4, 'active')`,
            [randomUUID(), fixture.deviceAId, Buffer.alloc(32, 3), "v1"],
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_revoked_credential_coherence",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_credentials (
               id,
               device_id,
               secret_verifier,
               verifier_key_id,
               state
             )
             VALUES ($1, $2, $3, $4, 'revoked')`,
            [randomUUID(), fixture.deviceAId, Buffer.alloc(32, 4), "v1"],
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_cross_device_predecessor",
        "23503",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_credentials (
               id,
               device_id,
               secret_verifier,
               verifier_key_id,
               state,
               predecessor_credential_id
             )
             VALUES ($1, $2, $3, $4, 'active', $5)`,
            [
              randomUUID(),
              crossPredecessorDeviceId,
              Buffer.alloc(32, 5),
              "v1",
              fixture.credentialBId,
            ],
          ),
      );

      const revokeCredential = await client.query(
        `UPDATE remoteops.device_credentials
         SET state = 'revoked', revoked_at = CURRENT_TIMESTAMP, revoked_by_user_id = $2
         WHERE id = $1`,
        [fixture.credentialAId, fixture.userAId],
      );
      expect(revokeCredential.rowCount).toBe(1);
      const retireVerifier = await client.query(
        `UPDATE remoteops.device_credentials
         SET secret_verifier = NULL, verifier_key_id = NULL, verifier_retired_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [fixture.credentialAId],
      );
      expect(retireVerifier.rowCount).toBe(1);
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_retired_verifier_restore_denial",
        "P0001",
        async () =>
          client.query(
            `UPDATE remoteops.device_credentials
             SET secret_verifier = $2, verifier_key_id = 'v1'
             WHERE id = $1`,
            [fixture.credentialAId, Buffer.alloc(32, 6)],
          ),
      );
      await insertActiveCredential(
        client,
        recoveryConstraintCredentialId,
        fixture.deviceAId,
        13,
        fixture.credentialAId,
      );

      await client.query(
        `INSERT INTO remoteops.device_registration_records (
           id,
           organization_id,
           intended_asset_id,
           operation,
           material_selector,
           material_verifier,
           verifier_key_id,
           issuing_user_id,
           expires_at
         )
         VALUES ($1, $2, $3, 'initial-device-enrollment', $4, $5, $6, $7, CURRENT_TIMESTAMP + INTERVAL '1 hour')`,
        [
          fixture.registrationRecordAId,
          fixture.organizationAId,
          fixture.activeAssetAId,
          randomUUID(),
          Buffer.alloc(32, 7),
          "v1",
          fixture.userAId,
        ],
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_cross_tenant_record_asset",
        "23503",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_registration_records (
               id,
               organization_id,
               intended_asset_id,
               operation,
               material_selector,
               material_verifier,
               verifier_key_id,
               issuing_user_id,
               expires_at
             )
             VALUES ($1, $2, $3, 'initial-device-enrollment', $4, $5, $6, $7, CURRENT_TIMESTAMP + INTERVAL '1 hour')`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.activeAssetBId,
              randomUUID(),
              Buffer.alloc(32, 8),
              "v1",
              fixture.userAId,
            ],
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_initial_record_target_denial",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_registration_records (
               id,
               organization_id,
               intended_asset_id,
               operation,
               target_device_id,
               material_selector,
               material_verifier,
               verifier_key_id,
               issuing_user_id,
               expires_at
             )
             VALUES ($1, $2, $3, 'initial-device-enrollment', $4, $5, $6, $7, $8, CURRENT_TIMESTAMP + INTERVAL '1 hour')`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.activeAssetAId,
              fixture.deviceAId,
              randomUUID(),
              Buffer.alloc(32, 9),
              "v1",
              fixture.userAId,
            ],
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_registration_expiry_denial",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_registration_records (
               id,
               organization_id,
               intended_asset_id,
               operation,
               material_selector,
               material_verifier,
               verifier_key_id,
               issuing_user_id,
               expires_at
             )
             VALUES ($1, $2, $3, 'initial-device-enrollment', $4, $5, $6, $7, CURRENT_TIMESTAMP)`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.activeAssetAId,
              randomUUID(),
              Buffer.alloc(32, 10),
              "v1",
              fixture.userAId,
            ],
          ),
      );
      await client.query(
        `INSERT INTO remoteops.device_registration_records (
           id,
           organization_id,
           intended_asset_id,
           operation,
           target_device_id,
           predecessor_credential_id,
           material_selector,
           material_verifier,
           verifier_key_id,
           issuing_user_id,
           expires_at
         )
         VALUES ($1, $2, $3, 'credential-recovery', $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP + INTERVAL '1 hour')`,
        [
          fixture.registrationRecordRecoveryId,
          fixture.organizationAId,
          fixture.activeAssetAId,
          fixture.deviceAId,
          fixture.credentialAId,
          randomUUID(),
          Buffer.alloc(32, 11),
          "v1",
          fixture.userAId,
        ],
      );
      const consumeRecord = await client.query(
        "UPDATE remoteops.device_registration_records SET consumed_at = CURRENT_TIMESTAMP WHERE id = $1",
        [fixture.registrationRecordAId],
      );
      expect(consumeRecord.rowCount).toBe(1);
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_registration_unconsume_denial",
        "P0001",
        async () =>
          client.query(
            "UPDATE remoteops.device_registration_records SET consumed_at = NULL WHERE id = $1",
            [fixture.registrationRecordAId],
          ),
      );
      const consumeRecoveryConstraintRecord = await client.query(
        "UPDATE remoteops.device_registration_records SET consumed_at = CURRENT_TIMESTAMP WHERE id = $1",
        [fixture.registrationRecordRecoveryId],
      );
      expect(consumeRecoveryConstraintRecord.rowCount).toBe(1);

      await client.query(
        `INSERT INTO remoteops.devices (id, organization_id, state)
         VALUES ($1, $2, 'active')`,
        [completionDeviceId, fixture.organizationAId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [completionBindingId, fixture.organizationAId, completionDeviceId, fixture.activeAssetAId],
      );
      await client.query(
        `INSERT INTO remoteops.device_credentials (
           id,
           device_id,
           secret_verifier,
           verifier_key_id,
           state
         )
         VALUES ($1, $2, $3, $4, 'active')`,
        [completionCredentialId, completionDeviceId, Buffer.alloc(32, 12), "v1"],
      );
      await client.query(
        `INSERT INTO remoteops.completed_registration_attempts (
           id,
           organization_id,
           registration_record_id,
           enrollment_attempt_id,
           resulting_device_id,
           resulting_credential_id,
           recovery_expires_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP + INTERVAL '7 days')`,
        [
          fixture.completedAttemptInitialId,
          fixture.organizationAId,
          fixture.registrationRecordAId,
          "abcdefghijklmnopqrstuv",
          completionDeviceId,
          completionCredentialId,
        ],
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_attempt_grammar_denial",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.completed_registration_attempts (
               id,
               organization_id,
               registration_record_id,
               enrollment_attempt_id,
               resulting_device_id,
               resulting_credential_id,
               recovery_expires_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP + INTERVAL '7 days')`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.registrationRecordRecoveryId,
              "abcdefghijklmnopqrstu",
              fixture.deviceAId,
              recoveryConstraintCredentialId,
            ],
          ),
        "completed_registration_attempts_enrollment_attempt_id_check",
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_attempt_maximum_length_denial",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.completed_registration_attempts (
               id,
               organization_id,
               registration_record_id,
               enrollment_attempt_id,
               resulting_device_id,
               resulting_credential_id,
               recovery_expires_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP + INTERVAL '7 days')`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.registrationRecordRecoveryId,
              "a".repeat(129),
              fixture.deviceAId,
              recoveryConstraintCredentialId,
            ],
          ),
        "completed_registration_attempts_enrollment_attempt_id_check",
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_attempt_expiry_denial",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.completed_registration_attempts (
               id,
               organization_id,
               registration_record_id,
               enrollment_attempt_id,
               resulting_device_id,
               resulting_credential_id,
               completed_at,
               recovery_expires_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.registrationRecordRecoveryId,
              "abcdefghijklmnopqrstuv",
              fixture.deviceAId,
              recoveryConstraintCredentialId,
            ],
          ),
        "completed_registration_attempts_recovery_expiry_check",
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_completed_attempt_cross_tenant_device",
        "23503",
        async () =>
          client.query(
            `INSERT INTO remoteops.completed_registration_attempts (
               id,
               organization_id,
               registration_record_id,
               enrollment_attempt_id,
               resulting_device_id,
               resulting_credential_id,
               recovery_expires_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP + INTERVAL '7 days')`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.registrationRecordRecoveryId,
              "abcdefghijklmnopqrstuv",
              fixture.deviceBId,
              fixture.credentialBId,
            ],
          ),
      );

      await client.query(
        `INSERT INTO remoteops.device_lifecycle_audit_events (
           id,
           organization_id,
           actor_kind,
           event_type,
           outcome,
           reason_code,
           registration_record_id,
           device_id,
           credential_id,
           completed_registration_attempt_id,
           correlation_id
         )
         VALUES ($1, $2, 'device', 'initial-enrollment-completed', 'succeeded', 'none', $3, $4, $5, $6, $7),
                ($8, $2, 'device', 'idempotent-recovery-confirmed', 'succeeded', 'none', $3, $4, $5, $6, $9)`,
        [
          fixture.auditCompletionId,
          fixture.organizationAId,
          fixture.registrationRecordAId,
          completionDeviceId,
          completionCredentialId,
          fixture.completedAttemptInitialId,
          randomUUID(),
          fixture.auditRecoveryId,
          randomUUID(),
        ],
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_duplicate_completion_audit",
        "23505",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_lifecycle_audit_events (
               id,
               organization_id,
               actor_kind,
               event_type,
               outcome,
               reason_code,
               registration_record_id,
               device_id,
               credential_id,
               completed_registration_attempt_id,
               correlation_id
             )
             VALUES ($1, $2, 'device', 'initial-enrollment-completed', 'succeeded', 'none', $3, $4, $5, $6, $7)`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.registrationRecordAId,
              completionDeviceId,
              completionCredentialId,
              fixture.completedAttemptInitialId,
              randomUUID(),
            ],
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_finite_audit_event_type",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_lifecycle_audit_events (
               id,
               organization_id,
               actor_kind,
               event_type,
               outcome,
               reason_code,
               correlation_id
             )
             VALUES ($1, $2, 'system', 'arbitrary-secret-payload', 'succeeded', 'none', $3)`,
            [randomUUID(), fixture.organizationAId, randomUUID()],
          ),
      );

      const deniedRuntimeStatements: ReadonlyArray<{
        readonly savepoint: string;
        readonly statement: () => Promise<unknown>;
      }> = [
        {
          savepoint: "expected_asset_activity_update_denial",
          statement: async () =>
            client.query("UPDATE remoteops.assets SET is_active = false WHERE id = $1", [
              fixture.activeAssetAId,
            ]),
        },
        {
          savepoint: "expected_device_ownership_update_denial",
          statement: async () =>
            client.query("UPDATE remoteops.devices SET organization_id = $2 WHERE id = $1", [
              fixture.deviceAId,
              fixture.organizationBId,
            ]),
        },
        {
          savepoint: "expected_binding_retarget_denial",
          statement: async () =>
            client.query("UPDATE remoteops.device_asset_bindings SET asset_id = $2 WHERE id = $1", [
              fixture.bindingAId,
              fixture.inactiveAssetAId,
            ]),
        },
        {
          savepoint: "expected_record_ownership_update_denial",
          statement: async () =>
            client.query(
              "UPDATE remoteops.device_registration_records SET organization_id = $2 WHERE id = $1",
              [fixture.registrationRecordAId, fixture.organizationBId],
            ),
        },
        {
          savepoint: "expected_credential_device_update_denial",
          statement: async () =>
            client.query("UPDATE remoteops.device_credentials SET device_id = $2 WHERE id = $1", [
              fixture.credentialAId,
              fixture.deviceBId,
            ]),
        },
        {
          savepoint: "expected_audit_update_denial",
          statement: async () =>
            client.query(
              "UPDATE remoteops.device_lifecycle_audit_events SET reason_code = 'policy-denied' WHERE id = $1",
              [fixture.auditCompletionId],
            ),
        },
        {
          savepoint: "expected_audit_delete_denial",
          statement: async () =>
            client.query("DELETE FROM remoteops.device_lifecycle_audit_events WHERE id = $1", [
              fixture.auditCompletionId,
            ]),
        },
        {
          savepoint: "expected_device_truncate_denial",
          statement: async () => client.query("TRUNCATE TABLE remoteops.devices"),
        },
        {
          savepoint: "expected_device_ddl_denial",
          statement: async () =>
            client.query(
              `CREATE TABLE remoteops.runtime_device_registration_${randomUUID().replaceAll("-", "_")} (id integer)`,
            ),
        },
      ];
      for (const deniedRuntimeStatement of deniedRuntimeStatements) {
        await expectDatabaseFailureWithinSavepoint(
          client,
          deniedRuntimeStatement.savepoint,
          "42501",
          deniedRuntimeStatement.statement,
        );
      }

      await client.query("ROLLBACK");
      transactionOpen = false;
    } catch (error) {
      primaryFailure = asError(error, "device-registration schema lifecycle behavior failed");
    } finally {
      await rollbackAndRelease(leasedClient, transactionOpen, teardownFailures);
      try {
        await expectGeneratedRowsAbsent(fixture);
      } catch (error) {
        teardownFailures.push(asError(error, "device-registration schema fixture cleanup failed"));
      }
    }

    throwFailures(
      primaryFailure,
      teardownFailures,
      "device-registration schema lifecycle behavior",
    );
  });

  it("enforces credential, completion, and completion-audit integrity guards through the runtime role", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    let leasedClient: PoolClient | undefined;
    let transactionOpen = false;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      const client = await testPool.connect();
      leasedClient = client;
      await client.query("BEGIN");
      transactionOpen = true;
      await seedTenantRoots(client, fixture);

      await insertActiveDevice(client, fixture.deviceAId, fixture.organizationAId);
      await insertActiveBinding(
        client,
        fixture.organizationAId,
        fixture.deviceAId,
        fixture.activeAssetAId,
      );
      await insertActiveCredential(client, fixture.credentialAId, fixture.deviceAId, 21);
      await client.query(
        `UPDATE remoteops.device_credentials
         SET state = 'revoked', revoked_at = CURRENT_TIMESTAMP, revoked_by_user_id = $2
         WHERE id = $1`,
        [fixture.credentialAId, fixture.userAId],
      );

      const selfPredecessorId = randomUUID();
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_active_self_predecessor_denial",
        "23514",
        async () =>
          insertActiveCredential(
            client,
            selfPredecessorId,
            fixture.deviceAId,
            22,
            selfPredecessorId,
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_revoked_insert_predecessor_poisoning_denial",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_credentials (
               id,
               device_id,
               secret_verifier,
               verifier_key_id,
               state,
               revoked_at,
               revoked_by_user_id,
               predecessor_credential_id
             )
             VALUES ($1, $2, $3, 'v1', 'revoked', CURRENT_TIMESTAMP, $4, $5)`,
            [
              randomUUID(),
              fixture.deviceAId,
              Buffer.alloc(32, 23),
              fixture.userAId,
              fixture.credentialAId,
            ],
          ),
      );
      await insertActiveCredential(
        client,
        fixture.credentialSuccessorId,
        fixture.deviceAId,
        24,
        fixture.credentialAId,
      );

      await insertActiveDevice(client, fixture.deviceSameOrganizationId, fixture.organizationAId);
      await insertActiveBinding(
        client,
        fixture.organizationAId,
        fixture.deviceSameOrganizationId,
        fixture.activeAssetAId,
      );
      await insertActiveCredential(
        client,
        fixture.credentialSameOrganizationId,
        fixture.deviceSameOrganizationId,
        25,
      );
      await insertActiveDevice(client, fixture.deviceWrongBindingId, fixture.organizationAId);
      await insertActiveBinding(
        client,
        fixture.organizationAId,
        fixture.deviceWrongBindingId,
        fixture.inactiveAssetAId,
      );
      await insertActiveCredential(
        client,
        fixture.credentialWrongBindingId,
        fixture.deviceWrongBindingId,
        26,
      );
      await insertActiveDevice(client, fixture.deviceMissingBindingId, fixture.organizationAId);
      await insertActiveCredential(
        client,
        fixture.credentialMissingBindingId,
        fixture.deviceMissingBindingId,
        27,
      );
      await insertActiveDevice(client, fixture.deviceInitialResultId, fixture.organizationAId);
      await insertActiveBinding(
        client,
        fixture.organizationAId,
        fixture.deviceInitialResultId,
        fixture.activeAssetAId,
      );
      await insertActiveCredential(
        client,
        fixture.credentialInitialResultId,
        fixture.deviceInitialResultId,
        28,
      );

      await insertRegistrationRecord(client, {
        id: fixture.registrationRecordAId,
        intendedAssetId: fixture.activeAssetAId,
        operation: "initial-device-enrollment",
        organizationId: fixture.organizationAId,
        userId: fixture.userAId,
        verifierSeed: 29,
      });
      await insertRegistrationRecord(client, {
        id: fixture.registrationRecordRecoveryId,
        intendedAssetId: fixture.activeAssetAId,
        operation: "credential-recovery",
        organizationId: fixture.organizationAId,
        predecessorCredentialId: fixture.credentialAId,
        targetDeviceId: fixture.deviceAId,
        userId: fixture.userAId,
        verifierSeed: 30,
      });
      await insertRegistrationRecord(client, {
        id: fixture.registrationRecordWrongRecoveryId,
        intendedAssetId: fixture.activeAssetAId,
        operation: "credential-recovery",
        organizationId: fixture.organizationAId,
        predecessorCredentialId: fixture.credentialAId,
        targetDeviceId: fixture.deviceAId,
        userId: fixture.userAId,
        verifierSeed: 31,
      });
      await insertRegistrationRecord(client, {
        id: fixture.registrationRecordWrongBindingId,
        intendedAssetId: fixture.activeAssetAId,
        operation: "initial-device-enrollment",
        organizationId: fixture.organizationAId,
        userId: fixture.userAId,
        verifierSeed: 32,
      });
      await insertRegistrationRecord(client, {
        id: fixture.registrationRecordMissingBindingId,
        intendedAssetId: fixture.activeAssetAId,
        operation: "initial-device-enrollment",
        organizationId: fixture.organizationAId,
        userId: fixture.userAId,
        verifierSeed: 33,
      });
      await insertRegistrationRecord(client, {
        id: fixture.registrationRecordInitialResultId,
        intendedAssetId: fixture.activeAssetAId,
        operation: "initial-device-enrollment",
        organizationId: fixture.organizationAId,
        userId: fixture.userAId,
        verifierSeed: 34,
      });

      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_consumed_at_insert_denial",
        "42501",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_registration_records (
               id,
               organization_id,
               intended_asset_id,
               operation,
               material_selector,
               material_verifier,
               verifier_key_id,
               issuing_user_id,
               expires_at,
               consumed_at
             )
             VALUES ($1, $2, $3, 'initial-device-enrollment', $4, $5, 'v1', $6, CURRENT_TIMESTAMP + INTERVAL '1 hour', CURRENT_TIMESTAMP)`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.activeAssetAId,
              randomUUID(),
              Buffer.alloc(32, 35),
              fixture.userAId,
            ],
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_created_at_insert_denial",
        "42501",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_registration_records (
               id,
               organization_id,
               intended_asset_id,
               operation,
               material_selector,
               material_verifier,
               verifier_key_id,
               issuing_user_id,
               created_at,
               expires_at
             )
             VALUES ($1, $2, $3, 'initial-device-enrollment', $4, $5, 'v1', $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + INTERVAL '1 hour')`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.activeAssetAId,
              randomUUID(),
              Buffer.alloc(32, 36),
              fixture.userAId,
            ],
          ),
      );

      await client.query("SAVEPOINT expected_consumed_record_without_completed_attempt");
      let consumedRecordSavepointFailure: Error | undefined;
      try {
        await client.query(
          "UPDATE remoteops.device_registration_records SET consumed_at = CURRENT_TIMESTAMP WHERE id = $1",
          [fixture.registrationRecordAId],
        );
        await client.query("SET CONSTRAINTS ALL IMMEDIATE");
        throw new Error("expected a consumed record without a completed attempt to fail");
      } catch (error) {
        try {
          expect(databaseErrorCode(error)).toBe("23514");
        } catch (assertionError) {
          consumedRecordSavepointFailure = asError(
            assertionError,
            "consumed-record savepoint failure assertion failed",
          );
        }
      }
      const consumedRecordSavepointTeardownFailures: Error[] = [];
      try {
        await client.query(
          "ROLLBACK TO SAVEPOINT expected_consumed_record_without_completed_attempt",
        );
      } catch (error) {
        consumedRecordSavepointTeardownFailures.push(
          asError(error, "consumed-record savepoint rollback failed"),
        );
      }
      try {
        await client.query("RELEASE SAVEPOINT expected_consumed_record_without_completed_attempt");
      } catch (error) {
        consumedRecordSavepointTeardownFailures.push(
          asError(error, "consumed-record savepoint release failed"),
        );
      }
      throwFailures(
        consumedRecordSavepointFailure,
        consumedRecordSavepointTeardownFailures,
        "consumed-record savepoint failure assertion",
      );

      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_completed_attempt_on_unconsumed_record_denial",
        "23514",
        async () =>
          insertCompletedAttempt(client, {
            credentialId: fixture.credentialSuccessorId,
            deviceId: fixture.deviceAId,
            id: randomUUID(),
            organizationId: fixture.organizationAId,
            recordId: fixture.registrationRecordRecoveryId,
          }),
      );
      await expectCompletionFailureAfterConsumption(
        client,
        "expected_same_organization_wrong_recovery_result_denial",
        fixture.registrationRecordWrongRecoveryId,
        async () =>
          insertCompletedAttempt(client, {
            credentialId: fixture.credentialSameOrganizationId,
            deviceId: fixture.deviceSameOrganizationId,
            id: randomUUID(),
            organizationId: fixture.organizationAId,
            recordId: fixture.registrationRecordWrongRecoveryId,
          }),
      );
      await expectCompletionFailureAfterConsumption(
        client,
        "expected_wrong_active_binding_denial",
        fixture.registrationRecordWrongBindingId,
        async () =>
          insertCompletedAttempt(client, {
            credentialId: fixture.credentialWrongBindingId,
            deviceId: fixture.deviceWrongBindingId,
            id: randomUUID(),
            organizationId: fixture.organizationAId,
            recordId: fixture.registrationRecordWrongBindingId,
          }),
      );
      await expectCompletionFailureAfterConsumption(
        client,
        "expected_missing_active_binding_denial",
        fixture.registrationRecordMissingBindingId,
        async () =>
          insertCompletedAttempt(client, {
            credentialId: fixture.credentialMissingBindingId,
            deviceId: fixture.deviceMissingBindingId,
            id: randomUUID(),
            organizationId: fixture.organizationAId,
            recordId: fixture.registrationRecordMissingBindingId,
          }),
      );

      await client.query(
        "UPDATE remoteops.device_registration_records SET consumed_at = CURRENT_TIMESTAMP WHERE id = $1",
        [fixture.registrationRecordInitialResultId],
      );
      await insertCompletedAttempt(client, {
        credentialId: fixture.credentialInitialResultId,
        deviceId: fixture.deviceInitialResultId,
        id: fixture.completedAttemptInitialId,
        organizationId: fixture.organizationAId,
        recordId: fixture.registrationRecordInitialResultId,
      });
      await client.query(
        "UPDATE remoteops.device_registration_records SET consumed_at = CURRENT_TIMESTAMP WHERE id = $1",
        [fixture.registrationRecordWrongRecoveryId],
      );
      await insertCompletedAttempt(client, {
        credentialId: fixture.credentialSuccessorId,
        deviceId: fixture.deviceAId,
        id: fixture.completedAttemptRecoveryId,
        organizationId: fixture.organizationAId,
        recordId: fixture.registrationRecordWrongRecoveryId,
      });
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_completion_audit_missing_references_denial",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_lifecycle_audit_events (
               id,
               organization_id,
               actor_kind,
               event_type,
               outcome,
               reason_code,
               completed_registration_attempt_id,
               correlation_id
             )
             VALUES ($1, $2, 'system', 'initial-enrollment-completed', 'succeeded', 'none', $3, $4)`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.completedAttemptInitialId,
              randomUUID(),
            ],
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_completion_audit_mismatched_result_denial",
        "23503",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_lifecycle_audit_events (
               id,
               organization_id,
               actor_kind,
               event_type,
               outcome,
               reason_code,
               registration_record_id,
               device_id,
               credential_id,
               completed_registration_attempt_id,
               correlation_id
             )
             VALUES ($1, $2, 'device', 'idempotent-recovery-confirmed', 'succeeded', 'none', $3, $4, $5, $6, $7)`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.registrationRecordInitialResultId,
              fixture.deviceAId,
              fixture.credentialSuccessorId,
              fixture.completedAttemptRecoveryId,
              randomUUID(),
            ],
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_noncompletion_completed_attempt_denial",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_lifecycle_audit_events (
               id,
               organization_id,
               actor_kind,
               event_type,
               outcome,
               reason_code,
               completed_registration_attempt_id,
               correlation_id
             )
             VALUES ($1, $2, 'system', 'credential-issued', 'succeeded', 'none', $3, $4)`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.completedAttemptInitialId,
              randomUUID(),
            ],
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_denied_completion_audit_outcome_denial",
        "23514",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_lifecycle_audit_events (
               id,
               organization_id,
               actor_kind,
               event_type,
               outcome,
               reason_code,
               registration_record_id,
               device_id,
               credential_id,
               completed_registration_attempt_id,
               correlation_id
             )
             VALUES ($1, $2, 'device', 'initial-enrollment-completed', 'denied', 'policy-denied', $3, $4, $5, $6, $7)`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.registrationRecordInitialResultId,
              fixture.deviceInitialResultId,
              fixture.credentialInitialResultId,
              fixture.completedAttemptInitialId,
              randomUUID(),
            ],
          ),
        "device_audit_completion_outcome_check",
      );

      await client.query(
        `INSERT INTO remoteops.device_lifecycle_audit_events (
           id,
           organization_id,
           actor_kind,
           event_type,
           outcome,
           reason_code,
           registration_record_id,
           device_id,
           credential_id,
           completed_registration_attempt_id,
           correlation_id
         )
         VALUES ($1, $2, 'device', 'initial-enrollment-completed', 'succeeded', 'none', $3, $4, $5, $6, $7),
                ($8, $2, 'device', 'idempotent-recovery-confirmed', 'succeeded', 'none', $9, $10, $11, $12, $13)`,
        [
          fixture.auditCompletionId,
          fixture.organizationAId,
          fixture.registrationRecordInitialResultId,
          fixture.deviceInitialResultId,
          fixture.credentialInitialResultId,
          fixture.completedAttemptInitialId,
          randomUUID(),
          fixture.auditRecoveryId,
          fixture.registrationRecordWrongRecoveryId,
          fixture.deviceAId,
          fixture.credentialSuccessorId,
          fixture.completedAttemptRecoveryId,
          randomUUID(),
        ],
      );
      await expectDatabaseFailureWithinSavepoint(
        client,
        "expected_duplicate_completion_audit_semantic_denial",
        "23505",
        async () =>
          client.query(
            `INSERT INTO remoteops.device_lifecycle_audit_events (
               id,
               organization_id,
               actor_kind,
               event_type,
               outcome,
               reason_code,
               registration_record_id,
               device_id,
               credential_id,
               completed_registration_attempt_id,
               correlation_id
             )
             VALUES ($1, $2, 'device', 'initial-enrollment-completed', 'succeeded', 'none', $3, $4, $5, $6, $7)`,
            [
              randomUUID(),
              fixture.organizationAId,
              fixture.registrationRecordInitialResultId,
              fixture.deviceInitialResultId,
              fixture.credentialInitialResultId,
              fixture.completedAttemptInitialId,
              randomUUID(),
            ],
          ),
      );

      await client.query("ROLLBACK");
      transactionOpen = false;
    } catch (error) {
      primaryFailure = asError(error, "device-registration schema integrity behavior failed");
    } finally {
      await rollbackAndRelease(leasedClient, transactionOpen, teardownFailures);
      try {
        await expectGeneratedRowsAbsent(fixture);
      } catch (error) {
        teardownFailures.push(asError(error, "device-registration schema fixture cleanup failed"));
      }
    }

    throwFailures(
      primaryFailure,
      teardownFailures,
      "device-registration schema integrity behavior",
    );
  });

  it("exposes only an exact active device and binding lock through the runtime role", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    const endedBindingDeviceId = randomUUID();
    const invalidDeviceId = randomUUID();
    let leasedClient: PoolClient | undefined;
    let transactionOpen = false;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      const client = await testPool.connect();
      leasedClient = client;
      await client.query("BEGIN");
      transactionOpen = true;
      await seedTenantRoots(client, fixture);

      await insertActiveDevice(client, fixture.deviceAId, fixture.organizationAId);
      await insertActiveBinding(
        client,
        fixture.organizationAId,
        fixture.deviceAId,
        fixture.activeAssetAId,
      );
      await client.query(
        `INSERT INTO remoteops.devices (
           id,
           organization_id,
           state,
           invalidated_at,
           invalidated_by_user_id
         )
         VALUES ($1, $2, 'invalid', CURRENT_TIMESTAMP, $3), ($4, $2, 'active', NULL, NULL)`,
        [invalidDeviceId, fixture.organizationAId, fixture.userAId, endedBindingDeviceId],
      );
      await insertActiveBinding(
        client,
        fixture.organizationAId,
        invalidDeviceId,
        fixture.activeAssetAId,
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (
           id,
           organization_id,
           device_id,
           asset_id,
           activated_at,
           ended_at
         )
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP - INTERVAL '1 minute', CURRENT_TIMESTAMP)`,
        [randomUUID(), fixture.organizationAId, endedBindingDeviceId, fixture.activeAssetAId],
      );

      const exactLock = await client.query<{ locked: boolean }>(
        "SELECT remoteops.lock_active_device_binding($1, $2, $3) AS locked",
        [fixture.organizationAId, fixture.deviceAId, fixture.activeAssetAId],
      );
      expect(exactLock.rows).toEqual([{ locked: true }]);

      const deniedLockInputs: ReadonlyArray<[string, string, string]> = [
        [fixture.organizationBId, fixture.deviceAId, fixture.activeAssetAId],
        [fixture.organizationAId, randomUUID(), fixture.activeAssetAId],
        [fixture.organizationAId, fixture.deviceAId, fixture.inactiveAssetAId],
        [fixture.organizationAId, fixture.deviceAId, randomUUID()],
        [fixture.organizationAId, invalidDeviceId, fixture.activeAssetAId],
        [fixture.organizationAId, endedBindingDeviceId, fixture.activeAssetAId],
      ];
      for (const input of deniedLockInputs) {
        const result = await client.query<{ locked: boolean }>(
          "SELECT remoteops.lock_active_device_binding($1, $2, $3) AS locked",
          input,
        );
        expect(result.rows).toHaveLength(1);
        expect(result.rows[0]).toEqual({ locked: false });
      }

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
           pg_get_functiondef(procedure.oid) AS definition,
           procedure.proleakproof AS is_leakproof,
           procedure.prosecdef AS is_security_definer,
           owner_role.rolname AS owner,
           procedure.proconfig,
           procedure.proparallel,
           procedure.provolatile,
           EXISTS (
             SELECT 1
             FROM aclexplode(COALESCE(procedure.proacl, acldefault('f', procedure.proowner))) AS privilege
             WHERE privilege.grantee = 0
               AND privilege.privilege_type = 'EXECUTE'
           ) AS public_can_execute,
           has_function_privilege('remoteops_runtime', procedure.oid, 'EXECUTE') AS runtime_can_execute
         FROM pg_proc AS procedure
         JOIN pg_roles AS owner_role ON owner_role.oid = procedure.proowner
         WHERE procedure.oid = 'remoteops.lock_active_device_binding(uuid,uuid,uuid)'::regprocedure`,
      );
      expect(lockFunction.rows).toHaveLength(1);
      const functionRow = lockFunction.rows[0];
      if (functionRow === undefined) {
        throw new Error("the active device and binding lock function was not found");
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
      expect(functionRow.definition).toContain("FROM remoteops.devices AS device");
      expect(functionRow.definition).toContain("FROM remoteops.device_asset_bindings AS binding");
      expect(functionRow.definition.match(/FOR SHARE/g)).toHaveLength(2);
      expect(functionRow.definition).not.toMatch(/\bEXECUTE\b/);

      const directLockStatements: ReadonlyArray<{
        readonly savepoint: string;
        readonly statement: () => Promise<unknown>;
      }> = [
        {
          savepoint: "expected_direct_device_share_lock_denial",
          statement: async () =>
            client.query("SELECT id FROM remoteops.devices WHERE id = $1 FOR SHARE", [
              fixture.deviceAId,
            ]),
        },
        {
          savepoint: "expected_direct_device_update_lock_denial",
          statement: async () =>
            client.query("SELECT id FROM remoteops.devices WHERE id = $1 FOR UPDATE", [
              fixture.deviceAId,
            ]),
        },
        {
          savepoint: "expected_direct_binding_share_lock_denial",
          statement: async () =>
            client.query(
              "SELECT id FROM remoteops.device_asset_bindings WHERE device_id = $1 FOR SHARE",
              [fixture.deviceAId],
            ),
        },
        {
          savepoint: "expected_direct_binding_update_lock_denial",
          statement: async () =>
            client.query(
              "SELECT id FROM remoteops.device_asset_bindings WHERE device_id = $1 FOR UPDATE",
              [fixture.deviceAId],
            ),
        },
      ];
      for (const directLockStatement of directLockStatements) {
        await expectDatabaseFailureWithinSavepoint(
          client,
          directLockStatement.savepoint,
          "42501",
          directLockStatement.statement,
        );
      }

      await client.query("ROLLBACK");
      transactionOpen = false;
    } catch (error) {
      primaryFailure = asError(error, "device-registration schema locking behavior failed");
    } finally {
      await rollbackAndRelease(leasedClient, transactionOpen, teardownFailures);
      try {
        await expectGeneratedRowsAbsent(fixture);
      } catch (error) {
        teardownFailures.push(asError(error, "device-registration schema fixture cleanup failed"));
      }
    }

    throwFailures(primaryFailure, teardownFailures, "device-registration schema locking behavior");
  });
});
