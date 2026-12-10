import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import { createApp, type ControlPlaneAppOptions, type ControlPlaneDependencies } from "./app.js";
import {
  createAdmittedTransactionRunner,
  createDeviceIngressAdmission,
} from "./device-ingress/admission.js";
import {
  createDeviceRateLimiter,
  createSourceRejectionLimiter,
} from "./device-ingress/rate-limit.js";
import {
  DeviceIngressSummary,
  startDeviceIngressSummaries,
  type DeviceIngressSummaries,
} from "./device-ingress/summary.js";
import { createRuntimePool, reportLostConnections } from "./database/runtime-pool.js";
import createDeviceHeartbeatService from "./device-heartbeat/service.js";
import { DeviceHealthRepository } from "./device-health/repository.js";
import createDeviceHealthService from "./device-health/service.js";
import { ControlPlaneCondition } from "./device-presence/policy.js";
import { DevicePresenceRepository } from "./device-presence/repository.js";
import {
  createCredentialRecoveryAuthorizationService,
  createCredentialRevocationService,
  createInitialDeviceEnrollmentService,
  createInitialRegistrationMaterialIssuanceService,
  createPgTransactionRunner,
} from "./device-registration/service.js";
import { loadDeviceRegistrationVerifier } from "./device-registration/verifier.js";
import { describeFailure } from "./http/operator-failures.js";
import { AssetRepository } from "./inventory/asset-repository.js";
import { SiteRepository } from "./inventory/site-repository.js";
import { IncidentRepository } from "./incidents/repository.js";
import { createIncidentService } from "./incidents/service.js";
import {
  disposeOperatorOidcClientSecret,
  loadOperatorAuthenticationConfiguration,
  type EnabledOperatorAuthenticationConfiguration,
} from "./operator-authentication/configuration.js";
import {
  createOperatorOidcClient,
  type OperatorOidcClient,
} from "./operator-authentication/oidc-client.js";
import { OperatorAuthenticationRepository } from "./operator-authentication/repository.js";
import { OperatorAuthenticationService } from "./operator-authentication/service.js";
import { UserDirectory } from "./organization-membership/user-directory.js";
import { createDeviceJobService } from "./remote-jobs/device-service.js";
import { RemoteJobRepository } from "./remote-jobs/repository.js";
import { RunbookCatalogRepository } from "./runbooks/repository.js";
import { createMembershipAuthorizationPolicy } from "./tenant-authorization/policy.js";

export const CONTROL_PLANE_LISTEN_HOST = "0.0.0.0";
export const CONTROL_PLANE_LISTEN_PORT = 8443;
// ADR-011: a read-only directory mount of the server TLS volume.
export const CONTROL_PLANE_TLS_CERTIFICATE_PATH = "/run/secrets/heartbeat-tls-server/certificate";
export const CONTROL_PLANE_TLS_PRIVATE_KEY_PATH = "/run/secrets/heartbeat-tls-server/private-key";

type DeviceRegistrationVerifier = ReturnType<typeof loadDeviceRegistrationVerifier>;
type TlsFileReader = (path: string) => Buffer;
type OperatorOidcClientFactory = (
  configuration: EnabledOperatorAuthenticationConfiguration,
) => Promise<OperatorOidcClient>;
type ControlPlaneAppFactory = (
  dependencies: ControlPlaneDependencies,
  options: ControlPlaneAppOptions,
) => FastifyInstance;

export interface StartControlPlaneServerOverrides {
  readonly appFactory?: ControlPlaneAppFactory;
  readonly environment?: NodeJS.ProcessEnv;
  readonly oidcClientFactory?: OperatorOidcClientFactory;
  readonly poolFactory?: () => Pool;
  readonly readFile?: TlsFileReader;
  readonly uuidFactory?: () => string;
  readonly verifierLoader?: () => DeviceRegistrationVerifier;
}

interface TlsMaterial {
  readonly certificate: Buffer;
  readonly privateKey: Buffer;
}

function requireNonEmptyTlsBuffer(value: Buffer): Buffer {
  if (!Buffer.isBuffer(value) || value.byteLength === 0) {
    throw new Error("TLS material is unavailable");
  }

  return value;
}

function readTlsMaterial(readFile: TlsFileReader): TlsMaterial {
  const privateKey = requireNonEmptyTlsBuffer(readFile(CONTROL_PLANE_TLS_PRIVATE_KEY_PATH));

  try {
    return {
      certificate: requireNonEmptyTlsBuffer(readFile(CONTROL_PLANE_TLS_CERTIFICATE_PATH)),
      privateKey,
    };
  } catch (error) {
    privateKey.fill(0);
    throw error;
  }
}

function createCleanup(
  privateKey: Buffer,
  pool: () => Pool | undefined,
  beforePoolEnd: () => void = () => undefined,
): () => Promise<void> {
  let cleanup: Promise<void> | undefined;

  return async (): Promise<void> => {
    cleanup ??= (async (): Promise<void> => {
      try {
        // The last device ingress summary still reads the open pool.
        beforePoolEnd();
      } catch {
        // A summary failure must not keep the pool open.
      }
      try {
        await pool()?.end();
      } catch {
        // Do not replace a listener failure with a cleanup failure.
      } finally {
        try {
          privateKey.fill(0);
        } catch {
          // Cleanup remains deterministic even if a caller supplied an invalid buffer.
        }
      }
    })();

    await cleanup;
  };
}

function safeStatusCode(value: unknown): number {
  if (typeof value !== "object" || value === null || !("statusCode" in value)) {
    return 0;
  }

  const statusCode = value.statusCode;
  return typeof statusCode === "number" && Number.isFinite(statusCode) ? statusCode : 0;
}

function createProductionLoggerConfiguration(): NonNullable<
  ControlPlaneAppOptions["loggerConfiguration"]
> {
  return {
    level: "info",
    redact: {
      censor: "[REDACTED]",
      paths: [
        "req.headers.authorization",
        "request.headers.authorization",
        "headers.authorization",
      ],
    },
    serializers: {
      err: () => ({ type: "Error" }),
      req: () => ({ event: "control-plane-request" }),
      res: (response: unknown) => ({ statusCode: safeStatusCode(response) }),
    },
  };
}

export async function startControlPlaneServer(
  overrides: StartControlPlaneServerOverrides = {},
): Promise<FastifyInstance> {
  const readFile = overrides.readFile ?? ((path: string): Buffer => readFileSync(path));
  const poolFactory = overrides.poolFactory ?? createRuntimePool;
  const verifierLoader = overrides.verifierLoader ?? loadDeviceRegistrationVerifier;
  const appFactory = overrides.appFactory ?? createApp;
  const environment = overrides.environment ?? process.env;
  const oidcClientFactory = overrides.oidcClientFactory ?? createOperatorOidcClient;
  const uuidFactory = overrides.uuidFactory ?? randomUUID;
  const { certificate, privateKey } = readTlsMaterial(readFile);
  let pool: Pool | undefined;
  let app: FastifyInstance | undefined;
  let summaries: DeviceIngressSummaries | undefined;
  const cleanup = createCleanup(
    privateKey,
    () => pool,
    () => summaries?.stop(),
  );

  try {
    const authenticationConfiguration = loadOperatorAuthenticationConfiguration(
      environment,
      readFile,
    );
    let oidcClient: OperatorOidcClient | undefined;
    if (authenticationConfiguration.enabled) {
      try {
        oidcClient = await oidcClientFactory(authenticationConfiguration);
      } finally {
        disposeOperatorOidcClientSecret(authenticationConfiguration.clientSecret);
      }
    }

    pool = poolFactory();
    const verifier = verifierLoader();
    const transactionRunner = createPgTransactionRunner(pool);
    // ADR-009: device transactions pass a bounded admission; operator ones do not.
    const deviceAdmission = createDeviceIngressAdmission();
    const deviceTransactionRunner = createAdmittedTransactionRunner(
      transactionRunner,
      deviceAdmission,
    );
    // ADR-009: counts and times device responses for the summary.
    const deviceIngressSummary = new DeviceIngressSummary();
    const deviceRateLimiter = createDeviceRateLimiter();
    // ADR-009: this instance's start and refused device traffic.
    const controlPlaneCondition = new ControlPlaneCondition(new Date());
    let operatorAuthentication: ControlPlaneDependencies["operatorAuthentication"];
    let trustedPrincipalResolver: ControlPlaneDependencies["trustedPrincipalResolver"] = () =>
      undefined;
    if (authenticationConfiguration.enabled && oidcClient !== undefined) {
      const authenticationService = new OperatorAuthenticationService(
        new OperatorAuthenticationRepository(pool),
        oidcClient,
        authenticationConfiguration.externalOrigin,
      );
      operatorAuthentication = {
        externalOrigin: authenticationConfiguration.externalOrigin,
        service: authenticationService,
      };
      trustedPrincipalResolver = (request) =>
        authenticationService.resolvePrincipal({
          method: request.method,
          origin: request.headers.origin,
          rawHeaders: request.raw.rawHeaders,
        });
    }

    const dependencies: ControlPlaneDependencies = {
      assetRepository: new AssetRepository(pool),
      authorizationPolicy: createMembershipAuthorizationPolicy(pool),
      credentialRecoveryAuthorizationService: createCredentialRecoveryAuthorizationService({
        transactionRunner,
        uuidFactory,
        verifier,
      }),
      credentialRevocationService: createCredentialRevocationService({
        transactionRunner,
        uuidFactory,
      }),
      deviceEnrollmentService: createInitialDeviceEnrollmentService({
        transactionRunner: deviceTransactionRunner,
        uuidFactory,
        verifier,
      }),
      deviceHeartbeatService: createDeviceHeartbeatService({
        deviceRateLimiter,
        transactionRunner: deviceTransactionRunner,
        uuidFactory,
        verifier,
      }),
      deviceHealthRepository: new DeviceHealthRepository(pool),
      deviceSourceRejectionLimiter: createSourceRejectionLimiter(),
      controlPlaneCondition,
      deviceIngressRecorder: deviceIngressSummary,
      deviceJobService: createDeviceJobService({
        deviceRateLimiter,
        transactionRunner: deviceTransactionRunner,
        verifier,
      }),
      deviceHealthService: createDeviceHealthService({
        deviceRateLimiter,
        transactionRunner: deviceTransactionRunner,
        verifier,
      }),
      devicePresenceRepository: new DevicePresenceRepository(
        pool,
        () => new Date(),
        controlPlaneCondition,
      ),
      incidentRepository: new IncidentRepository(pool),
      incidentService: createIncidentService({
        transactionRunner,
        uuidFactory,
      }),
      ...(operatorAuthentication === undefined ? {} : { operatorAuthentication }),
      registrationMaterialIssuanceService: createInitialRegistrationMaterialIssuanceService({
        transactionRunner,
        uuidFactory,
        verifier,
      }),
      remoteJobRepository: new RemoteJobRepository(pool, uuidFactory),
      runbookRepository: new RunbookCatalogRepository(pool),
      siteRepository: new SiteRepository(pool),
      trustedPrincipalResolver,
      userDirectory: new UserDirectory(pool),
    };
    const options: ControlPlaneAppOptions = {
      disableRequestLogging: true,
      https: {
        cert: certificate,
        key: privateKey,
        minVersion: "TLSv1.2",
      },
      loggerConfiguration: createProductionLoggerConfiguration(),
    };

    app = appFactory(dependencies, options);
    app.addHook("onClose", cleanup);
    const { log } = app;
    // In time for every connection: the pool opens the first one for a request.
    reportLostConnections(pool, (error) => {
      log.warn(
        { event: "database-connection-lost", ...describeFailure(error) },
        "database connection lost",
      );
    });
    await app.listen({ host: CONTROL_PLANE_LISTEN_HOST, port: CONTROL_PLANE_LISTEN_PORT });
    // One summary a minute; the cleanup logs the last one before the pool closes.
    summaries = startDeviceIngressSummaries({
      admission: deviceAdmission,
      logger: app.log,
      pool,
      summary: deviceIngressSummary,
    });
    return app;
  } catch (error) {
    if (app !== undefined) {
      try {
        await app.close();
      } catch {
        // The original bootstrap error is authoritative.
      }
    }

    await cleanup();
    throw error;
  }
}

async function startAsMainModule(): Promise<void> {
  try {
    const app = await startControlPlaneServer();
    let close: Promise<void> | undefined;
    const closeSafely = (): Promise<void> => {
      close ??= app.close().catch(() => undefined);
      return close;
    };

    process.once("SIGINT", () => {
      void closeSafely();
    });
    process.once("SIGTERM", () => {
      void closeSafely();
    });
  } catch {
    process.stderr.write("control-plane server startup failed\n");
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  void startAsMainModule();
}
