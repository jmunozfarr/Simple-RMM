import { randomUUID } from "node:crypto";

import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { afterAll, afterEach, beforeAll, expect } from "vitest";

import type { CredentialRevocationService } from "../../../src/app.js";
import { createRuntimePool } from "../../../src/database/runtime-pool.js";
import type { SqlQueryable } from "../../../src/database/sql-queryable.js";
import type { TransactionRunner } from "../../../src/device-registration/service.js";
import {
  disposeHighEntropySecret,
  type HighEntropySecret,
  parseHighEntropySecret,
} from "../../../src/device-registration/validation.js";
import type { parseEnrollmentAttemptId } from "../../../src/device-registration/validation.js";
import type { createDeviceRegistrationVerifier } from "../../../src/device-registration/verifier.js";

import { provisionFixtureRoots, removeFixtureRoots } from "../fixture-roots.js";
import { asError } from "../support.js";

export interface EnrollmentFixture {
  readonly assetId: string;
  readonly organizationId: string;
  readonly recordId: string;
  readonly selector: string;
  readonly userId: string;
}

export type CredentialRevocationServiceFactory = (dependencies: {
  readonly transactionRunner: ReturnType<typeof createSavepointTransactionRunner>;
  readonly uuidFactory: () => string;
}) => CredentialRevocationService;

export const unavailableCredentialRevocationService = {
  revoke: () => Promise.resolve(undefined),
};

export const unavailableCredentialRecoveryAuthorizationService = {
  authorize: () => Promise.resolve(undefined),
};

function throwPrimaryAndTeardownFailures(
  primaryFailure: Error,
  teardownFailures: readonly Error[],
  message: string,
): never {
  if (teardownFailures.length > 0) {
    throw new AggregateError(
      [primaryFailure, ...teardownFailures],
      `${message} and teardown failed`,
    );
  }
  throw primaryFailure;
}

function throwTeardownFailures(teardownFailures: readonly Error[], message: string): void {
  if (teardownFailures.length === 1) {
    const [failure] = teardownFailures;
    if (failure !== undefined) {
      throw failure;
    }
  }
  if (teardownFailures.length > 1) {
    throw new AggregateError(teardownFailures, `${message} teardown failed`);
  }
}

export interface DeviceRegistrationTestTeardownStep {
  readonly label: string;
  readonly operation: () => void | Promise<void>;
}

export interface DeviceRegistrationTestTeardown {
  readonly app?: { close(): Promise<void> } | undefined;
  readonly fixtureCleanup?: readonly DeviceRegistrationTestTeardownStep[];
  readonly sensitiveValueCleanup?: readonly DeviceRegistrationTestTeardownStep[];
  readonly transaction?: { rollbackAndRelease(): Promise<void> } | undefined;
}

async function runTeardownSteps(
  steps: readonly DeviceRegistrationTestTeardownStep[],
  teardownFailures: Error[],
): Promise<void> {
  for (const step of steps) {
    try {
      await step.operation();
    } catch (error) {
      teardownFailures.push(asError(error, `${step.label} failed`));
    }
  }
}

export async function runDeviceRegistrationTest(
  operation: () => Promise<void>,
  createTeardown: () => DeviceRegistrationTestTeardown,
  message: string,
): Promise<void> {
  let primaryFailure: Error | undefined;
  const teardownFailures: Error[] = [];

  try {
    await operation();
  } catch (error) {
    primaryFailure = asError(error, message);
  }

  let teardown: DeviceRegistrationTestTeardown | undefined;
  try {
    teardown = createTeardown();
  } catch (error) {
    teardownFailures.push(asError(error, "device-registration teardown creation failed"));
  }
  await runTeardownSteps(teardown?.sensitiveValueCleanup ?? [], teardownFailures);
  try {
    disposeTrackedSensitiveValues(trackedHighEntropySecrets, trackedBuffers);
  } catch (error) {
    teardownFailures.push(
      asError(error, "device-registration tracked sensitive value cleanup failed"),
    );
  }
  if (teardown?.app !== undefined) {
    try {
      await teardown.app.close();
    } catch (error) {
      teardownFailures.push(asError(error, "device-registration application shutdown failed"));
    }
  }
  if (teardown?.transaction !== undefined) {
    try {
      await teardown.transaction.rollbackAndRelease();
    } catch (error) {
      teardownFailures.push(asError(error, "device-registration test transaction cleanup failed"));
    }
  }
  await runTeardownSteps(teardown?.fixtureCleanup ?? [], teardownFailures);

  if (primaryFailure !== undefined) {
    throwPrimaryAndTeardownFailures(primaryFailure, teardownFailures, message);
  }
  throwTeardownFailures(teardownFailures, message);
}

const trackedBuffers = new Set<Buffer>();
const trackedHighEntropySecrets = new Set<HighEntropySecret>();
const pendingFixtures = new Set<EnrollmentFixture>();
const pendingTransactions = new Set<{ rollbackAndRelease(): Promise<void> }>();

export const trackedBufferFrom: typeof Buffer.from = ((...args: Parameters<typeof Buffer.from>) => {
  // Reflect.apply supplies Buffer as the explicit receiver for this overload-preserving wrapper.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const buffer = Reflect.apply(Buffer.from, Buffer, args) as Buffer;
  trackedBuffers.add(buffer);
  return buffer;
}) as typeof Buffer.from;

export const trackedBufferAlloc: typeof Buffer.alloc = ((
  ...args: Parameters<typeof Buffer.alloc>
) => {
  // Reflect.apply supplies Buffer as the explicit receiver for this overload-preserving wrapper.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const buffer = Reflect.apply(Buffer.alloc, Buffer, args) as Buffer;
  trackedBuffers.add(buffer);
  return buffer;
}) as typeof Buffer.alloc;

export function parseTrackedHighEntropySecret(value: unknown): HighEntropySecret {
  const secret = parseHighEntropySecret(value);
  trackedHighEntropySecrets.add(secret);
  return secret;
}

export function disposeTrackedSensitiveValues(
  highEntropySecrets: Set<HighEntropySecret>,
  buffers: Set<Buffer>,
  disposeSecret: (secret: HighEntropySecret) => void = disposeHighEntropySecret,
): void {
  const teardownFailures: Error[] = [];

  try {
    for (const secret of highEntropySecrets) {
      try {
        disposeSecret(secret);
      } catch (error) {
        teardownFailures.push(asError(error, "device-registration secret disposal failed"));
      }
    }

    for (const buffer of buffers) {
      try {
        buffer.fill(0);
      } catch (error) {
        teardownFailures.push(asError(error, "device-registration buffer cleanup failed"));
      }
    }
  } finally {
    highEntropySecrets.clear();
    buffers.clear();
  }

  throwTeardownFailures(teardownFailures, "device-registration test cleanup");
}

afterEach(async () => {
  const teardownFailures: Error[] = [];

  try {
    disposeTrackedSensitiveValues(trackedHighEntropySecrets, trackedBuffers);
  } catch (error) {
    teardownFailures.push(
      asError(error, "device-registration tracked sensitive value cleanup failed"),
    );
  }
  for (const transaction of pendingTransactions) {
    try {
      await transaction.rollbackAndRelease();
    } catch (error) {
      teardownFailures.push(
        asError(error, "device-registration emergency transaction cleanup failed"),
      );
    }
  }
  for (const fixture of pendingFixtures) {
    try {
      await expectFixtureAbsent(fixture);
    } catch (error) {
      teardownFailures.push(asError(error, "device-registration emergency fixture cleanup failed"));
    }
  }

  throwTeardownFailures(teardownFailures, "device-registration afterEach cleanup");
});

export function createFixture(): EnrollmentFixture {
  return {
    assetId: randomUUID(),
    organizationId: randomUUID(),
    recordId: randomUUID(),
    selector: randomUUID(),
    userId: randomUUID(),
  };
}

export interface SqlTextObserver {
  observe(sqlText: string): void;
}

export function createObservingSqlQueryable(
  client: PoolClient,
  sqlTextObserver: SqlTextObserver,
): SqlQueryable {
  return {
    query<Row extends QueryResultRow>(
      sqlText: string,
      values?: unknown[],
    ): Promise<QueryResult<Row>> {
      sqlTextObserver.observe(sqlText);
      return client.query<Row>(sqlText, values);
    },
  };
}

export function createSavepointTransactionRunner(
  client: PoolClient,
  sqlTextObserver?: SqlTextObserver,
): TransactionRunner & {
  activeSavepointCount(): number;
} {
  let nextSavepoint = 0;
  let activeSavepoints = 0;
  const transactionClient =
    sqlTextObserver === undefined ? client : createObservingSqlQueryable(client, sqlTextObserver);

  return {
    activeSavepointCount(): number {
      return activeSavepoints;
    },
    async run<Result>(
      operation: (transactionClient: SqlQueryable) => Promise<Result>,
    ): Promise<Result> {
      const savepoint = `device_registration_${nextSavepoint}`;
      nextSavepoint += 1;
      await client.query(`SAVEPOINT ${savepoint}`);
      activeSavepoints += 1;

      let primaryFailure: Error | undefined;
      try {
        const result = await operation(transactionClient);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        activeSavepoints -= 1;
        return result;
      } catch (error) {
        primaryFailure = asError(error, "device-registration savepoint operation failed");
      }

      const teardownFailures: Error[] = [];
      try {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      } catch (error) {
        teardownFailures.push(asError(error, "device-registration savepoint rollback failed"));
      }
      try {
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        activeSavepoints -= 1;
      } catch (error) {
        teardownFailures.push(asError(error, "device-registration savepoint release failed"));
      }

      throwPrimaryAndTeardownFailures(
        primaryFailure ?? new Error("device-registration savepoint operation failed"),
        teardownFailures,
        "device-registration savepoint operation",
      );
    },
  };
}

export function createRedirectingDeviceBindingLockTransactionRunner(
  client: PoolClient,
  unavailableDeviceId: string,
): TransactionRunner & {
  activeSavepointCount(): number;
} {
  let nextSavepoint = 0;
  let activeSavepoints = 0;
  const transactionClient: SqlQueryable = {
    query<Row extends QueryResultRow>(
      sqlText: string,
      values?: unknown[],
    ): Promise<QueryResult<Row>> {
      if (!sqlText.includes("SELECT remoteops.lock_active_device_binding")) {
        return client.query<Row>(sqlText, values);
      }
      if (values === undefined || values.length !== 3) {
        throw new Error("the recovery lifecycle lock did not use its exact three arguments");
      }

      return client.query<Row>(sqlText, [values[0], unavailableDeviceId, values[2]]);
    },
  };

  return {
    activeSavepointCount(): number {
      return activeSavepoints;
    },
    async run<Result>(
      operation: (transactionClient: SqlQueryable) => Promise<Result>,
    ): Promise<Result> {
      const savepoint = `redirected_device_registration_${nextSavepoint}`;
      nextSavepoint += 1;
      await client.query(`SAVEPOINT ${savepoint}`);
      activeSavepoints += 1;

      let primaryFailure: Error | undefined;
      try {
        const result = await operation(transactionClient);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        activeSavepoints -= 1;
        return result;
      } catch (error) {
        primaryFailure = asError(
          error,
          "redirected device-registration savepoint operation failed",
        );
      }

      const teardownFailures: Error[] = [];
      try {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      } catch (error) {
        teardownFailures.push(
          asError(error, "redirected device-registration savepoint rollback failed"),
        );
      }
      try {
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        activeSavepoints -= 1;
      } catch (error) {
        teardownFailures.push(
          asError(error, "redirected device-registration savepoint release failed"),
        );
      }

      throwPrimaryAndTeardownFailures(
        primaryFailure ?? new Error("redirected device-registration savepoint operation failed"),
        teardownFailures,
        "redirected device-registration savepoint operation",
      );
    },
  };
}

export function createAuditInsertAttemptObserver(): SqlTextObserver & {
  credentialIssuedInsertAttemptCount(): number;
  initialEnrollmentCompletedInsertAttemptCount(): number;
} {
  let credentialIssuedInsertAttempts = 0;
  let initialEnrollmentCompletedInsertAttempts = 0;

  return {
    credentialIssuedInsertAttemptCount(): number {
      return credentialIssuedInsertAttempts;
    },
    initialEnrollmentCompletedInsertAttemptCount(): number {
      return initialEnrollmentCompletedInsertAttempts;
    },
    observe(sqlText: string): void {
      if (!sqlText.includes("INSERT INTO remoteops.device_lifecycle_audit_events")) {
        return;
      }

      if (sqlText.includes("'initial-enrollment-completed'")) {
        initialEnrollmentCompletedInsertAttempts += 1;
      }
      if (sqlText.includes("'credential-issued'")) {
        credentialIssuedInsertAttempts += 1;
      }
    },
  };
}

export async function seedFixture(
  client: PoolClient,
  fixture: EnrollmentFixture,
  options: { readonly isActive?: boolean } = {},
): Promise<void> {
  await provisionFixtureRoots(fixtureRoots(fixture));
  pendingFixtures.add(fixture);
  await client.query(
    `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
     VALUES ($1, $2, 'Device enrollment integration asset', $3)`,
    [fixture.assetId, fixture.organizationId, options.isActive ?? true],
  );
}

function fixtureRoots(fixture: EnrollmentFixture) {
  return {
    memberships: [{ organizationId: fixture.organizationId, userId: fixture.userId }],
    organizations: [
      { displayName: "Device enrollment integration organization", id: fixture.organizationId },
    ],
    users: [{ displayName: "Device enrollment integration issuing user", id: fixture.userId }],
  };
}

export interface InitialRegistrationRecordOptions {
  readonly expiresAfter?: string;
  readonly verifierKeyId?: string;
}

export async function seedInitialRegistrationRecord(
  client: PoolClient,
  fixture: EnrollmentFixture,
  verifier: ReturnType<typeof createDeviceRegistrationVerifier>,
  registrationSecret: ReturnType<typeof parseHighEntropySecret>,
  options: InitialRegistrationRecordOptions = {},
): Promise<void> {
  const materialVerifier = verifier.createRegistrationMaterialVerifier(
    fixture.selector,
    registrationSecret,
  );

  try {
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
       VALUES ($1, $2, $3, 'initial-device-enrollment', $4, $5, $6, $7, clock_timestamp() + $8::interval)`,
      [
        fixture.recordId,
        fixture.organizationId,
        fixture.assetId,
        fixture.selector,
        materialVerifier,
        options.verifierKeyId ?? verifier.keyId,
        fixture.userId,
        options.expiresAfter ?? "1 hour",
      ],
    );
  } finally {
    materialVerifier.fill(0);
  }
}

export interface ConsumedInitialEnrollmentResult {
  readonly bindingId: string;
  readonly completedAttemptId: string;
  readonly completionAuditEventId: string;
  readonly credentialId: string;
  readonly credentialIssuedAuditEventId: string;
  readonly deviceId: string;
}

export interface ConsumedInitialEnrollmentResultOptions {
  readonly completedAtOffset: string;
  readonly expiresAtOffset: string;
  readonly recoveryExpiresAtOffset: string;
}

export async function seedConsumedInitialEnrollmentResult(
  client: PoolClient,
  fixture: EnrollmentFixture,
  verifier: ReturnType<typeof createDeviceRegistrationVerifier>,
  registrationSecret: ReturnType<typeof parseHighEntropySecret>,
  credentialSecret: ReturnType<typeof parseHighEntropySecret>,
  enrollmentAttemptId: ReturnType<typeof parseEnrollmentAttemptId>,
  options: ConsumedInitialEnrollmentResultOptions,
): Promise<ConsumedInitialEnrollmentResult> {
  const result = {
    bindingId: randomUUID(),
    completedAttemptId: randomUUID(),
    completionAuditEventId: randomUUID(),
    credentialId: randomUUID(),
    credentialIssuedAuditEventId: randomUUID(),
    deviceId: randomUUID(),
  };
  const correlationId = randomUUID();
  const materialVerifier = verifier.createRegistrationMaterialVerifier(
    fixture.selector,
    registrationSecret,
  );
  const credentialVerifier = verifier.createDeviceCredentialVerifier(
    result.credentialId,
    credentialSecret,
  );

  try {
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
       VALUES ($1, $2, $3, 'initial-device-enrollment', $4, $5, $6, $7, clock_timestamp() + $8::interval)`,
      [
        fixture.recordId,
        fixture.organizationId,
        fixture.assetId,
        fixture.selector,
        materialVerifier,
        verifier.keyId,
        fixture.userId,
        options.expiresAtOffset,
      ],
    );
    await client.query(
      `INSERT INTO remoteops.devices (id, organization_id, state)
       VALUES ($1, $2, 'active')`,
      [result.deviceId, fixture.organizationId],
    );
    await client.query(
      `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
       VALUES ($1, $2, $3, $4)`,
      [result.bindingId, fixture.organizationId, result.deviceId, fixture.assetId],
    );
    await client.query(
      `INSERT INTO remoteops.device_credentials (
         id,
         device_id,
         secret_verifier,
         verifier_key_id,
         state,
         predecessor_credential_id
       )
       VALUES ($1, $2, $3, $4, 'active', NULL)`,
      [result.credentialId, result.deviceId, credentialVerifier, verifier.keyId],
    );
    const consumedRecord = await client.query<{ id: string }>(
      `WITH completion AS (
         SELECT clock_timestamp() + $2::interval AS completed_at
       )
       UPDATE remoteops.device_registration_records AS record
       SET consumed_at = completion.completed_at
       FROM completion
       WHERE record.id = $1
         AND record.consumed_at IS NULL
       RETURNING record.id`,
      [fixture.recordId, options.completedAtOffset],
    );
    if (consumedRecord.rows[0]?.id !== fixture.recordId) {
      throw new Error("the consumed initial enrollment fixture did not consume its record");
    }
    const completedAttempt = await client.query<{ id: string }>(
      `WITH completion AS (
         SELECT
           clock_timestamp() + $7::interval AS completed_at,
           clock_timestamp() + $8::interval AS recovery_expires_at
       )
       INSERT INTO remoteops.completed_registration_attempts (
         id,
         organization_id,
         registration_record_id,
         enrollment_attempt_id,
         resulting_device_id,
         resulting_credential_id,
         completed_at,
         recovery_expires_at
       )
       SELECT $1, $2, $3, $4, $5, $6, completion.completed_at, completion.recovery_expires_at
       FROM completion
       RETURNING id`,
      [
        result.completedAttemptId,
        fixture.organizationId,
        fixture.recordId,
        enrollmentAttemptId,
        result.deviceId,
        result.credentialId,
        options.completedAtOffset,
        options.recoveryExpiresAtOffset,
      ],
    );
    if (completedAttempt.rows[0]?.id !== result.completedAttemptId) {
      throw new Error(
        "the consumed initial enrollment fixture did not return its completed attempt",
      );
    }
    await client.query(
      `INSERT INTO remoteops.device_lifecycle_audit_events (
         id,
         organization_id,
         occurred_at,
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
       VALUES ($1, $2, clock_timestamp() + $3::interval, 'device', 'initial-enrollment-completed', 'succeeded', 'none', $4, $5, $6, $7, $8)`,
      [
        result.completionAuditEventId,
        fixture.organizationId,
        options.completedAtOffset,
        fixture.recordId,
        result.deviceId,
        result.credentialId,
        result.completedAttemptId,
        correlationId,
      ],
    );
    await client.query(
      `INSERT INTO remoteops.device_lifecycle_audit_events (
         id,
         organization_id,
         occurred_at,
         actor_kind,
         event_type,
         outcome,
         reason_code,
         registration_record_id,
         device_id,
         credential_id,
         correlation_id
       )
       VALUES ($1, $2, clock_timestamp() + $3::interval, 'system', 'credential-issued', 'succeeded', 'none', $4, $5, $6, $7)`,
      [
        result.credentialIssuedAuditEventId,
        fixture.organizationId,
        options.completedAtOffset,
        fixture.recordId,
        result.deviceId,
        result.credentialId,
        correlationId,
      ],
    );

    return result;
  } finally {
    materialVerifier.fill(0);
    credentialVerifier.fill(0);
  }
}

export interface FixtureAbsenceOptions {
  readonly additionalAssetIds?: readonly string[];
  readonly bindingIds?: readonly string[];
  readonly credentialIds?: readonly string[];
  readonly deviceIds?: readonly string[];
  readonly registrationRecordIds?: readonly string[];
}

export async function expectFixtureAbsent(
  fixture: EnrollmentFixture,
  options: FixtureAbsenceOptions = {},
): Promise<void> {
  const teardownFailures: Error[] = [];
  const assetIds = [fixture.assetId, ...(options.additionalAssetIds ?? [])];
  const registrationRecordIds = [fixture.recordId, ...(options.registrationRecordIds ?? [])];
  let verificationPool: Pool | undefined;

  try {
    verificationPool = createRuntimePool();
    const [
      assets,
      records,
      devices,
      bindings,
      credentials,
      attempts,
      audits,
      directDevices,
      directBindings,
      directCredentials,
    ] = await Promise.all([
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.assets WHERE id = ANY($1::uuid[])",
        [assetIds],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_registration_records WHERE id = ANY($1::uuid[])",
        [registrationRecordIds],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.devices WHERE organization_id = $1",
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_asset_bindings WHERE organization_id = $1",
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM remoteops.device_credentials AS credential
           JOIN remoteops.devices AS device ON device.id = credential.device_id
           WHERE device.organization_id = $1`,
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.completed_registration_attempts WHERE organization_id = $1",
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1",
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.devices WHERE id = ANY($1::uuid[])",
        [options.deviceIds ?? []],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_asset_bindings WHERE id = ANY($1::uuid[])",
        [options.bindingIds ?? []],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_credentials WHERE id = ANY($1::uuid[])",
        [options.credentialIds ?? []],
      ),
    ]);

    for (const query of [
      assets,
      records,
      devices,
      bindings,
      credentials,
      attempts,
      audits,
      directDevices,
      directBindings,
      directCredentials,
    ]) {
      expect(query.rows[0]?.count).toBe("0");
    }
  } catch (error) {
    teardownFailures.push(
      asError(error, "device-registration fixture absence verification failed"),
    );
  } finally {
    if (verificationPool !== undefined) {
      try {
        await verificationPool.end();
      } catch (error) {
        teardownFailures.push(
          asError(error, "device-registration verification pool shutdown failed"),
        );
      }
    }
  }

  try {
    await removeFixtureRoots(fixtureRoots(fixture));
  } catch (error) {
    teardownFailures.push(asError(error, "device-registration fixture root cleanup failed"));
  }

  let rootVerificationPool: Pool | undefined;
  try {
    rootVerificationPool = createRuntimePool();
    const [organizations, users, memberships] = await Promise.all([
      rootVerificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = $1",
        [fixture.organizationId],
      ),
      rootVerificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.users WHERE id = $1",
        [fixture.userId],
      ),
      rootVerificationPool.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM remoteops.organization_memberships
          WHERE organization_id = $1 OR user_id = $2`,
        [fixture.organizationId, fixture.userId],
      ),
    ]);

    for (const query of [organizations, users, memberships]) {
      expect(query.rows[0]?.count).toBe("0");
    }
  } catch (error) {
    teardownFailures.push(
      asError(error, "device-registration fixture root absence verification failed"),
    );
  } finally {
    if (rootVerificationPool !== undefined) {
      try {
        await rootVerificationPool.end();
      } catch (error) {
        teardownFailures.push(
          asError(error, "device-registration root verification pool shutdown failed"),
        );
      }
    }
  }

  throwTeardownFailures(teardownFailures, "device-registration fixture cleanup");
  pendingFixtures.delete(fixture);
}

export async function expectUnconsumedRecordWithoutLifecycleRows(
  client: PoolClient,
  fixture: EnrollmentFixture,
): Promise<void> {
  const result = await client.query<{
    attempts: string;
    audits: string;
    bindings: string;
    credentials: string;
    devices: string;
    record_is_unconsumed: boolean;
  }>(
    `SELECT
       (SELECT consumed_at IS NULL FROM remoteops.device_registration_records WHERE id = $1) AS record_is_unconsumed,
       (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $2) AS devices,
       (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $2) AS bindings,
       (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $2) AS credentials,
       (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS attempts,
       (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1) AS audits`,
    [fixture.recordId, fixture.organizationId],
  );

  expect(result.rows[0]).toEqual({
    attempts: "0",
    audits: "0",
    bindings: "0",
    credentials: "0",
    devices: "0",
    record_is_unconsumed: true,
  });
}

export async function expectGenericEnrollmentDenial(
  completion: Promise<unknown>,
  secretMarkers: readonly Buffer[],
): Promise<void> {
  let caught: unknown;

  try {
    await completion;
  } catch (error) {
    caught = error;
  }

  expect(caught).toMatchObject({
    message: "initial enrollment denied",
    name: "InitialDeviceEnrollmentDeniedError",
  });
  const errorSurface =
    caught instanceof Error
      ? JSON.stringify(caught, Object.getOwnPropertyNames(caught))
      : JSON.stringify(caught);
  const errorSurfaceContainsSecretMarker = secretMarkers.some((marker) =>
    errorSurface.includes(marker.toString("utf8")),
  );
  expect(errorSurfaceContainsSecretMarker).toBe(false);
}

export interface ConsumedInitialRecoveryStateExpectations {
  readonly activeBindings?: string;
  readonly activeCredentials?: string;
  readonly credentialState?: string;
  readonly credentials?: string;
  readonly deviceState?: string;
  readonly devices?: string;
}

export async function expectConsumedInitialRecoveryRemainsUnchanged(
  client: PoolClient,
  fixture: EnrollmentFixture,
  initialResult: ConsumedInitialEnrollmentResult,
  enrollmentAttemptId: ReturnType<typeof parseEnrollmentAttemptId>,
  expectations: ConsumedInitialRecoveryStateExpectations = {},
): Promise<void> {
  const lifecycle = await client.query<{
    active_bindings: string;
    active_credentials: string;
    attempts: string;
    audits: string;
    binding_id: string;
    completed_attempt_id: string;
    completed_credential_id: string;
    completed_device_id: string;
    completed_enrollment_attempt_id: string;
    credential_id: string;
    credential_state: string;
    credentials: string;
    device_id: string;
    device_state: string;
    devices: string;
    event_types: string[];
    recovery_confirmation_audits: string;
    record_is_consumed: boolean;
  }>(
    `SELECT
       record.consumed_at IS NOT NULL AS record_is_consumed,
       attempt.id AS completed_attempt_id,
       attempt.enrollment_attempt_id AS completed_enrollment_attempt_id,
       attempt.resulting_device_id AS completed_device_id,
       attempt.resulting_credential_id AS completed_credential_id,
       device.id AS device_id,
       device.state AS device_state,
       binding.id AS binding_id,
       credential.id AS credential_id,
       credential.state AS credential_state,
       (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $2) AS devices,
       (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $2) AS active_bindings,
       (SELECT count(*)::text FROM remoteops.device_credentials AS result_credential JOIN remoteops.devices AS result_device ON result_device.id = result_credential.device_id WHERE result_device.organization_id = $2) AS credentials,
       (SELECT count(*)::text FROM remoteops.device_credentials AS result_credential JOIN remoteops.devices AS result_device ON result_device.id = result_credential.device_id WHERE result_device.organization_id = $2 AND result_credential.state = 'active') AS active_credentials,
       (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS attempts,
       (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1) AS audits,
       (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 AND event_type = 'idempotent-recovery-confirmed') AS recovery_confirmation_audits,
       ARRAY(SELECT event_type FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 ORDER BY event_type) AS event_types
     FROM remoteops.device_registration_records AS record
     JOIN remoteops.completed_registration_attempts AS attempt
       ON attempt.organization_id = record.organization_id
      AND attempt.registration_record_id = record.id
     JOIN remoteops.devices AS device
       ON device.id = attempt.resulting_device_id
      AND device.organization_id = record.organization_id
     JOIN remoteops.device_asset_bindings AS binding
       ON binding.organization_id = record.organization_id
      AND binding.device_id = device.id
      AND binding.asset_id = record.intended_asset_id
      AND binding.ended_at IS NULL
     JOIN remoteops.device_credentials AS credential
       ON credential.id = attempt.resulting_credential_id
      AND credential.device_id = device.id
     WHERE record.id = $1`,
    [fixture.recordId, fixture.organizationId],
  );

  expect(lifecycle.rows[0]).toEqual({
    active_bindings: expectations.activeBindings ?? "1",
    active_credentials: expectations.activeCredentials ?? "1",
    attempts: "1",
    audits: "2",
    binding_id: initialResult.bindingId,
    completed_attempt_id: initialResult.completedAttemptId,
    completed_credential_id: initialResult.credentialId,
    completed_device_id: initialResult.deviceId,
    completed_enrollment_attempt_id: enrollmentAttemptId,
    credential_id: initialResult.credentialId,
    credential_state: expectations.credentialState ?? "active",
    credentials: expectations.credentials ?? "1",
    device_id: initialResult.deviceId,
    device_state: expectations.deviceState ?? "active",
    devices: expectations.devices ?? "1",
    event_types: ["credential-issued", "initial-enrollment-completed"],
    recovery_confirmation_audits: "0",
    record_is_consumed: true,
  });
}

export function useRuntimePool(): () => Pool {
  let pool: Pool | undefined;

  beforeAll(() => {
    pool = createRuntimePool();
  });

  afterAll(async () => {
    await pool?.end();
  });

  return () => {
    if (pool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }
    return pool;
  };
}

export interface RollbackTestTransaction {
  readonly client: PoolClient;
  rollbackAndRelease(): Promise<void>;
}

export async function beginRollbackTestTransaction(pool: Pool): Promise<RollbackTestTransaction> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
  } catch (error) {
    const primaryFailure = asError(error, "test transaction begin failed");
    const teardownFailures: Error[] = [];
    try {
      (client as unknown as { release(error?: Error | boolean): void }).release(true);
    } catch (releaseError) {
      teardownFailures.push(asError(releaseError, "test transaction begin cleanup release failed"));
    }
    throwPrimaryAndTeardownFailures(primaryFailure, teardownFailures, "test transaction begin");
  }

  let active = true;
  const transaction: RollbackTestTransaction = {
    client,
    async rollbackAndRelease(): Promise<void> {
      if (!active) {
        return;
      }
      active = false;

      const teardownFailures: Error[] = [];
      let destroyConnection = false;
      try {
        await client.query("ROLLBACK");
      } catch (error) {
        teardownFailures.push(asError(error, "test transaction rollback failed"));
        destroyConnection = true;
      }
      try {
        if (destroyConnection) {
          (client as unknown as { release(error?: Error | boolean): void }).release(true);
        } else {
          client.release();
        }
      } catch (error) {
        teardownFailures.push(asError(error, "test transaction connection release failed"));
      } finally {
        pendingTransactions.delete(transaction);
      }
      throwTeardownFailures(teardownFailures, "test transaction rollback");
    },
  };
  pendingTransactions.add(transaction);
  return transaction;
}
