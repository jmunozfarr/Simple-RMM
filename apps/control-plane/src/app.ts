import { STATUS_CODES } from "node:http";
import type { ServerOptions as HttpsServerOptions } from "node:https";
import type { Socket } from "node:net";

import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyLoggerOptions,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";

import { renderConsoleErrorPage, renderSignInRequiredPage } from "./console/error-pages.js";
import { createConsoleViewer, type ConsoleViewer } from "./console/layout.js";
import { readConsolePreferences } from "./console/preferences.js";
import { registerConsolePreferenceRoutes } from "./console/preference-routes.js";
import { isConsoleRequest, sendConsolePage } from "./console/reply.js";
import { registerConsoleStylesheetRoute } from "./console/stylesheet.js";
import {
  registerDeviceHealthReadRoutes,
  type DeviceHealthReadRepository,
} from "./device-health/read-routes.js";
import { registerDeviceHealthRoutes } from "./device-health/routes.js";
import type { DeviceHealthService as DeviceHealthIngestionService } from "./device-health/service.js";
import {
  registerDeviceHeartbeatRoutes,
  type DeviceHeartbeatService,
} from "./device-heartbeat/routes.js";
import {
  registerDevicePresenceRoutes,
  type DevicePresenceReadRepository,
} from "./device-presence/routes.js";
import {
  sendDeviceRateLimited,
  sourceKey,
  type TokenBucketLimiter,
} from "./device-ingress/rate-limit.js";
import {
  UNMATCHED_DEVICE_ROUTE,
  type DeviceIngressRequestRecorder,
} from "./device-ingress/summary.js";
import {
  DEVICE_ENROLLMENT_PATH,
  registerDeviceEnrollmentRoutes,
  type DeviceEnrollmentRouteService,
} from "./device-registration/enrollment-routes.js";
import {
  registerDeviceCredentialRoutes,
  type CredentialRecoveryAuthorizationService,
  type CredentialRevocationService,
  type RegistrationMaterialIssuanceService,
} from "./device-registration/operator-routes.js";
import { logOperatorFailure, logOperatorSessionFailure } from "./http/operator-failures.js";
import type { OperatorRouteScope } from "./http/operator-routes.js";
import {
  registerIncidentLifecycleRoutes,
  registerIncidentReadRoutes,
  registerIncidentRecordingRoutes,
  type IncidentLifecycleService,
  type IncidentReadRepository,
} from "./incidents/routes.js";
import type { AssetRepository } from "./inventory/asset-repository.js";
import { registerInventoryRoutes } from "./inventory/routes.js";
import type { SiteRepository } from "./inventory/site-repository.js";
import type { UserDisplayNameReader } from "./organization-membership/user-directory.js";
import { registerOverviewRoute } from "./overview-dashboard/routes.js";
import {
  registerDisabledOperatorAuthenticationRoutes,
  registerOperatorAuthenticationRoutes,
  type OperatorAuthenticationRouteOptions,
} from "./operator-authentication/routes.js";
import { registerDeviceJobRoutes } from "./remote-jobs/device-routes.js";
import type { DeviceJobService } from "./remote-jobs/device-service.js";
import type { RemoteJobStore } from "./remote-jobs/repository.js";
import { registerMaintenanceRequestRoutes } from "./remote-jobs/request-routes.js";
import { registerRemoteJobRoutes } from "./remote-jobs/routes.js";
import type { RunbookCatalogReader } from "./runbooks/repository.js";
import { registerRunbookRoutes } from "./runbooks/routes.js";
import {
  resolveTrustedOperatorPrincipal,
  type OperatorPrincipal,
  type TrustedPrincipalResolver,
} from "./tenant-authorization/context.js";
import type {
  AuthorizationScope,
  MembershipAuthorizationAction,
  MembershipAuthorizationPolicy,
} from "./tenant-authorization/policy.js";

export type {
  CredentialRecoveryAuthorizationService,
  CredentialRevocationService,
  RegistrationMaterialIssuanceService,
} from "./device-registration/operator-routes.js";
export type { DeviceHealthReadRepository } from "./device-health/read-routes.js";
export type { DeviceHeartbeatService } from "./device-heartbeat/routes.js";
export type { DevicePresenceReadRepository } from "./device-presence/routes.js";
export type { IncidentLifecycleService, IncidentReadRepository } from "./incidents/routes.js";

const deviceHealthInvalidRequestResponseBody = '{"error":"invalid request"}';

function rawPacketTargetsDeviceHealth(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("rawPacket" in error)) {
    return false;
  }

  const rawPacket = error.rawPacket;
  if (!Buffer.isBuffer(rawPacket)) {
    return false;
  }

  const firstLineEnd = rawPacket.indexOf("\r\n", "ascii");
  if (firstLineEnd < 0) {
    return false;
  }

  const firstLine = rawPacket.subarray(0, firstLineEnd).toString("ascii");
  const [method, requestTarget, httpVersion] = firstLine.split(" ");
  return (
    method === "POST" &&
    (requestTarget === "/v1/device/health" ||
      requestTarget?.startsWith("/v1/device/health?") === true) &&
    (httpVersion === "HTTP/1.0" || httpVersion === "HTTP/1.1")
  );
}

function clientErrorStatusCode(error: unknown): number {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) {
    return 400;
  }

  const statusCode = error.statusCode;
  return typeof statusCode === "number" && Number.isInteger(statusCode) && statusCode >= 400
    ? statusCode
    : 400;
}

function clientErrorResponse(statusCode: number, body: string): string {
  return [
    `HTTP/1.1 ${statusCode} ${STATUS_CODES[statusCode] ?? "Bad Request"}`,
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body, "utf8")}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");
}

function handleClientError(error: Error, socket: Socket): void {
  if (!socket.writable) {
    return;
  }

  if (rawPacketTargetsDeviceHealth(error)) {
    socket.end(clientErrorResponse(400, deviceHealthInvalidRequestResponseBody));
    return;
  }

  const statusCode = clientErrorStatusCode(error);
  const statusText = STATUS_CODES[statusCode] ?? "Bad Request";
  socket.end(
    clientErrorResponse(
      statusCode,
      JSON.stringify({ error: statusText, message: "Client Error", statusCode }),
    ),
  );
}

interface ControlPlaneLogger {
  readonly level: string;
  child(...arguments_: unknown[]): ControlPlaneLogger;
  debug(...arguments_: unknown[]): void;
  error(...arguments_: unknown[]): void;
  fatal(...arguments_: unknown[]): void;
  info(...arguments_: unknown[]): void;
  trace(...arguments_: unknown[]): void;
  warn(...arguments_: unknown[]): void;
}

function clientRequestErrorStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) {
    return undefined;
  }

  const statusCode = error.statusCode;
  if (
    typeof statusCode === "number" &&
    Number.isInteger(statusCode) &&
    statusCode >= 400 &&
    statusCode <= 499
  ) {
    return statusCode;
  }

  return undefined;
}

export type DeviceHealthService = Pick<DeviceHealthIngestionService, "record">;

type ControlPlaneAppBaseOptions = Readonly<{
  readonly disableRequestLogging?: true;
  readonly https?: HttpsServerOptions;
}>;

export interface ControlPlaneLoggerConfiguration {
  readonly level: "info";
  readonly redact: Readonly<{
    readonly censor: "[REDACTED]";
    readonly paths: readonly string[];
  }>;
  readonly serializers: Readonly<{
    readonly err: (error: unknown) => Readonly<{ readonly type: "Error" }>;
    readonly req: (request: unknown) => Readonly<{ readonly event: "control-plane-request" }>;
    readonly res: (response: unknown) => Readonly<{ readonly statusCode: number }>;
  }>;
}

export type ControlPlaneAppOptions =
  | (ControlPlaneAppBaseOptions &
      Readonly<{
        readonly logger?: ControlPlaneLogger;
        readonly loggerConfiguration?: never;
      }>)
  | (ControlPlaneAppBaseOptions &
      Readonly<{
        readonly logger?: never;
        readonly loggerConfiguration?: ControlPlaneLoggerConfiguration;
      }>);

export interface RefusedTrafficRecorder {
  recordRefusedTraffic(): void;
}

export interface ControlPlaneDependencies {
  readonly assetRepository: AssetRepository;
  readonly authorizationPolicy: MembershipAuthorizationPolicy;
  readonly credentialRecoveryAuthorizationService: CredentialRecoveryAuthorizationService;
  readonly credentialRevocationService: CredentialRevocationService;
  // ADR-008: where the console's `401` page links to sign in. The development
  // server replaces the default, the OIDC sign-in.
  readonly consoleSignInPath?: string;
  readonly deviceEnrollmentService?: DeviceEnrollmentRouteService;
  readonly deviceHealthRepository?: DeviceHealthReadRepository;
  readonly deviceJobService?: DeviceJobService;
  readonly deviceHealthService?: DeviceHealthService;
  readonly deviceHeartbeatService?: DeviceHeartbeatService;
  // ADR-009: counts and times device responses for the periodic summary.
  readonly deviceIngressRecorder?: DeviceIngressRequestRecorder;
  // ADR-009: records device `503`s for degraded presence.
  readonly controlPlaneCondition?: RefusedTrafficRecorder;
  // ADR-009: per-source limit on rejected device requests and enrollment attempts.
  readonly deviceSourceRejectionLimiter?: TokenBucketLimiter;
  readonly devicePresenceRepository?: DevicePresenceReadRepository;
  readonly incidentRepository?: IncidentReadRepository;
  readonly incidentService?: IncidentLifecycleService;
  readonly operatorAuthentication?: OperatorAuthenticationRouteOptions;
  readonly registrationMaterialIssuanceService: RegistrationMaterialIssuanceService;
  readonly remoteJobRepository?: RemoteJobStore;
  readonly runbookRepository?: RunbookCatalogReader;
  readonly siteRepository: SiteRepository;
  readonly trustedPrincipalResolver: TrustedPrincipalResolver;
  // ADR-008: the signed-in user's name in the console's header.
  readonly userDirectory?: UserDisplayNameReader;
}

function devicePath(url: string): string | undefined {
  const path = url.split("?", 1)[0] ?? "";
  return path.startsWith("/v1/device/") ? path : undefined;
}

/**
 * ADR-009: every response on a device route, by route pattern
 * (never the URL, which can hold a job identifier), status and server time.
 */
function registerDeviceIngressRecorder(
  app: FastifyInstance,
  recorder: DeviceIngressRequestRecorder,
): void {
  app.addHook("onResponse", (request, reply, done) => {
    if (devicePath(request.url) !== undefined) {
      recorder.record(
        request.routeOptions.url ?? UNMATCHED_DEVICE_ROUTE,
        reply.statusCode,
        reply.elapsedTime,
      );
    }
    done();
  });
}

/**
 * ADR-009: a `503` on a device route means the control plane
 * refused device traffic, which presence reports as `unknown`.
 */
function registerRefusedTrafficRecorder(
  app: FastifyInstance,
  condition: RefusedTrafficRecorder,
): void {
  app.addHook("onResponse", (request, reply, done) => {
    if (reply.statusCode === 503 && devicePath(request.url) !== undefined) {
      condition.recordRefusedTraffic();
    }
    done();
  });
}

/**
 * ADR-009: before any authentication, a
 * source whose bucket is empty gets `429`. Only `401` responses and enrollment
 * attempts spend it, so devices sharing an address through NAT are limited by
 * their own allowances, not by each other.
 */
function registerDeviceSourceRejectionLimit(
  app: FastifyInstance,
  limiter: TokenBucketLimiter,
): void {
  app.addHook("onRequest", (request, reply, done) => {
    const path = devicePath(request.url);
    const key = path === undefined ? undefined : sourceKey(request.socket.remoteAddress);
    if (key === undefined) {
      done();
      return;
    }
    const decision = limiter.check(key);
    if (!decision.allowed) {
      sendDeviceRateLimited(reply, app.log, decision.retryAfterSeconds);
      return;
    }
    if (path === DEVICE_ENROLLMENT_PATH) {
      limiter.spend(key);
    }
    done();
  });

  app.addHook("onResponse", (request, reply, done) => {
    const path = devicePath(request.url);
    // An enrollment attempt was already counted when it arrived.
    const key =
      path === undefined || path === DEVICE_ENROLLMENT_PATH
        ? undefined
        : sourceKey(request.socket.remoteAddress);
    if (key !== undefined && reply.statusCode === 401) {
      limiter.spend(key);
    }
    done();
  });
}

export function createApp(
  dependencies: ControlPlaneDependencies,
  options?: ControlPlaneAppOptions,
): FastifyInstance {
  if (
    typeof dependencies?.trustedPrincipalResolver !== "function" ||
    dependencies.assetRepository === undefined ||
    dependencies.authorizationPolicy === undefined ||
    dependencies.credentialRecoveryAuthorizationService === undefined ||
    dependencies.credentialRevocationService === undefined ||
    dependencies.registrationMaterialIssuanceService === undefined ||
    dependencies.siteRepository === undefined
  ) {
    throw new Error("trusted authorization dependencies are required");
  }

  if (options?.logger !== undefined && options.loggerConfiguration !== undefined) {
    throw new Error("custom logger and logger configuration cannot be combined");
  }

  // ADR-009: no reverse proxy fronts this listener, so it bounds
  // slow requests itself. The idle limit stays above the 72-second keep-alive.
  const fastifyOptions = {
    ...(options?.https === undefined ? {} : { https: options.https }),
    clientErrorHandler: handleClientError,
    connectionTimeout: 75_000,
    requestTimeout: 30_000,
    joinDuplicateHeaders: false,
    logController: new LogController({ disableRequestLogging: true }),
  };
  const app =
    options?.logger === undefined
      ? options?.loggerConfiguration === undefined
        ? Fastify(fastifyOptions)
        : Fastify({
            ...fastifyOptions,
            logger: options.loggerConfiguration as unknown as FastifyLoggerOptions,
          })
      : Fastify({
          ...fastifyOptions,
          loggerInstance: options.logger as unknown as FastifyBaseLogger,
        });

  app.get("/health", () => ({ status: "ok" }));

  // ADR-008: the console's stylesheet is public, and an unknown path under
  // `/dashboard` answers the console's `404` page.
  registerConsoleStylesheetRoute(app);
  app.register(
    (consolePaths, _options, done) => {
      consolePaths.setNotFoundHandler((request, reply) =>
        sendConsolePage(
          reply,
          404,
          renderConsoleErrorPage({
            preferences: readConsolePreferences(request.headers.cookie),
            status: 404,
            viewer: undefined,
          }),
        ),
      );
      done();
    },
    { prefix: "/dashboard" },
  );

  if (dependencies.deviceIngressRecorder !== undefined) {
    registerDeviceIngressRecorder(app, dependencies.deviceIngressRecorder);
  }
  if (dependencies.controlPlaneCondition !== undefined) {
    registerRefusedTrafficRecorder(app, dependencies.controlPlaneCondition);
  }
  if (dependencies.deviceSourceRejectionLimiter !== undefined) {
    registerDeviceSourceRejectionLimit(app, dependencies.deviceSourceRejectionLimiter);
  }

  if (dependencies.operatorAuthentication !== undefined) {
    registerOperatorAuthenticationRoutes(app, dependencies.operatorAuthentication);
  } else {
    registerDisabledOperatorAuthenticationRoutes(app);
  }

  if (dependencies.deviceHeartbeatService !== undefined) {
    registerDeviceHeartbeatRoutes(app, dependencies.deviceHeartbeatService);
  }

  if (dependencies.deviceHealthService !== undefined) {
    registerDeviceHealthRoutes(app, dependencies.deviceHealthService);
  }

  if (dependencies.deviceEnrollmentService !== undefined) {
    registerDeviceEnrollmentRoutes(app, dependencies.deviceEnrollmentService);
  }

  if (dependencies.deviceJobService !== undefined) {
    registerDeviceJobRoutes(app, dependencies.deviceJobService);
  }

  app.register((protectedRoutes) => {
    const principals = new WeakMap<FastifyRequest, OperatorPrincipal>();
    const consoleSignInPath = dependencies.consoleSignInPath ?? "/auth/login";

    // ADR-008: under `/dashboard`, refusals and errors answer console pages.
    function sendUnauthenticated(request: FastifyRequest, reply: FastifyReply): FastifyReply {
      return isConsoleRequest(request)
        ? sendConsolePage(
            reply,
            401,
            renderSignInRequiredPage(
              consoleSignInPath,
              readConsolePreferences(request.headers.cookie),
            ),
          )
        : reply.code(401).send({ error: "unauthenticated" });
    }

    async function consoleViewer(request: FastifyRequest): Promise<ConsoleViewer> {
      const principal = principals.get(request);
      const displayName =
        principal === undefined || dependencies.userDirectory === undefined
          ? undefined
          : await dependencies.userDirectory.findDisplayName(principal.userId);
      return createConsoleViewer(
        displayName,
        readConsolePreferences(request.headers.cookie),
        new Date(),
      );
    }

    protectedRoutes.setErrorHandler((error, request, reply) => {
      if (reply.sent) {
        return;
      }

      // A failure, unlike a refusal, is logged, and its answer shows the reference.
      const statusCode = clientRequestErrorStatusCode(error);
      const reference =
        statusCode === undefined
          ? logOperatorFailure(protectedRoutes.log, request, error)
          : undefined;
      if (isConsoleRequest(request)) {
        // The page reads nothing more: the failure may be the database's.
        const preferences = readConsolePreferences(request.headers.cookie);
        const viewer = principals.has(request)
          ? createConsoleViewer(undefined, preferences, new Date())
          : undefined;
        const status = statusCode ?? 500;
        return sendConsolePage(
          reply,
          status,
          renderConsoleErrorPage({ preferences, reference, status, viewer }),
        );
      }
      if (statusCode !== undefined) {
        return reply.code(statusCode).send({ error: "invalid request" });
      }

      return reply.code(500).send({ error: "internal server error", reference });
    });

    protectedRoutes.addHook("onRequest", (request, reply, done) => {
      const routeUrl = request.routeOptions.url;
      if (routeUrl === "/runbooks" || routeUrl === "/runbooks/:runbookId/versions/:version") {
        reply.header("Cache-Control", "no-store");
      }
      done();
    });

    protectedRoutes.addHook("onRequest", async (request, reply) => {
      const principal = await resolveTrustedOperatorPrincipal(
        dependencies.trustedPrincipalResolver,
        request,
        (error) => logOperatorSessionFailure(protectedRoutes.log, request, error),
      );

      if (principal === undefined) {
        return sendUnauthenticated(request, reply);
      }

      principals.set(request, principal);
    });

    async function authorize(
      request: FastifyRequest,
      reply: FastifyReply,
      action: MembershipAuthorizationAction,
    ): Promise<AuthorizationScope | undefined> {
      const principal = principals.get(request);

      if (principal === undefined) {
        sendUnauthenticated(request, reply);
        return undefined;
      }

      const scope = await dependencies.authorizationPolicy.authorize(principal, action);

      if (scope === undefined) {
        if (isConsoleRequest(request)) {
          const viewer = await consoleViewer(request);
          sendConsolePage(reply, 403, renderConsoleErrorPage({ status: 403, viewer }));
        } else {
          reply.code(403).send({ error: "forbidden" });
        }
        return undefined;
      }

      return scope;
    }

    async function authorizeIfPermitted(
      request: FastifyRequest,
      action: MembershipAuthorizationAction,
    ): Promise<AuthorizationScope | undefined> {
      const principal = principals.get(request);
      return principal === undefined
        ? undefined
        : dependencies.authorizationPolicy.authorize(principal, action);
    }

    // Every operator route registers inside this scope, so it inherits the
    // principal hook, the no-store hook and the error handler above.
    const operatorRoutes: OperatorRouteScope = {
      authorize,
      authorizeIfPermitted,
      consoleViewer,
      routes: protectedRoutes,
    };

    if (dependencies.runbookRepository !== undefined) {
      registerRunbookRoutes(operatorRoutes, dependencies.runbookRepository);
    }
    registerConsolePreferenceRoutes(operatorRoutes);
    registerInventoryRoutes(operatorRoutes, {
      assetRepository: dependencies.assetRepository,
      siteRepository: dependencies.siteRepository,
    });
    if (dependencies.deviceHealthRepository !== undefined) {
      registerDeviceHealthReadRoutes(operatorRoutes, dependencies.deviceHealthRepository);
    }
    if (dependencies.incidentRepository !== undefined) {
      registerIncidentReadRoutes(operatorRoutes, dependencies.incidentRepository);
    }
    if (dependencies.incidentService !== undefined) {
      registerIncidentLifecycleRoutes(operatorRoutes, dependencies.incidentService);
    }
    if (dependencies.devicePresenceRepository !== undefined) {
      // ADR-008: a device's page leads to recording an incident and to
      // requesting maintenance on it, each when its form's routes exist.
      const recordsIncidents = dependencies.incidentService !== undefined;
      if (recordsIncidents) {
        registerIncidentRecordingRoutes(operatorRoutes, {
          devices: dependencies.devicePresenceRepository,
          incidents: dependencies.incidentService,
        });
      }
      const requestsMaintenance =
        dependencies.remoteJobRepository !== undefined &&
        dependencies.runbookRepository !== undefined;
      if (requestsMaintenance) {
        registerMaintenanceRequestRoutes(operatorRoutes, {
          devices: dependencies.devicePresenceRepository,
          remoteJobs: dependencies.remoteJobRepository,
          runbooks: dependencies.runbookRepository,
        });
      }
      // A device's page also lists its incidents and jobs, so it needs their reads.
      registerDevicePresenceRoutes(
        operatorRoutes,
        dependencies.devicePresenceRepository,
        dependencies.incidentRepository === undefined ||
          dependencies.remoteJobRepository === undefined
          ? undefined
          : {
              incidents: dependencies.incidentRepository,
              remoteJobs: dependencies.remoteJobRepository,
            },
        { recordIncident: recordsIncidents, requestMaintenance: requestsMaintenance },
      );
    }
    registerDeviceCredentialRoutes(operatorRoutes, {
      credentialRecoveryAuthorizationService: dependencies.credentialRecoveryAuthorizationService,
      credentialRevocationService: dependencies.credentialRevocationService,
      registrationMaterialIssuanceService: dependencies.registrationMaterialIssuanceService,
    });
    if (dependencies.remoteJobRepository !== undefined) {
      registerRemoteJobRoutes(operatorRoutes, dependencies.remoteJobRepository);
    }
    // ADR-008: the console's home page reads devices, incidents and jobs.
    if (
      dependencies.devicePresenceRepository !== undefined &&
      dependencies.incidentRepository !== undefined &&
      dependencies.remoteJobRepository !== undefined
    ) {
      registerOverviewRoute(operatorRoutes, {
        devices: dependencies.devicePresenceRepository,
        incidents: dependencies.incidentRepository,
        remoteJobs: dependencies.remoteJobRepository,
      });
    }
  });

  return app;
}
