import type { FastifyInstance, FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import {
  disposeHighEntropySecret,
  type CanonicalUuid,
  type HighEntropySecret,
} from "../../src/device-registration/validation.js";

import { expectMarkersAbsent, RecordingLogger } from "./support.js";

const heartbeatPath = "/v1/device/heartbeat";
const credentialId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const authorizationMarker = "synthetic-heartbeat-authorization-marker";
const malformedAuthorizationMarker = "synthetic-malformed-authorization-marker";
const normalizedForgeryMarker = "synthetic-normalized-authorization-forgery";
const queryMarker = "synthetic-heartbeat-query-marker";
const bodyMarker = "synthetic-heartbeat-body-marker";
const errorMarker = "synthetic-heartbeat-secret-error-marker";
const cookieMarker = "synthetic-heartbeat-cookie-marker";
const validAuthorization = `Bearer ${credentialId}.${authorizationMarker}${"A".repeat(
  43 - authorizationMarker.length,
)}`;

type HeartbeatLogRecord = readonly unknown[];

type DeviceHeartbeatInput = Readonly<{
  readonly credentialId: CanonicalUuid;
  readonly secret: HighEntropySecret;
}>;

type DeviceHeartbeatService = Readonly<{
  record(input: DeviceHeartbeatInput): Promise<boolean>;
}>;

interface FutureControlPlaneDependencies extends ControlPlaneDependencies {
  readonly deviceHeartbeatService?: DeviceHeartbeatService;
}

interface FutureFastifyServerOptions {
  readonly disableRequestLogging: true;
  readonly logger: RecordingLogger;
}

type FutureCreateApp = (
  dependencies: FutureControlPlaneDependencies,
  options?: FutureFastifyServerOptions,
) => FastifyInstance;

class ConsumingHeartbeatService implements DeviceHeartbeatService {
  readonly calls: DeviceHeartbeatInput[] = [];
  readonly disposedSecrets: HighEntropySecret[] = [];

  constructor(private readonly outcome: boolean | Error) {}

  record(input: DeviceHeartbeatInput): Promise<boolean> {
    this.calls.push(input);

    try {
      if (this.outcome instanceof Error) {
        return Promise.reject(this.outcome);
      }

      return Promise.resolve(this.outcome);
    } finally {
      disposeHighEntropySecret(input.secret);
      this.disposedSecrets.push(input.secret);
    }
  }
}

function createHeartbeatApp(
  deviceHeartbeatService: DeviceHeartbeatService,
  logger: RecordingLogger,
  trustedPrincipalResolver: ControlPlaneDependencies["trustedPrincipalResolver"] = () => undefined,
): FastifyInstance {
  const futureCreateApp: FutureCreateApp = createApp;

  return futureCreateApp(
    {
      assetRepository: {} as ControlPlaneDependencies["assetRepository"],
      authorizationPolicy: {} as ControlPlaneDependencies["authorizationPolicy"],
      credentialRecoveryAuthorizationService:
        {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
      credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
      deviceHeartbeatService,
      registrationMaterialIssuanceService:
        {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
      siteRepository: {} as ControlPlaneDependencies["siteRepository"],
      trustedPrincipalResolver,
    },
    { disableRequestLogging: true, logger },
  );
}

function expectAcceptedHeartbeat(response: {
  readonly body: string;
  readonly headers: Record<string, unknown>;
  readonly statusCode: number;
}): void {
  expect(response.statusCode).toBe(204);
  expect(response.body).toBe("");
  expect(response.headers["content-type"]).toBeUndefined();
  expect(response.headers["www-authenticate"]).toBeUndefined();
}

function expectUnauthenticatedHeartbeat(response: {
  readonly body: string;
  readonly headers: Record<string, unknown>;
  readonly json: () => unknown;
  readonly statusCode: number;
}): void {
  expect(response.statusCode).toBe(401);
  expect(response.headers["content-type"]).toBe("application/json; charset=utf-8");
  expect(response.headers["www-authenticate"]).toBe('Bearer realm="remoteops"');
  expect(response.body).toBe('{"error":"unauthenticated"}');
  expect(response.json()).toEqual({ error: "unauthenticated" });
}

function expectInternalHeartbeatFailure(response: {
  readonly body: string;
  readonly headers: Record<string, unknown>;
  readonly json: () => unknown;
  readonly statusCode: number;
}): void {
  expect(response.statusCode).toBe(500);
  expect(response.headers["content-type"]).toBe("application/json; charset=utf-8");
  expect(response.headers["www-authenticate"]).toBeUndefined();
  expect(response.body).toBe('{"error":"internal server error"}');
  expect(response.json()).toEqual({ error: "internal server error" });
}

function expectServiceSecretsConsumed(
  service: ConsumingHeartbeatService,
  expectedCallCount: number,
): void {
  expect(service.calls).toHaveLength(expectedCallCount);
  expect(service.disposedSecrets).toHaveLength(expectedCallCount);

  for (let index = 0; index < expectedCallCount; index += 1) {
    expect(service.disposedSecrets[index]).toBe(service.calls[index]?.secret);
  }
}

function expectSafeHeartbeatLogs(
  logger: RecordingLogger,
  expectedRecords: readonly HeartbeatLogRecord[],
): void {
  expect(logger.records).toEqual(expectedRecords);
  expectMarkersAbsent(logger.records, [
    authorizationMarker,
    malformedAuthorizationMarker,
    normalizedForgeryMarker,
    credentialId,
    queryMarker,
    bodyMarker,
    errorMarker,
    cookieMarker,
  ]);
}

const authenticationFailedRecord: HeartbeatLogRecord = [
  { event: "device-heartbeat-authentication-failed" },
  "device heartbeat authentication failed",
];
const acceptedRecord: HeartbeatLogRecord = [
  { event: "device-heartbeat-accepted" },
  "device heartbeat accepted",
];
const internalFailureRecord: HeartbeatLogRecord = [
  {
    error: { type: "Error" },
    event: "device-heartbeat-internal-failure",
    stack: expect.any(Array) as unknown,
  },
  "device heartbeat internal failure",
];

describe("device heartbeat HTTP boundary", () => {
  it("accepts raw authorization despite a normalized-header forgery", async () => {
    const service = new ConsumingHeartbeatService(true);
    const logger = new RecordingLogger();
    const app = createHeartbeatApp(service, logger);

    app.addHook("onRequest", (request: FastifyRequest, _reply, done) => {
      if (request.url === heartbeatPath) {
        (request.headers as Record<string, unknown>).authorization =
          `Bearer ${normalizedForgeryMarker}`;
      }
      done();
    });

    try {
      const response = await app.inject({
        headers: { authorization: validAuthorization },
        method: "POST",
        url: heartbeatPath,
      });

      expectAcceptedHeartbeat(response);
      expect(service.calls[0]?.credentialId).toBe(credentialId);
      expectServiceSecretsConsumed(service, 1);
      expectMarkersAbsent(
        { body: response.body, headers: response.headers, statusCode: response.statusCode },
        [authorizationMarker, normalizedForgeryMarker, credentialId],
      );
      expectSafeHeartbeatLogs(logger, [acceptedRecord]);
    } finally {
      await app.close();
    }
  });

  it("rejects invalid authorization and all query or body framing", async () => {
    const service = new ConsumingHeartbeatService(true);
    const logger = new RecordingLogger();
    const app = createHeartbeatApp(service, logger);
    const framedBody = JSON.stringify({
      assetId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      credentialId,
      deviceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      marker: bodyMarker,
      organizationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      timestamp: "2026-07-29T00:00:00.000Z",
    });
    const cases = [
      { headers: {}, name: "missing authorization", url: heartbeatPath },
      {
        headers: { authorization: `Bearer ${malformedAuthorizationMarker}` },
        name: "malformed authorization",
        url: heartbeatPath,
      },
      {
        headers: {
          cookie: `credential=${cookieMarker}`,
          "x-remoteops-device-credential": validAuthorization,
        },
        name: "cookie and alternate header authorization",
        url: heartbeatPath,
      },
      {
        headers: { authorization: validAuthorization },
        name: "arbitrary query framing",
        url: `${heartbeatPath}?x=${queryMarker}`,
      },
      {
        headers: { authorization: validAuthorization },
        name: "credential-looking query framing",
        url: `${heartbeatPath}?authorization=${encodeURIComponent(validAuthorization)}`,
      },
      {
        headers: { authorization: validAuthorization, "content-type": "application/json" },
        name: "valid JSON body framing",
        payload: framedBody,
        url: heartbeatPath,
      },
      {
        headers: { authorization: validAuthorization, "content-type": "application/json" },
        name: "malformed JSON body framing",
        payload: `{"marker":"${bodyMarker}",`,
        url: heartbeatPath,
      },
      {
        headers: { authorization: validAuthorization, "content-type": "text/plain" },
        name: "unsupported content type framing",
        payload: bodyMarker,
        url: heartbeatPath,
      },
    ] as const;

    try {
      for (const testCase of cases) {
        const response = await app.inject({ method: "POST", ...testCase });

        expectUnauthenticatedHeartbeat(response);
        expectMarkersAbsent(
          { body: response.body, headers: response.headers, statusCode: response.statusCode },
          [
            authorizationMarker,
            malformedAuthorizationMarker,
            credentialId,
            queryMarker,
            bodyMarker,
            cookieMarker,
          ],
        );
      }

      expectServiceSecretsConsumed(service, 0);
      expectSafeHeartbeatLogs(
        logger,
        cases.map(() => authenticationFailedRecord),
      );
    } finally {
      await app.close();
    }
  });

  it("returns generic failures and only allowlisted heartbeat logs", async () => {
    const deniedService = new ConsumingHeartbeatService(false);
    const failingService = new ConsumingHeartbeatService(new Error(errorMarker));
    const deniedLogger = new RecordingLogger();
    const failingLogger = new RecordingLogger();
    const deniedApp = createHeartbeatApp(deniedService, deniedLogger);
    const failingApp = createHeartbeatApp(failingService, failingLogger);

    try {
      const deniedResponse = await deniedApp.inject({
        headers: { authorization: validAuthorization },
        method: "POST",
        url: heartbeatPath,
      });
      const failingResponse = await failingApp.inject({
        headers: { authorization: validAuthorization },
        method: "POST",
        url: heartbeatPath,
      });

      expectUnauthenticatedHeartbeat(deniedResponse);
      expectInternalHeartbeatFailure(failingResponse);
      expectMarkersAbsent(
        {
          body: deniedResponse.body,
          headers: deniedResponse.headers,
          statusCode: deniedResponse.statusCode,
        },
        [authorizationMarker, credentialId, errorMarker],
      );
      expectMarkersAbsent(
        {
          body: failingResponse.body,
          headers: failingResponse.headers,
          statusCode: failingResponse.statusCode,
        },
        [authorizationMarker, credentialId, errorMarker],
      );
      expectServiceSecretsConsumed(deniedService, 1);
      expectServiceSecretsConsumed(failingService, 1);
      expectSafeHeartbeatLogs(deniedLogger, [authenticationFailedRecord]);
      expectSafeHeartbeatLogs(failingLogger, [internalFailureRecord]);
    } finally {
      await Promise.all([deniedApp.close(), failingApp.close()]);
    }
  });

  it("bypasses operator authorization for a valid device heartbeat", async () => {
    const service = new ConsumingHeartbeatService(true);
    const logger = new RecordingLogger();
    let trustedResolverCalls = 0;
    const app = createHeartbeatApp(service, logger, () => {
      trustedResolverCalls += 1;
      throw new Error("operator resolver must not run for a device heartbeat");
    });

    try {
      const response = await app.inject({
        headers: { authorization: validAuthorization },
        method: "POST",
        url: heartbeatPath,
      });

      expectAcceptedHeartbeat(response);
      expect(trustedResolverCalls).toBe(0);
      expectServiceSecretsConsumed(service, 1);
      expectSafeHeartbeatLogs(logger, [acceptedRecord]);
    } finally {
      await app.close();
    }
  });
});
