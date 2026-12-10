import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it, vi } from "vitest";

import type { SqlQueryable } from "../../src/database/sql-queryable.js";
import * as deviceRegistrationService from "../../src/device-registration/service.js";
import {
  createPgTransactionRunner,
  RegistrationMaterialIssuanceExpiryConflictError,
  type TransactionRunner,
} from "../../src/device-registration/service.js";
import {
  copyHighEntropySecretForVerification,
  parseCanonicalUuid,
  parseEnrollmentAttemptId,
  parseHighEntropySecret,
} from "../../src/device-registration/validation.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import type { AuthorizationScope } from "../../src/tenant-authorization/policy.js";

function expectHighEntropySecretDisposed(
  secret: ReturnType<typeof parseHighEntropySecret>,
  secretMarker: string,
): void {
  let failure: unknown;

  try {
    copyHighEntropySecretForVerification(secret);
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toBe("invalid registration input");
  expect((failure as Error).message).not.toContain(secretMarker);
}

interface BufferFromSpy {
  mockImplementation(implementation: (...args: unknown[]) => Buffer): this;
  mockRestore(): void;
}

function observeRegistrationMaterialResponseEncoding(expectedSecretBytes: Uint8Array): {
  assertZeroCopyAndWiped(): void;
  restore(): void;
} {
  const originalBufferFrom = Buffer.from.bind(Buffer);
  const oneArgumentSecretClones: Buffer[] = [];
  const zeroCopySecretViews: Buffer[] = [];
  const matchesExpectedSecretBytes = (value: Uint8Array): boolean =>
    value.byteLength === expectedSecretBytes.byteLength &&
    value.every((byte, index) => byte === expectedSecretBytes[index]);
  const bufferFromSpy = (vi.spyOn(Buffer, "from") as unknown as BufferFromSpy).mockImplementation(
    (...args: unknown[]): Buffer => {
      const encodedSecretBuffer = Reflect.apply(originalBufferFrom, Buffer, args) as Buffer;
      const [source, byteOffset, byteLength] = args;

      if (args.length === 1 && source instanceof Uint8Array && matchesExpectedSecretBytes(source)) {
        oneArgumentSecretClones.push(encodedSecretBuffer);
      }
      if (
        args.length === 3 &&
        source instanceof ArrayBuffer &&
        typeof byteOffset === "number" &&
        typeof byteLength === "number" &&
        byteOffset >= 0 &&
        byteLength === expectedSecretBytes.byteLength &&
        byteOffset + byteLength <= source.byteLength &&
        matchesExpectedSecretBytes(new Uint8Array(source, byteOffset, byteLength))
      ) {
        zeroCopySecretViews.push(encodedSecretBuffer);
      }

      return encodedSecretBuffer;
    },
  );

  return {
    assertZeroCopyAndWiped(): void {
      expect(oneArgumentSecretClones).toHaveLength(0);
      expect(zeroCopySecretViews).toHaveLength(1);
      expect(zeroCopySecretViews[0]?.every((byte) => byte === 0)).toBe(true);
    },
    restore(): void {
      bufferFromSpy.mockRestore();
    },
  };
}

class SequencedDatabase implements SqlQueryable {
  private nextResponseIndex = 0;

  constructor(
    private readonly responses: readonly (readonly QueryResultRow[])[],
    private readonly failure: Error,
  ) {}

  query<Row extends QueryResultRow>(): Promise<QueryResult<Row>> {
    const response = this.responses[this.nextResponseIndex];
    this.nextResponseIndex += 1;
    if (response === undefined) {
      return Promise.reject(this.failure);
    }

    return Promise.resolve({
      command: "SELECT",
      fields: [],
      oid: 0,
      rowCount: response.length,
      rows: response as Row[],
    });
  }
}

class RecordingTransactionClient {
  readonly commands: string[] = [];
  releaseCount = 0;
  onQuery: (text: string) => Promise<void> = () => Promise.resolve();

  async query<Row extends QueryResultRow>(text: string): Promise<QueryResult<Row>> {
    this.commands.push(text);
    await this.onQuery(text);
    return {
      command: text,
      fields: [],
      oid: 0,
      rowCount: 0,
      rows: [],
    };
  }

  release(): void {
    this.releaseCount += 1;
  }
}

describe("PostgreSQL transaction runner", () => {
  it("returns the callback result only after COMMIT and then releases its client", async () => {
    const client = new RecordingTransactionClient();
    let resolveCommit: (() => void) | undefined;
    const commitStarted = new Promise<void>((resolve) => {
      client.onQuery = async (text) => {
        if (text === "COMMIT") {
          resolve();
          await new Promise<void>((commitResolve) => {
            resolveCommit = commitResolve;
          });
        }
      };
    });
    const runner = createPgTransactionRunner({ connect: () => Promise.resolve(client) });
    let resultSettled = false;
    const result = runner.run(() => {
      client.commands.push("callback");
      return Promise.resolve({ publicId: "result" });
    });
    void result.then(() => {
      resultSettled = true;
    });

    await commitStarted;

    expect(client.commands).toEqual(["BEGIN ISOLATION LEVEL READ COMMITTED", "callback", "COMMIT"]);
    expect(resultSettled).toBe(false);
    expect(client.releaseCount).toBe(0);

    resolveCommit?.();

    await expect(result).resolves.toEqual({ publicId: "result" });
    expect(client.releaseCount).toBe(1);
  });

  it("rolls back and releases when the callback fails, preserving the primary failure", async () => {
    const client = new RecordingTransactionClient();
    const primaryFailure = new Error("callback failed");
    client.onQuery = (text) =>
      text === "ROLLBACK" ? Promise.reject(new Error("rollback failed")) : Promise.resolve();
    const runner = createPgTransactionRunner({ connect: () => Promise.resolve(client) });

    await expect(runner.run(() => Promise.reject(primaryFailure))).rejects.toBe(primaryFailure);

    expect(client.commands).toEqual(["BEGIN ISOLATION LEVEL READ COMMITTED", "ROLLBACK"]);
    expect(client.releaseCount).toBe(1);
  });

  it("rolls back and releases when COMMIT fails", async () => {
    const client = new RecordingTransactionClient();
    const commitFailure = new Error("commit failed");
    client.onQuery = (text) =>
      text === "COMMIT" ? Promise.reject(commitFailure) : Promise.resolve();
    const runner = createPgTransactionRunner({ connect: () => Promise.resolve(client) });

    await expect(runner.run(() => Promise.resolve("result"))).rejects.toBe(commitFailure);

    expect(client.commands).toEqual(["BEGIN ISOLATION LEVEL READ COMMITTED", "COMMIT", "ROLLBACK"]);
    expect(client.releaseCount).toBe(1);
  });
});

interface IssuanceQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

class RecordingIssuanceDatabase implements SqlQueryable {
  readonly queries: IssuanceQuery[] = [];

  constructor(
    private readonly recordId: string | null,
    private readonly isExpired = false,
  ) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.queries.push({
      text,
      values: values.map((value) => (value instanceof Uint8Array ? Buffer.from(value) : value)),
    });

    return Promise.resolve({
      command: "INSERT",
      fields: [],
      oid: 0,
      rowCount: 1,
      rows: [{ id: this.recordId, is_expired: this.isExpired } as unknown as Row],
    });
  }
}

type InitialRegistrationMaterialIssuanceServiceFactory = (dependencies: {
  readonly materialSecretFactory: () => ReturnType<typeof parseHighEntropySecret>;
  readonly transactionRunner: TransactionRunner;
  readonly uuidFactory: () => string;
  readonly verifier: ReturnType<typeof createDeviceRegistrationVerifier>;
}) => {
  issue(
    scope: AuthorizationScope,
    input: {
      readonly assetId: string;
      readonly expiresAt: string;
      readonly organizationId: string;
    },
  ): Promise<
    | {
        readonly materialSecret: string;
        readonly materialSelector: string;
      }
    | undefined
  >;
};

describe("initial registration material issuance", () => {
  it("inserts the immutable record and its audit only through one current-membership-scoped active-asset statement", async () => {
    const exportedService = deviceRegistrationService as typeof deviceRegistrationService & {
      readonly createInitialRegistrationMaterialIssuanceService?: InitialRegistrationMaterialIssuanceServiceFactory;
    };
    const factory = exportedService.createInitialRegistrationMaterialIssuanceService;

    expect(factory).toBeTypeOf("function");
    if (factory === undefined) {
      return;
    }

    const assetId = "22222222-2222-4222-8222-222222222222";
    const auditEventId = "44444444-4444-4444-8444-444444444444";
    const correlationId = "55555555-5555-4555-8555-555555555555";
    const expiresAt = "2026-07-24T12:00:00.000Z";
    const materialSecretBytes = Buffer.alloc(32, 91);
    const materialSecret = parseHighEntropySecret(materialSecretBytes);
    const materialSelector = "33333333-3333-4333-8333-333333333333";
    const organizationId = "11111111-1111-4111-8111-111111111111";
    const recordId = "66666666-6666-4666-8666-666666666666";
    const operatorId = "77777777-7777-4777-8777-777777777777";
    const database = new RecordingIssuanceDatabase(recordId);
    const transactionRunner: TransactionRunner = {
      run: async <Result>(operation: (client: SqlQueryable) => Promise<Result>): Promise<Result> =>
        operation(database),
    };
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 92));
    const issuedVerifier = verifier.createRegistrationMaterialVerifier(
      materialSelector,
      materialSecret,
    );
    const generatedIds = [recordId, materialSelector, auditEventId, correlationId];
    const service = factory({
      materialSecretFactory: () => materialSecret,
      transactionRunner,
      uuidFactory: () => {
        const generatedId = generatedIds.shift();
        if (generatedId === undefined) {
          throw new Error("test UUID sequence exhausted");
        }
        return generatedId;
      },
      verifier,
    });

    const issued = await service.issue(
      { allowedRoles: ["administrator"], principalId: operatorId } as unknown as AuthorizationScope,
      {
        assetId,
        expiresAt,
        organizationId,
      },
    );

    expect(issued).toEqual({
      materialSecret: materialSecretBytes.toString("base64url"),
      materialSelector,
    });
    expect(database.queries).toHaveLength(1);
    const [query] = database.queries;
    expect(query?.text).toContain("INSERT INTO remoteops.device_registration_records");
    expect(query?.text).toContain("INSERT INTO remoteops.device_lifecycle_audit_events");
    expect(query?.text).toContain("FROM remoteops.assets AS asset");
    expect(query?.text).toContain("asset.organization_id = $2");
    expect(query?.text).toContain("asset.id = $3");
    expect(query?.text).toContain("asset.is_active = true");
    expect(query?.text).toContain("FROM remoteops.organization_memberships AS membership");
    expect(query?.text).toContain("membership.organization_id = asset.organization_id");
    expect(query?.text).toContain("membership.user_id = $8");
    expect(query?.values).toEqual([
      recordId,
      organizationId,
      assetId,
      materialSelector,
      issuedVerifier,
      verifier.keyId,
      expiresAt,
      operatorId,
      auditEventId,
      correlationId,
      ["administrator"],
    ]);
    expect(query?.values).not.toContainEqual(materialSecretBytes);

    issuedVerifier.fill(0);
  });

  it("signals an expiry conflict only after the same-statement authorized target check", async () => {
    const exportedService = deviceRegistrationService as typeof deviceRegistrationService & {
      readonly createInitialRegistrationMaterialIssuanceService?: InitialRegistrationMaterialIssuanceServiceFactory;
    };
    const factory = exportedService.createInitialRegistrationMaterialIssuanceService;

    expect(factory).toBeTypeOf("function");
    if (factory === undefined) {
      return;
    }

    const assetId = "22222222-2222-4222-8222-222222222222";
    const materialSelector = "33333333-3333-4333-8333-333333333333";
    const materialSecret = parseHighEntropySecret(Buffer.alloc(32, 93));
    const organizationId = "11111111-1111-4111-8111-111111111111";
    const operatorId = "77777777-7777-4777-8777-777777777777";
    const database = new RecordingIssuanceDatabase(null, true);
    const transactionRunner: TransactionRunner = {
      run: async <Result>(operation: (client: SqlQueryable) => Promise<Result>): Promise<Result> =>
        operation(database),
    };
    const generatedIds = [
      "66666666-6666-4666-8666-666666666666",
      materialSelector,
      "44444444-4444-4444-8444-444444444444",
      "55555555-5555-4555-8555-555555555555",
    ];
    const service = factory({
      materialSecretFactory: () => materialSecret,
      transactionRunner,
      uuidFactory: () => {
        const generatedId = generatedIds.shift();
        if (generatedId === undefined) {
          throw new Error("test UUID sequence exhausted");
        }
        return generatedId;
      },
      verifier: createDeviceRegistrationVerifier(Buffer.alloc(32, 94)),
    });

    await expect(
      service.issue(
        {
          allowedRoles: ["administrator"],
          principalId: operatorId,
        } as unknown as AuthorizationScope,
        {
          assetId,
          expiresAt: "2026-07-20T00:00:00.000Z",
          organizationId,
        },
      ),
    ).rejects.toBeInstanceOf(RegistrationMaterialIssuanceExpiryConflictError);
    expect(database.queries).toHaveLength(1);
    expect(database.queries[0]?.text).toContain("request_expiry AS MATERIALIZED");
    expect(database.queries[0]?.text).toContain("FROM target_asset");
    expect(database.queries[0]?.text).toContain("WHERE NOT request_expiry.is_future");
  });
});

interface CredentialRevocationQuery {
  readonly returnedRows: readonly QueryResultRow[];
  readonly text: string;
  readonly values: readonly unknown[];
}

class RecordingCredentialRevocationDatabase implements SqlQueryable {
  readonly queries: CredentialRevocationQuery[] = [];

  constructor(private readonly responses: readonly QueryResultRow[][]) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    const response = this.responses[this.queries.length] ?? [];
    this.queries.push({ returnedRows: response, text, values });

    return Promise.resolve({
      command: "SELECT",
      fields: [],
      oid: 0,
      rowCount: response.length,
      rows: response as Row[],
    });
  }
}

describe("credential revocation", () => {
  it("atomically updates an active exact credential and records its succeeded audit through one authorization-scoped statement", async () => {
    const assetId = "22222222-2222-4222-8222-222222222222";
    const auditEventId = "33333333-3333-4333-8333-333333333333";
    const correlationId = "44444444-4444-4444-8444-444444444444";
    const credentialId = "55555555-5555-4555-8555-555555555555";
    const deviceId = "66666666-6666-4666-8666-666666666666";
    const organizationId = "77777777-7777-4777-8777-777777777777";
    const operatorId = "88888888-8888-4888-8888-888888888888";
    const generatedIds = [auditEventId, correlationId];
    const database = new RecordingCredentialRevocationDatabase([
      [{ asset_id: assetId }],
      [{ locked: true }],
      [{ state: "active" }],
      [{ id: credentialId }],
    ]);
    const transactionRunner: TransactionRunner = {
      run: async <Result>(operation: (client: SqlQueryable) => Promise<Result>): Promise<Result> =>
        operation(database),
    };
    const service = deviceRegistrationService.createCredentialRevocationService({
      transactionRunner,
      uuidFactory: () => {
        const generatedId = generatedIds.shift();
        if (generatedId === undefined) {
          throw new Error("credential revocation UUID sequence exhausted");
        }
        return generatedId;
      },
    });

    await expect(
      service.revoke(
        {
          allowedRoles: ["administrator"],
          principalId: operatorId,
        } as unknown as AuthorizationScope,
        {
          credentialId,
          deviceId,
          organizationId,
        },
      ),
    ).resolves.toBe("revoked");

    expect(generatedIds).toHaveLength(0);
    expect(database.queries).toHaveLength(4);
    const finalMutation = database.queries.at(-1);
    expect(finalMutation?.text).toContain("UPDATE remoteops.device_credentials AS credential");
    expect(finalMutation?.text).toContain("INSERT INTO remoteops.device_lifecycle_audit_events");
    expect(finalMutation?.text).toContain("credential.id = $1");
    expect(finalMutation?.text).toContain("credential.device_id = $2");
    expect(finalMutation?.text).toContain("credential.state = 'active'");
    expect(finalMutation?.text).toContain("device.organization_id = $3");
    expect(finalMutation?.text).toContain("device.id = $2");
    expect(finalMutation?.text).toContain("device.state = 'active'");
    expect(finalMutation?.text).toContain("binding.asset_id = $5");
    expect(finalMutation?.text).toContain("binding.ended_at IS NULL");
    expect(finalMutation?.text).toContain("FROM remoteops.organization_memberships AS membership");
    expect(finalMutation?.text).toContain("membership.organization_id = device.organization_id");
    expect(finalMutation?.text).toContain("membership.user_id = $4");
    expect(finalMutation?.text).toContain("FROM revoked_credential AS credential");
    expect(finalMutation?.text).toContain("JOIN revocation_audit AS audit");
    expect(finalMutation?.text).toContain("SELECT credential.id");
    expect(finalMutation?.returnedRows).toEqual([{ id: credentialId }]);
    expect(finalMutation?.values).toEqual([
      credentialId,
      deviceId,
      organizationId,
      operatorId,
      assetId,
      auditEventId,
      correlationId,
      ["administrator"],
    ]);
  });
});

interface CredentialRecoveryAuthorizationQuery {
  readonly returnedRows: readonly QueryResultRow[];
  readonly text: string;
  readonly values: readonly unknown[];
}

class RecordingCredentialRecoveryAuthorizationDatabase implements SqlQueryable {
  readonly queries: CredentialRecoveryAuthorizationQuery[] = [];

  constructor(private readonly responses: readonly QueryResultRow[][]) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    const response = this.responses[this.queries.length] ?? [];
    this.queries.push({
      returnedRows: response,
      text,
      values: values.map((value) => (value instanceof Uint8Array ? Buffer.from(value) : value)),
    });

    return Promise.resolve({
      command: "SELECT",
      fields: [],
      oid: 0,
      rowCount: response.length,
      rows: response as Row[],
    });
  }
}

type CredentialRecoveryAuthorizationServiceFactory = (dependencies: {
  readonly materialSecretFactory: () => ReturnType<typeof parseHighEntropySecret>;
  readonly transactionRunner: TransactionRunner;
  readonly uuidFactory: () => string;
  readonly verifier: ReturnType<typeof createDeviceRegistrationVerifier>;
}) => {
  authorize(
    scope: AuthorizationScope,
    input: {
      readonly credentialId: string;
      readonly deviceId: string;
      readonly expiresAt: string;
      readonly organizationId: string;
    },
  ): Promise<{ readonly materialSecret: string; readonly materialSelector: string } | undefined>;
};

describe("credential recovery authorization", () => {
  it("creates recovery material and its succeeded audit through one current-authority snapshot after locking the active predecessor", async () => {
    const exportedService = deviceRegistrationService as typeof deviceRegistrationService & {
      readonly createCredentialRecoveryAuthorizationService?: CredentialRecoveryAuthorizationServiceFactory;
    };
    const factory = exportedService.createCredentialRecoveryAuthorizationService;

    expect(factory).toBeTypeOf("function");
    if (factory === undefined) {
      return;
    }

    const assetId = "11111111-1111-4111-8111-111111111111";
    const auditEventId = "22222222-2222-4222-8222-222222222222";
    const correlationId = "33333333-3333-4333-8333-333333333333";
    const credentialId = "44444444-4444-4444-8444-444444444444";
    const deviceId = "55555555-5555-4555-8555-555555555555";
    const expiresAt = "2026-07-24T12:00:00.000Z";
    const materialSecretBytes = Buffer.alloc(32, 95);
    const materialSecret = parseHighEntropySecret(materialSecretBytes);
    const materialSelector = "66666666-6666-4666-8666-666666666666";
    const operatorId = "77777777-7777-4777-8777-777777777777";
    const organizationId = "88888888-8888-4888-8888-888888888888";
    const recordId = "99999999-9999-4999-8999-999999999999";
    const generatedIds = [recordId, materialSelector, auditEventId, correlationId];
    const database = new RecordingCredentialRecoveryAuthorizationDatabase([
      [{ asset_id: assetId }],
      [{ locked: true }],
      [{ state: "active" }],
      [{ id: recordId, is_expired: false }],
    ]);
    const transactionRunner: TransactionRunner = {
      run: async <Result>(operation: (client: SqlQueryable) => Promise<Result>): Promise<Result> =>
        operation(database),
    };
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 96));
    const expectedMaterialVerifier = verifier.createRegistrationMaterialVerifier(
      materialSelector,
      materialSecret,
    );
    let materialSecretFactoryCalls = 0;
    const service = factory({
      materialSecretFactory: () => {
        materialSecretFactoryCalls += 1;
        expect(database.queries).toHaveLength(3);
        return materialSecret;
      },
      transactionRunner,
      uuidFactory: () => {
        expect(database.queries).toHaveLength(3);
        const generatedId = generatedIds.shift();
        if (generatedId === undefined) {
          throw new Error("credential recovery authorization UUID sequence exhausted");
        }
        return generatedId;
      },
      verifier,
    });

    try {
      const authorized = await service.authorize(
        {
          allowedRoles: ["administrator"],
          principalId: operatorId,
        } as unknown as AuthorizationScope,
        {
          credentialId,
          deviceId,
          expiresAt,
          organizationId,
        },
      );

      expect(authorized).toBeDefined();
      if (authorized === undefined) {
        return;
      }
      expect(Object.keys(authorized).sort()).toEqual(["materialSecret", "materialSelector"]);
      expect(authorized.materialSelector).toBe(materialSelector);
      expect(authorized.materialSecret === materialSecretBytes.toString("base64url")).toBe(true);
      expect(generatedIds).toHaveLength(0);
      expect(materialSecretFactoryCalls).toBe(1);
      expect(database.queries).toHaveLength(4);

      const [activeBindingLookup, bindingLock, predecessorLock, finalMutation] = database.queries;
      expect(activeBindingLookup?.text).toContain("FROM remoteops.devices AS device");
      expect(activeBindingLookup?.text).toContain("remoteops.device_asset_bindings AS binding");
      expect(activeBindingLookup?.text).toContain("remoteops.assets AS asset");
      expect(activeBindingLookup?.text).toContain("device.organization_id = $1");
      expect(activeBindingLookup?.text).toContain("device.id = $2");
      expect(activeBindingLookup?.text).toContain("device.state = 'active'");
      expect(activeBindingLookup?.text).toContain("asset.is_active = true");
      expect(activeBindingLookup?.text).toContain(
        "FROM remoteops.organization_memberships AS membership",
      );
      expect(activeBindingLookup?.text).toContain(
        "membership.organization_id = device.organization_id",
      );
      expect(activeBindingLookup?.text).toContain("membership.user_id = $3");
      expect(activeBindingLookup?.values).toEqual([
        organizationId,
        deviceId,
        operatorId,
        ["administrator"],
      ]);

      expect(bindingLock?.text).toContain(
        "SELECT remoteops.lock_active_device_binding($1, $2, $3)",
      );
      expect(bindingLock?.values).toEqual([organizationId, deviceId, assetId]);

      expect(predecessorLock?.text).toContain("FROM remoteops.device_credentials AS credential");
      expect(predecessorLock?.text).toContain("credential.id = $1");
      expect(predecessorLock?.text).toContain("credential.device_id = $2");
      expect(predecessorLock?.text).toContain("FOR UPDATE");
      expect(predecessorLock?.text).not.toContain("secret_verifier");
      expect(predecessorLock?.values).toEqual([credentialId, deviceId]);

      expect(finalMutation?.text).toContain("INSERT INTO remoteops.device_registration_records");
      expect(finalMutation?.text).toContain("'credential-recovery'");
      expect(finalMutation?.text).toContain("INSERT INTO remoteops.device_lifecycle_audit_events");
      expect(finalMutation?.text).toContain("'credential-recovery-authorized'");
      expect(finalMutation?.text).toContain("'trusted-user'");
      expect(finalMutation?.text).toContain("'succeeded'");
      expect(finalMutation?.text).toContain("'none'");
      expect(finalMutation?.text).toContain("credential.id = $9");
      expect(finalMutation?.text).toContain("credential.device_id = device.id");
      expect(finalMutation?.text).toContain("credential.state = 'active'");
      expect(finalMutation?.text).toContain("device.organization_id = $7");
      expect(finalMutation?.text).toContain("device.id = $8");
      expect(finalMutation?.text).toContain("device.state = 'active'");
      expect(finalMutation?.text).toContain("binding.asset_id = $10");
      expect(finalMutation?.text).toContain("binding.ended_at IS NULL");
      expect(finalMutation?.text).toContain("asset.is_active = true");
      expect(finalMutation?.text).toContain(
        "FROM remoteops.organization_memberships AS membership",
      );
      expect(finalMutation?.text).toContain("membership.organization_id = device.organization_id");
      expect(finalMutation?.text).toContain("membership.user_id = $6");
      expect(finalMutation?.text).toContain("request_expiry AS MATERIALIZED");
      expect(finalMutation?.text).toContain("FROM recovery_record AS record");
      expect(finalMutation?.text).toContain("JOIN recovery_audit AS audit");
      expect(finalMutation?.returnedRows).toEqual([{ id: recordId, is_expired: false }]);
      const persistedVerifierMatchesExpected =
        finalMutation?.values[2] instanceof Uint8Array &&
        Buffer.from(finalMutation.values[2]).equals(expectedMaterialVerifier);
      expect(persistedVerifierMatchesExpected).toBe(true);
      const finalValuesContainRawMaterialSecret = (finalMutation?.values ?? []).some(
        (value) => value instanceof Uint8Array && Buffer.from(value).equals(materialSecretBytes),
      );
      expect(finalValuesContainRawMaterialSecret).toBe(false);
      expect(finalMutation?.values).toEqual([
        recordId,
        materialSelector,
        expectedMaterialVerifier,
        verifier.keyId,
        expiresAt,
        operatorId,
        organizationId,
        deviceId,
        credentialId,
        assetId,
        auditEventId,
        correlationId,
        ["administrator"],
      ]);
    } finally {
      expectedMaterialVerifier.fill(0);
      materialSecretBytes.fill(0);
    }
  });
});

describe("device-registration service secret ownership", () => {
  it("encodes generated initial material without cloning the response buffer and disposes it after successful issuance and database failure", async () => {
    const organizationId = "11111111-1111-4111-8111-111111111111";
    const assetId = "22222222-2222-4222-8222-222222222222";
    const operatorId = "33333333-3333-4333-8333-333333333333";
    const successSecretBytes = Buffer.alloc(32, 41);
    const failureSecretBytes = Buffer.alloc(32, 42);
    const successSecret = parseHighEntropySecret(successSecretBytes);
    const failureSecret = parseHighEntropySecret(failureSecretBytes);
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 43));
    const databaseFailure = new Error("registration audit write failed");
    const successIds = [
      "44444444-4444-4444-8444-444444444444",
      "55555555-5555-4555-8555-555555555555",
      "66666666-6666-4666-8666-666666666666",
      "77777777-7777-4777-8777-777777777777",
    ];
    const failureIds = [
      "88888888-8888-4888-8888-888888888888",
      "99999999-9999-4999-8999-999999999999",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ];

    try {
      const successfulService =
        deviceRegistrationService.createInitialRegistrationMaterialIssuanceService({
          materialSecretFactory: () => successSecret,
          transactionRunner: {
            run: <Result>(
              operation: (database: SqlQueryable) => Promise<Result>,
            ): Promise<Result> =>
              operation(
                new SequencedDatabase(
                  [[{ id: successIds[0], is_expired: false }]],
                  new Error("successful issuance made an unexpected query"),
                ),
              ),
          },
          uuidFactory: () => {
            const id = successIds.shift();
            if (id === undefined) {
              throw new Error("successful issuance UUID sequence exhausted");
            }
            return id;
          },
          verifier,
        });

      const responseEncoding = observeRegistrationMaterialResponseEncoding(successSecretBytes);
      try {
        await expect(
          successfulService.issue(
            {
              allowedRoles: ["administrator"],
              principalId: operatorId,
            } as unknown as AuthorizationScope,
            {
              assetId,
              expiresAt: "2026-07-24T12:00:00.000Z",
              organizationId,
            },
          ),
        ).resolves.toEqual({
          materialSecret: successSecretBytes.toString("base64url"),
          materialSelector: "55555555-5555-4555-8555-555555555555",
        });
        responseEncoding.assertZeroCopyAndWiped();
      } finally {
        responseEncoding.restore();
      }
      expectHighEntropySecretDisposed(successSecret, successSecretBytes.toString("base64url"));

      const failingService =
        deviceRegistrationService.createInitialRegistrationMaterialIssuanceService({
          materialSecretFactory: () => failureSecret,
          transactionRunner: {
            run: <Result>(
              operation: (database: SqlQueryable) => Promise<Result>,
            ): Promise<Result> => operation(new SequencedDatabase([], databaseFailure)),
          },
          uuidFactory: () => {
            const id = failureIds.shift();
            if (id === undefined) {
              throw new Error("failing issuance UUID sequence exhausted");
            }
            return id;
          },
          verifier,
        });

      await expect(
        failingService.issue(
          {
            allowedRoles: ["administrator"],
            principalId: operatorId,
          } as unknown as AuthorizationScope,
          {
            assetId,
            expiresAt: "2026-07-24T12:00:00.000Z",
            organizationId,
          },
        ),
      ).rejects.toBe(databaseFailure);
      expectHighEntropySecretDisposed(failureSecret, failureSecretBytes.toString("base64url"));
    } finally {
      successSecretBytes.fill(0);
      failureSecretBytes.fill(0);
    }
  });

  it("encodes generated recovery material without cloning the response buffer and disposes it after successful authorization and database failure", async () => {
    const organizationId = "11111111-1111-4111-8111-111111111111";
    const deviceId = "22222222-2222-4222-8222-222222222222";
    const credentialId = "33333333-3333-4333-8333-333333333333";
    const operatorId = "44444444-4444-4444-8444-444444444444";
    const successSecretBytes = Buffer.alloc(32, 44);
    const failureSecretBytes = Buffer.alloc(32, 45);
    const successSecret = parseHighEntropySecret(successSecretBytes);
    const failureSecret = parseHighEntropySecret(failureSecretBytes);
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 46));
    const databaseFailure = new Error("recovery audit write failed");
    const successIds = [
      "55555555-5555-4555-8555-555555555555",
      "66666666-6666-4666-8666-666666666666",
      "77777777-7777-4777-8777-777777777777",
      "88888888-8888-4888-8888-888888888888",
    ];
    const failureIds = [
      "99999999-9999-4999-8999-999999999999",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    ];
    const activeAssetId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    try {
      const successfulService =
        deviceRegistrationService.createCredentialRecoveryAuthorizationService({
          materialSecretFactory: () => successSecret,
          transactionRunner: {
            run: <Result>(
              operation: (database: SqlQueryable) => Promise<Result>,
            ): Promise<Result> =>
              operation(
                new SequencedDatabase(
                  [
                    [{ asset_id: activeAssetId }],
                    [{ locked: true }],
                    [{ state: "active" }],
                    [{ id: successIds[0], is_expired: false }],
                  ],
                  new Error("successful recovery authorization made an unexpected query"),
                ),
              ),
          },
          uuidFactory: () => {
            const id = successIds.shift();
            if (id === undefined) {
              throw new Error("successful recovery authorization UUID sequence exhausted");
            }
            return id;
          },
          verifier,
        });

      const responseEncoding = observeRegistrationMaterialResponseEncoding(successSecretBytes);
      try {
        await expect(
          successfulService.authorize(
            {
              allowedRoles: ["administrator"],
              principalId: operatorId,
            } as unknown as AuthorizationScope,
            {
              credentialId,
              deviceId,
              expiresAt: "2026-07-24T12:00:00.000Z",
              organizationId,
            },
          ),
        ).resolves.toEqual({
          materialSecret: successSecretBytes.toString("base64url"),
          materialSelector: "66666666-6666-4666-8666-666666666666",
        });
        responseEncoding.assertZeroCopyAndWiped();
      } finally {
        responseEncoding.restore();
      }
      expectHighEntropySecretDisposed(successSecret, successSecretBytes.toString("base64url"));

      const failingService = deviceRegistrationService.createCredentialRecoveryAuthorizationService(
        {
          materialSecretFactory: () => failureSecret,
          transactionRunner: {
            run: <Result>(
              operation: (database: SqlQueryable) => Promise<Result>,
            ): Promise<Result> =>
              operation(
                new SequencedDatabase(
                  [[{ asset_id: activeAssetId }], [{ locked: true }], [{ state: "active" }]],
                  databaseFailure,
                ),
              ),
          },
          uuidFactory: () => {
            const id = failureIds.shift();
            if (id === undefined) {
              throw new Error("failing recovery authorization UUID sequence exhausted");
            }
            return id;
          },
          verifier,
        },
      );

      await expect(
        failingService.authorize(
          {
            allowedRoles: ["administrator"],
            principalId: operatorId,
          } as unknown as AuthorizationScope,
          {
            credentialId,
            deviceId,
            expiresAt: "2026-07-24T12:00:00.000Z",
            organizationId,
          },
        ),
      ).rejects.toBe(databaseFailure);
      expectHighEntropySecretDisposed(failureSecret, failureSecretBytes.toString("base64url"));
    } finally {
      successSecretBytes.fill(0);
      failureSecretBytes.fill(0);
    }
  });

  it("disposes both completion inputs after a successful logical retry with fresh wrappers", async () => {
    const assetId = "11111111-1111-4111-8111-111111111111";
    const credentialId = "22222222-2222-4222-8222-222222222222";
    const deviceId = "33333333-3333-4333-8333-333333333333";
    const organizationId = "44444444-4444-4444-8444-444444444444";
    const recordId = "55555555-5555-4555-8555-555555555555";
    const selector = "66666666-6666-4666-8666-666666666666";
    const issuingUserId = "77777777-7777-4777-8777-777777777777";
    const completionAttemptId = "88888888-8888-4888-8888-888888888888";
    const completionAuditId = "99999999-9999-4999-8999-999999999999";
    const completionCorrelationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const credentialAuditId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const enrollmentAttemptId = parseEnrollmentAttemptId("abcdefghijklmnopqrstuv");
    const registrationSecretBytes = Buffer.alloc(32, 51);
    const credentialSecretBytes = Buffer.alloc(32, 52);
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 53));
    const createInput = () => ({
      assetIdHint: parseCanonicalUuid(assetId),
      deviceCredentialSecret: parseHighEntropySecret(credentialSecretBytes),
      enrollmentAttemptId,
      materialSelector: parseCanonicalUuid(selector),
      registrationSecret: parseHighEntropySecret(registrationSecretBytes),
    });
    const firstInput = createInput();
    const materialVerifier = verifier.createRegistrationMaterialVerifier(
      selector,
      firstInput.registrationSecret,
    );
    const credentialVerifier = verifier.createDeviceCredentialVerifier(
      credentialId,
      firstInput.deviceCredentialSecret,
    );
    const firstRecord = {
      consumed_at: null,
      id: recordId,
      intended_asset_id: assetId,
      is_unexpired: true,
      issuing_user_id: issuingUserId,
      material_verifier: Buffer.from(materialVerifier),
      operation: "initial-device-enrollment",
      organization_id: organizationId,
      predecessor_credential_id: null,
      target_device_id: null,
      verifier_key_id: verifier.keyId,
    };
    const recoveryRecord = {
      ...firstRecord,
      consumed_at: new Date(),
      material_verifier: Buffer.from(materialVerifier),
    };
    const databases: SqlQueryable[] = [
      new SequencedDatabase(
        [
          [firstRecord],
          [{ id: assetId }],
          [],
          [],
          [],
          [{ consumed_at: new Date() }],
          [{ id: completionAttemptId }],
          [],
          [],
        ],
        new Error("initial completion made an unexpected query"),
      ),
      new SequencedDatabase(
        [
          [recoveryRecord],
          [
            {
              enrollment_attempt_id: enrollmentAttemptId,
              id: completionAttemptId,
              is_recovery_unexpired: true,
              resulting_credential_id: credentialId,
              resulting_device_id: deviceId,
            },
          ],
          [{ locked: true }],
          [
            {
              secret_verifier: Buffer.from(credentialVerifier),
              state: "active",
              verifier_key_id: verifier.keyId,
            },
          ],
          [{ id: completionAuditId }],
        ],
        new Error("recovery completion made an unexpected query"),
      ),
    ];
    const generatedIds = [
      deviceId,
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      credentialId,
      completionAttemptId,
      completionCorrelationId,
      completionAuditId,
      credentialAuditId,
    ];
    const service = deviceRegistrationService.createInitialDeviceEnrollmentService({
      transactionRunner: {
        run: <Result>(operation: (database: SqlQueryable) => Promise<Result>): Promise<Result> => {
          const database = databases.shift();
          if (database === undefined) {
            return Promise.reject(new Error("completion retry sequence exhausted"));
          }
          return operation(database);
        },
      },
      uuidFactory: () => {
        const id = generatedIds.shift();
        if (id === undefined) {
          throw new Error("completion UUID sequence exhausted");
        }
        return id;
      },
      verifier,
    });

    try {
      await expect(service.complete(firstInput)).resolves.toEqual({ credentialId, deviceId });
      expectHighEntropySecretDisposed(
        firstInput.registrationSecret,
        registrationSecretBytes.toString("base64url"),
      );
      expectHighEntropySecretDisposed(
        firstInput.deviceCredentialSecret,
        credentialSecretBytes.toString("base64url"),
      );

      const retryInput = createInput();
      await expect(service.complete(retryInput)).resolves.toEqual({ credentialId, deviceId });
      expectHighEntropySecretDisposed(
        retryInput.registrationSecret,
        registrationSecretBytes.toString("base64url"),
      );
      expectHighEntropySecretDisposed(
        retryInput.deviceCredentialSecret,
        credentialSecretBytes.toString("base64url"),
      );
    } finally {
      materialVerifier.fill(0);
      credentialVerifier.fill(0);
      registrationSecretBytes.fill(0);
      credentialSecretBytes.fill(0);
    }
  });

  it("disposes both completion inputs after generic denial and transaction failure", async () => {
    const selector = "11111111-1111-4111-8111-111111111111";
    const genericRegistrationSecretBytes = Buffer.alloc(32, 54);
    const genericCredentialSecretBytes = Buffer.alloc(32, 55);
    const transactionRegistrationSecretBytes = Buffer.alloc(32, 56);
    const transactionCredentialSecretBytes = Buffer.alloc(32, 57);
    const verifier = createDeviceRegistrationVerifier(Buffer.alloc(32, 58));
    const enrollmentAttemptId = parseEnrollmentAttemptId("abcdefghijklmnopqrstuv");
    const genericInput = {
      deviceCredentialSecret: parseHighEntropySecret(genericCredentialSecretBytes),
      enrollmentAttemptId,
      materialSelector: parseCanonicalUuid(selector),
      registrationSecret: parseHighEntropySecret(genericRegistrationSecretBytes),
    };
    const transactionInput = {
      deviceCredentialSecret: parseHighEntropySecret(transactionCredentialSecretBytes),
      enrollmentAttemptId,
      materialSelector: parseCanonicalUuid(selector),
      registrationSecret: parseHighEntropySecret(transactionRegistrationSecretBytes),
    };
    const transactionFailure = new Error("transaction failed");
    const genericDenialService = deviceRegistrationService.createInitialDeviceEnrollmentService({
      transactionRunner: {
        run: <Result>(operation: (database: SqlQueryable) => Promise<Result>): Promise<Result> =>
          operation(
            new SequencedDatabase(
              [[]],
              new Error("generic denial completion made an unexpected query"),
            ),
          ),
      },
      uuidFactory: () => "22222222-2222-4222-8222-222222222222",
      verifier,
    });
    const transactionFailureService =
      deviceRegistrationService.createInitialDeviceEnrollmentService({
        transactionRunner: {
          run: <Result>(): Promise<Result> => Promise.reject(transactionFailure),
        },
        uuidFactory: () => "22222222-2222-4222-8222-222222222222",
        verifier,
      });

    try {
      await expect(genericDenialService.complete(genericInput)).rejects.toBeInstanceOf(
        deviceRegistrationService.InitialDeviceEnrollmentDeniedError,
      );
      expectHighEntropySecretDisposed(
        genericInput.registrationSecret,
        genericRegistrationSecretBytes.toString("base64url"),
      );
      expectHighEntropySecretDisposed(
        genericInput.deviceCredentialSecret,
        genericCredentialSecretBytes.toString("base64url"),
      );

      await expect(transactionFailureService.complete(transactionInput)).rejects.toBe(
        transactionFailure,
      );
      expectHighEntropySecretDisposed(
        transactionInput.registrationSecret,
        transactionRegistrationSecretBytes.toString("base64url"),
      );
      expectHighEntropySecretDisposed(
        transactionInput.deviceCredentialSecret,
        transactionCredentialSecretBytes.toString("base64url"),
      );
    } finally {
      genericRegistrationSecretBytes.fill(0);
      genericCredentialSecretBytes.fill(0);
      transactionRegistrationSecretBytes.fill(0);
      transactionCredentialSecretBytes.fill(0);
    }
  });
});
