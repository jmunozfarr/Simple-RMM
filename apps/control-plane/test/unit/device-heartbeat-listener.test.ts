import { EventEmitter } from "node:events";

import type { FastifyInstance } from "fastify";
import type { Pool, QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import { AssetRepository } from "../../src/inventory/asset-repository.js";
import { SiteRepository } from "../../src/inventory/site-repository.js";
import { DeviceHealthRepository } from "../../src/device-health/repository.js";
import { DevicePresenceRepository } from "../../src/device-presence/repository.js";
import { IncidentRepository } from "../../src/incidents/repository.js";
import {
  parseCanonicalUuid,
  parseHighEntropySecret,
  type CanonicalUuid,
  type HighEntropySecret,
} from "../../src/device-registration/validation.js";
import type { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import type { OperatorOidcClient } from "../../src/operator-authentication/oidc-client.js";
import type { EnabledOperatorAuthenticationConfiguration } from "../../src/operator-authentication/configuration.js";
import {
  CONTROL_PLANE_LISTEN_HOST,
  CONTROL_PLANE_LISTEN_PORT,
  CONTROL_PLANE_TLS_CERTIFICATE_PATH,
  CONTROL_PLANE_TLS_PRIVATE_KEY_PATH,
  startControlPlaneServer,
} from "../../src/server.js";

import { asRecord, expectMarkersAbsent, type QueryResponse, response } from "./support.js";

type DeviceRegistrationVerifier = ReturnType<typeof createDeviceRegistrationVerifier>;

type StartControlPlaneServerOptions = Readonly<{
  readonly appFactory?: (dependencies: unknown, options: unknown) => FastifyInstance;
  readonly environment?: NodeJS.ProcessEnv;
  readonly oidcClientFactory?: (
    configuration: EnabledOperatorAuthenticationConfiguration,
  ) => Promise<OperatorOidcClient>;
  readonly poolFactory?: () => Pool;
  readonly readFile?: (path: string) => Buffer;
  readonly uuidFactory?: () => string;
  readonly verifierLoader?: () => DeviceRegistrationVerifier;
}>;

type StartControlPlaneServer = (
  overrides?: StartControlPlaneServerOptions,
) => Promise<FastifyInstance>;

const startServer = startControlPlaneServer as unknown as StartControlPlaneServer;

type OnCloseHook = () => void | Promise<void>;

type ListenerOptions = Readonly<{
  readonly host: string;
  readonly port: number;
}>;

type CapturedHeartbeatService = Readonly<{
  record(input: {
    readonly credentialId: CanonicalUuid;
    readonly secret: HighEntropySecret;
  }): Promise<boolean>;
}>;

interface CapturingApplication {
  readonly app: FastifyInstance;
  readonly closeCalls: () => number;
  readonly hooks: readonly OnCloseHook[];
  readonly listenCalls: readonly ListenerOptions[];
  readonly logs: readonly { readonly message: string; readonly object: object }[];
}

class RecordingTransactionClient {
  readonly queries: Array<{
    readonly text: string;
    readonly values: readonly unknown[];
  }> = [];
  releaseCalls = 0;

  constructor(private readonly responses: readonly QueryResponse[]) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    const response = this.responses[this.queries.length];
    this.queries.push({ text, values: [...values] });

    if (response === undefined) {
      return Promise.reject(new Error("listener bootstrap made an unexpected database query"));
    }

    return Promise.resolve({
      command: text.trimStart().startsWith("INSERT") ? "INSERT" : "SELECT",
      fields: [],
      oid: 0,
      rowCount: response.rowCount,
      rows: response.rows as Row[],
    });
  }

  release(): void {
    this.releaseCalls += 1;
  }
}

function createCapturingApplication(
  listenFailure?: Error,
  order: string[] = [],
): CapturingApplication {
  const hooks: OnCloseHook[] = [];
  const listenCalls: ListenerOptions[] = [];
  const logs: { readonly message: string; readonly object: object }[] = [];
  let closeCalls = 0;
  const application = {
    log: {
      info(object: object, message: string): void {
        order.push(message);
        logs.push({ message, object });
      },
      warn(object: object, message: string): void {
        logs.push({ message, object });
      },
    },
    addHook(name: string, hook: OnCloseHook): void {
      if (name !== "onClose") {
        throw new Error(`unexpected listener lifecycle hook: ${name}`);
      }
      hooks.push(hook);
    },
    close(): Promise<void> {
      closeCalls += 1;
      return Promise.resolve();
    },
    listen(options: ListenerOptions): Promise<string> {
      listenCalls.push(options);
      return listenFailure === undefined
        ? Promise.resolve("https://0.0.0.0:8443")
        : Promise.reject(listenFailure);
    },
  } as unknown as FastifyInstance;

  return {
    app: application,
    closeCalls: () => closeCalls,
    hooks,
    listenCalls,
    logs,
  };
}

function createRuntimePool(
  client: RecordingTransactionClient,
  order: string[] = [],
): {
  readonly endCalls: () => number;
  readonly events: EventEmitter;
  readonly pool: Pool;
} {
  let endCalls = 0;
  const events = new EventEmitter();
  const pool = Object.assign(events, {
    connect: () => Promise.resolve(client),
    idleCount: 0,
    totalCount: 1,
    waitingCount: 0,
    end: () => {
      order.push("pool end");
      endCalls += 1;
      return Promise.resolve();
    },
  }) as unknown as Pool;

  return { endCalls: () => endCalls, events, pool };
}

function createVerifier(): DeviceRegistrationVerifier {
  return {
    createDeviceCredentialVerifier: () => Buffer.alloc(32, 17),
    createRegistrationMaterialVerifier: () => Buffer.alloc(32, 17),
    keyId: "synthetic-listener-verifier-key",
    verifyDeviceCredentialVerifier: () => true,
    verifyRegistrationMaterialVerifier: () => true,
    verifyUnknownDeviceCredentialId: () => false,
    verifyUnknownRegistrationMaterialSelector: () => false,
  };
}

function serializer(value: unknown, description: string): (value: unknown) => unknown {
  if (typeof value !== "function") {
    throw new Error(`${description} was not a serializer`);
  }

  return value as (value: unknown) => unknown;
}

function assertProductionLoggerConfiguration(
  value: unknown,
  certificate: Buffer,
  privateKey: Buffer,
  markers: readonly string[],
): void {
  const options = asRecord(value, "application options");
  const https = asRecord(options.https, "HTTPS options");
  const loggerConfiguration = asRecord(options.loggerConfiguration, "logger configuration");
  const redaction = asRecord(loggerConfiguration.redact, "logger redaction");
  const serializers = asRecord(loggerConfiguration.serializers, "logger serializers");

  expect(options.disableRequestLogging).toBe(true);
  expect(options).not.toHaveProperty("logger");
  expect(https.key).toBe(privateKey);
  expect(https.cert).toBe(certificate);
  expect(Buffer.isBuffer(https.key)).toBe(true);
  expect(Buffer.isBuffer(https.cert)).toBe(true);
  expect(https.minVersion).toBe("TLSv1.2");
  expect(loggerConfiguration.level).toBe("info");
  expect(redaction.censor).toBe("[REDACTED]");
  expect(redaction.paths).toEqual(
    expect.arrayContaining([
      "req.headers.authorization",
      "request.headers.authorization",
      "headers.authorization",
    ]),
  );

  for (const candidate of [options, https]) {
    for (const forbiddenOption of [
      "allowHTTP1",
      "fallback",
      "http",
      "plaintext",
      "redirect",
      "rejectUnauthorized",
      "trustProxy",
    ]) {
      expect(candidate).not.toHaveProperty(forbiddenOption);
    }
  }

  const requestOutput = serializer(
    serializers.req,
    "request serializer",
  )({
    body: { marker: markers[1] },
    headers: { authorization: `Bearer ${markers[0]}` },
    query: { marker: markers[2] },
    request: { headers: { authorization: markers[0] } },
    url: `/v1/device/heartbeat?marker=${markers[2]}`,
  });
  const responseOutput = serializer(
    serializers.res,
    "response serializer",
  )({
    headers: { authorization: markers[0] },
    statusCode: 204,
  });
  const syntheticError = Object.assign(new Error(markers[3]), {
    headers: { authorization: markers[0] },
  });
  const errorOutput = serializer(serializers.err, "error serializer")(syntheticError);

  expect(requestOutput).toEqual({ event: "control-plane-request" });
  expect(responseOutput).toEqual({ statusCode: 204 });
  expect(errorOutput).toEqual({ type: "Error" });
  expectMarkersAbsent([requestOutput, responseOutput, errorOutput], markers);
}

function assertApplicationDependencies(value: unknown): CapturedHeartbeatService {
  const dependencies = asRecord(value, "application dependencies");

  expect(dependencies.assetRepository).toBeInstanceOf(AssetRepository);
  expect(dependencies.siteRepository).toBeInstanceOf(SiteRepository);
  expect(dependencies.deviceHealthRepository).toBeInstanceOf(DeviceHealthRepository);
  expect(dependencies.devicePresenceRepository).toBeInstanceOf(DevicePresenceRepository);
  expect(dependencies.incidentRepository).toBeInstanceOf(IncidentRepository);
  expect(typeof dependencies.authorizationPolicy).toBe("object");
  expect(typeof dependencies.registrationMaterialIssuanceService).toBe("object");
  expect(typeof dependencies.credentialRevocationService).toBe("object");
  expect(typeof dependencies.credentialRecoveryAuthorizationService).toBe("object");

  const heartbeatService = asRecord(dependencies.deviceHeartbeatService, "heartbeat service");
  const healthService = asRecord(dependencies.deviceHealthService, "device health service");
  const incidentService = asRecord(dependencies.incidentService, "incident service");
  const trustedPrincipalResolver = dependencies.trustedPrincipalResolver;

  expect(typeof heartbeatService.record).toBe("function");
  expect(typeof healthService.record).toBe("function");
  expect(typeof incidentService.create).toBe("function");
  expect(typeof incidentService.transition).toBe("function");
  expect(typeof trustedPrincipalResolver).toBe("function");
  expect((trustedPrincipalResolver as (request: unknown) => unknown)({})).toBeUndefined();

  return heartbeatService as unknown as CapturedHeartbeatService;
}

describe("direct control-plane TLS listener bootstrap", () => {
  it("starts the direct TLS listener safely", async () => {
    const authorizationMarker = "listener-authorization-marker";
    const bodyMarker = "listener-body-marker";
    const queryMarker = "listener-query-marker";
    const errorMarker = "listener-error-marker";
    const privateKey = Buffer.from("listener-private-key-marker", "utf8");
    const certificate = Buffer.from("listener-certificate-marker", "utf8");
    const databaseVerifier = Buffer.alloc(32, 17);
    const credentialId = parseCanonicalUuid("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const transactionClient = new RecordingTransactionClient([
      response([]),
      response([
        {
          asset_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          binding_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          device_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          organization_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        },
      ]),
      response([{ locked: true }]),
      response([
        {
          secret_verifier: databaseVerifier,
          verifier_key_id: "synthetic-listener-verifier-key",
        },
      ]),
      response([], 1),
      response([]),
    ]);
    const order: string[] = [];
    const runtimePool = createRuntimePool(transactionClient, order);
    const application = createCapturingApplication(undefined, order);
    const readPaths: string[] = [];
    let capturedDependencies: unknown;
    let capturedOptions: unknown;
    let uuidCalls = 0;
    const inputSecretBytes = Buffer.alloc(32, 29);
    const inputSecret = parseHighEntropySecret(inputSecretBytes);

    try {
      const server = await startServer({
        appFactory: (dependencies: unknown, options: unknown): FastifyInstance => {
          capturedDependencies = dependencies;
          capturedOptions = options;
          return application.app;
        },
        poolFactory: (): Pool => runtimePool.pool,
        readFile: (path: string): Buffer => {
          readPaths.push(path);
          return path === CONTROL_PLANE_TLS_PRIVATE_KEY_PATH ? privateKey : certificate;
        },
        uuidFactory: (): string => {
          uuidCalls += 1;
          return "ffffffff-ffff-4fff-8fff-ffffffffffff";
        },
        verifierLoader: (): DeviceRegistrationVerifier => createVerifier(),
      });

      expect(server).toBe(application.app);
      expect(CONTROL_PLANE_LISTEN_HOST).toBe("0.0.0.0");
      expect(CONTROL_PLANE_LISTEN_PORT).toBe(8443);
      expect(CONTROL_PLANE_TLS_CERTIFICATE_PATH).toBe(
        "/run/secrets/heartbeat-tls-server/certificate",
      );
      expect(CONTROL_PLANE_TLS_PRIVATE_KEY_PATH).toBe(
        "/run/secrets/heartbeat-tls-server/private-key",
      );
      expect(readPaths).toEqual([
        CONTROL_PLANE_TLS_PRIVATE_KEY_PATH,
        CONTROL_PLANE_TLS_CERTIFICATE_PATH,
      ]);
      expect(application.listenCalls).toEqual([{ host: "0.0.0.0", port: 8443 }]);
      expect(privateKey).toEqual(Buffer.from("listener-private-key-marker", "utf8"));
      expect(certificate).toEqual(Buffer.from("listener-certificate-marker", "utf8"));
      assertProductionLoggerConfiguration(capturedOptions, certificate, privateKey, [
        authorizationMarker,
        bodyMarker,
        queryMarker,
        errorMarker,
      ]);

      const heartbeatService = assertApplicationDependencies(capturedDependencies);
      expect(await heartbeatService.record({ credentialId, secret: inputSecret })).toBe(true);
      expect(uuidCalls).toBe(1);
      expect(transactionClient.releaseCalls).toBe(1);
      expect(
        transactionClient.queries.some((query) =>
          query.text.includes("remoteops.device_heartbeat_receipts"),
        ),
      ).toBe(true);

      expect(application.hooks).toHaveLength(1);
      const onClose = application.hooks[0];
      if (onClose === undefined) {
        throw new Error("listener bootstrap did not register an onClose hook");
      }
      await onClose();
      await onClose();

      expect(runtimePool.endCalls()).toBe(1);
      // ADR-009: the last device ingress summary, before the pool closes.
      expect(order).toEqual(["device ingress summary", "pool end"]);
      expect(application.logs[0]?.object).toMatchObject({
        admission: { active: 0, peakWaiting: 0, waiting: 0 },
        event: "device-ingress-summary",
        pool: { idle: 0, total: 1, waiting: 0 },
        routes: [],
      });
      expect(privateKey.every((byte) => byte === 0)).toBe(true);
      expect(certificate).toEqual(Buffer.from("listener-certificate-marker", "utf8"));
    } finally {
      inputSecretBytes.fill(0);
      privateKey.fill(0);
      databaseVerifier.fill(0);
    }
  });

  it("logs each lost database connection once, without its error's texts", async () => {
    const runtimePool = createRuntimePool(new RecordingTransactionClient([]));
    const application = createCapturingApplication();
    await startServer({
      appFactory: (): FastifyInstance => application.app,
      poolFactory: (): Pool => runtimePool.pool,
      readFile: (): Buffer => Buffer.from("lost-connection-tls-marker", "utf8"),
      verifierLoader: (): DeviceRegistrationVerifier => createVerifier(),
    });

    // As pg does: an idle connection's error reaches its client, then the pool.
    const idle = new EventEmitter();
    runtimePool.events.emit("connect", idle);
    const closed = Object.assign(new Error("closed: lost-connection-marker"), {
      client: { secretKey: "lost-connection-marker" },
      code: "57P01",
    });
    idle.emit("error", closed);
    runtimePool.events.emit("error", closed, idle);

    // In use, the reason can come first and the end of the connection after it.
    const inUse = new EventEmitter();
    runtimePool.events.emit("connect", inUse);
    inUse.emit("error", Object.assign(new Error("lost-connection-marker"), { code: "ECONNRESET" }));
    inUse.emit("error", new Error("lost-connection-marker"));

    expect(application.logs).toEqual(
      ["57P01", "ECONNRESET"].map((code) => ({
        message: "database connection lost",
        object: {
          error: { code, type: "Error" },
          event: "database-connection-lost",
          stack: expect.any(Array) as unknown,
        },
      })),
    );
    expectMarkersAbsent(application.logs, ["lost-connection-marker"]);
    await application.hooks[0]?.();
  });

  it("composes enabled OIDC authentication before listening", async () => {
    const privateKey = Buffer.from("oidc-listener-private-key", "utf8");
    const certificate = Buffer.from("oidc-listener-certificate", "utf8");
    const clientSecret = Buffer.from("synthetic-oidc-client-secret-value-123456789", "ascii");
    const secretPath = "/run/secrets/operator-oidc-client/client-secret";
    const runtimePool = createRuntimePool(new RecordingTransactionClient([]));
    const application = createCapturingApplication();
    let capturedConfiguration: EnabledOperatorAuthenticationConfiguration | undefined;
    let capturedDependencies: unknown;
    const oidcClient: OperatorOidcClient = {
      async beginAuthorization() {
        throw new Error("unexpected login initiation");
      },
      async completeAuthorization() {
        throw new Error("unexpected callback completion");
      },
    };

    try {
      await startServer({
        appFactory: (dependencies: unknown): FastifyInstance => {
          capturedDependencies = dependencies;
          return application.app;
        },
        environment: {
          REMOTEOPS_OPERATOR_EXTERNAL_ORIGIN: "https://ops.example.test",
          REMOTEOPS_OPERATOR_OIDC_CLIENT_ID: "remoteops-control-plane",
          REMOTEOPS_OPERATOR_OIDC_CLIENT_SECRET_FILE: secretPath,
          REMOTEOPS_OPERATOR_OIDC_ISSUER: "https://identity.example.test/tenant",
          REMOTEOPS_OPERATOR_OIDC_REQUIRED_MFA_ACR: "urn:example:acr:mfa",
        },
        oidcClientFactory: async (configuration) => {
          capturedConfiguration = configuration;
          return oidcClient;
        },
        poolFactory: () => runtimePool.pool,
        readFile: (path: string): Buffer => {
          if (path === CONTROL_PLANE_TLS_PRIVATE_KEY_PATH) {
            return privateKey;
          }
          if (path === CONTROL_PLANE_TLS_CERTIFICATE_PATH) {
            return certificate;
          }
          if (path === secretPath) {
            return clientSecret;
          }
          throw new Error("unexpected startup file read");
        },
        verifierLoader: () => createVerifier(),
      });

      expect(capturedConfiguration).toMatchObject({
        callbackUri: "https://ops.example.test/auth/callback",
        clientId: "remoteops-control-plane",
        enabled: true,
        externalOrigin: "https://ops.example.test",
        issuer: "https://identity.example.test/tenant",
        requiredMfaAcr: "urn:example:acr:mfa",
      });
      const dependencies = asRecord(capturedDependencies, "application dependencies");
      const authentication = asRecord(
        dependencies.operatorAuthentication,
        "operator authentication dependency",
      );
      expect(authentication.externalOrigin).toBe("https://ops.example.test");
      expect(asRecord(authentication.service, "operator authentication service")).toMatchObject({});
      expect(typeof dependencies.trustedPrincipalResolver).toBe("function");
      const resolver = dependencies.trustedPrincipalResolver as (
        request: unknown,
      ) => Promise<unknown>;
      await expect(
        resolver({ headers: {}, method: "GET", raw: { rawHeaders: [] } }),
      ).resolves.toBeUndefined();
      expect(application.listenCalls).toEqual([{ host: "0.0.0.0", port: 8443 }]);
      expect(clientSecret.every((byte) => byte === 0)).toBe(true);

      const onClose = application.hooks[0];
      if (onClose === undefined) {
        throw new Error("listener bootstrap did not register an onClose hook");
      }
      await onClose();
      expect(runtimePool.endCalls()).toBe(1);
    } finally {
      privateKey.fill(0);
      clientSecret.fill(0);
    }
  });

  it("fails closed for empty TLS files and reader errors", async () => {
    for (const emptyPath of [
      CONTROL_PLANE_TLS_CERTIFICATE_PATH,
      CONTROL_PLANE_TLS_PRIVATE_KEY_PATH,
    ]) {
      const privateKey = Buffer.from("empty-file-private-key-marker", "utf8");
      const certificate = Buffer.from("empty-file-certificate-marker", "utf8");
      const runtimePool = createRuntimePool(new RecordingTransactionClient([]));
      const application = createCapturingApplication();
      const readPaths: string[] = [];
      let appFactoryCalls = 0;
      let verifierLoaderCalls = 0;

      try {
        await expect(
          startServer({
            appFactory: (): FastifyInstance => {
              appFactoryCalls += 1;
              return application.app;
            },
            poolFactory: (): Pool => runtimePool.pool,
            readFile: (path: string): Buffer => {
              readPaths.push(path);
              return path === emptyPath
                ? Buffer.alloc(0)
                : path === CONTROL_PLANE_TLS_PRIVATE_KEY_PATH
                  ? privateKey
                  : certificate;
            },
            uuidFactory: (): string => "ffffffff-ffff-4fff-8fff-ffffffffffff",
            verifierLoader: (): DeviceRegistrationVerifier => {
              verifierLoaderCalls += 1;
              return createVerifier();
            },
          }),
        ).rejects.toBeInstanceOf(Error);

        expect(readPaths).toEqual(
          emptyPath === CONTROL_PLANE_TLS_PRIVATE_KEY_PATH
            ? [CONTROL_PLANE_TLS_PRIVATE_KEY_PATH]
            : [CONTROL_PLANE_TLS_PRIVATE_KEY_PATH, CONTROL_PLANE_TLS_CERTIFICATE_PATH],
        );
        expect(appFactoryCalls).toBe(0);
        expect(verifierLoaderCalls).toBe(0);
        expect(runtimePool.endCalls()).toBe(0);
        if (emptyPath === CONTROL_PLANE_TLS_CERTIFICATE_PATH) {
          expect(privateKey.every((byte) => byte === 0)).toBe(true);
        } else {
          expect(privateKey).toEqual(Buffer.from("empty-file-private-key-marker", "utf8"));
        }
      } finally {
        privateKey.fill(0);
        certificate.fill(0);
      }
    }

    const readerFailure = new Error("synthetic TLS reader failure");
    const runtimePool = createRuntimePool(new RecordingTransactionClient([]));
    let appFactoryCalls = 0;

    await expect(
      startServer({
        appFactory: (): FastifyInstance => {
          appFactoryCalls += 1;
          return createCapturingApplication().app;
        },
        poolFactory: (): Pool => runtimePool.pool,
        readFile: (): Buffer => {
          throw readerFailure;
        },
        uuidFactory: (): string => "ffffffff-ffff-4fff-8fff-ffffffffffff",
        verifierLoader: (): DeviceRegistrationVerifier => createVerifier(),
      }),
    ).rejects.toBe(readerFailure);

    expect(appFactoryCalls).toBe(0);
    expect(runtimePool.endCalls()).toBe(0);
    expect(readerFailure.message).toBe("synthetic TLS reader failure");
    expect(readerFailure.message).not.toContain(CONTROL_PLANE_TLS_PRIVATE_KEY_PATH);
    expect(readerFailure.message).not.toContain(CONTROL_PLANE_TLS_CERTIFICATE_PATH);
  });

  it("cleans up after app construction or listener failures", async () => {
    const appFactoryFailure = new Error("synthetic application factory failure");
    const appFactoryPrivateKey = Buffer.from("factory-failure-private-key-marker", "utf8");
    const appFactoryCertificate = Buffer.from("factory-failure-certificate-marker", "utf8");
    const appFactoryPool = createRuntimePool(new RecordingTransactionClient([]));

    try {
      await expect(
        startServer({
          appFactory: (): FastifyInstance => {
            throw appFactoryFailure;
          },
          poolFactory: (): Pool => appFactoryPool.pool,
          readFile: (path: string): Buffer =>
            path === CONTROL_PLANE_TLS_PRIVATE_KEY_PATH
              ? appFactoryPrivateKey
              : appFactoryCertificate,
          uuidFactory: (): string => "ffffffff-ffff-4fff-8fff-ffffffffffff",
          verifierLoader: (): DeviceRegistrationVerifier => createVerifier(),
        }),
      ).rejects.toBe(appFactoryFailure);

      expect(appFactoryPool.endCalls()).toBe(1);
      expect(appFactoryPrivateKey.every((byte) => byte === 0)).toBe(true);
      expectMarkersAbsent(appFactoryFailure, [
        "factory-failure-private-key-marker",
        "factory-failure-certificate-marker",
      ]);
    } finally {
      appFactoryPrivateKey.fill(0);
      appFactoryCertificate.fill(0);
    }

    const listenFailure = new Error("synthetic listener failure");
    const listenPrivateKey = Buffer.from("listen-failure-private-key-marker", "utf8");
    const listenCertificate = Buffer.from("listen-failure-certificate-marker", "utf8");
    const listenPool = createRuntimePool(new RecordingTransactionClient([]));
    const application = createCapturingApplication(listenFailure);

    try {
      await expect(
        startServer({
          appFactory: (): FastifyInstance => application.app,
          poolFactory: (): Pool => listenPool.pool,
          readFile: (path: string): Buffer =>
            path === CONTROL_PLANE_TLS_PRIVATE_KEY_PATH ? listenPrivateKey : listenCertificate,
          uuidFactory: (): string => "ffffffff-ffff-4fff-8fff-ffffffffffff",
          verifierLoader: (): DeviceRegistrationVerifier => createVerifier(),
        }),
      ).rejects.toBe(listenFailure);

      expect(application.closeCalls()).toBe(1);
      expect(application.hooks).toHaveLength(1);
      expect(listenPool.endCalls()).toBe(1);
      expect(listenPrivateKey.every((byte) => byte === 0)).toBe(true);
      expectMarkersAbsent(listenFailure, [
        "listen-failure-private-key-marker",
        "listen-failure-certificate-marker",
      ]);

      const onClose = application.hooks[0];
      if (onClose === undefined) {
        throw new Error("failed listener did not retain its cleanup hook");
      }
      await onClose();
      await onClose();
      expect(listenPool.endCalls()).toBe(1);
    } finally {
      listenPrivateKey.fill(0);
      listenCertificate.fill(0);
    }
  });
});
