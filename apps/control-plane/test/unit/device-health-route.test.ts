import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import {
  disposeHighEntropySecret,
  type CanonicalUuid,
  type HighEntropySecret,
} from "../../src/device-registration/validation.js";

import { expectMarkersAbsent, RecordingLogger, sendRawRequest } from "./support.js";

const healthPath = "/v1/device/health";
const credentialId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const authorizationMarker = "synthetic-health-authorization-marker";
const bodyMarker = "synthetic-health-body-marker";
const validAuthorization = `Bearer ${credentialId}.${authorizationMarker}${"A".repeat(
  43 - authorizationMarker.length,
)}`;
const validHealthPayload = { version: 1, service: { state: "healthy" } } as const;

type DeviceHealthInput = Readonly<{
  readonly credentialId: CanonicalUuid;
  readonly secret: HighEntropySecret;
}>;

type DeviceHealthService = Readonly<{
  record(
    credential: DeviceHealthInput,
    snapshot: {
      readonly schemaVersion: 1;
      readonly serviceState: "healthy" | "degraded" | "unhealthy";
    },
  ): Promise<boolean>;
}>;

class RecordingHealthService implements DeviceHealthService {
  readonly calls: Array<{
    readonly credential: DeviceHealthInput;
    readonly snapshot: { readonly schemaVersion: 1; readonly serviceState: string };
  }> = [];

  constructor(private readonly outcome: boolean | Error) {}

  record(
    credential: DeviceHealthInput,
    snapshot: {
      readonly schemaVersion: 1;
      readonly serviceState: "healthy" | "degraded" | "unhealthy";
    },
  ): Promise<boolean> {
    this.calls.push({ credential, snapshot });

    try {
      return this.outcome instanceof Error
        ? Promise.reject(this.outcome)
        : Promise.resolve(this.outcome);
    } finally {
      disposeHighEntropySecret(credential.secret);
    }
  }
}

function createHealthApp(
  service: DeviceHealthService,
  logger = new RecordingLogger(),
): { readonly app: FastifyInstance; readonly logger: RecordingLogger } {
  const dependencies = {
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: {} as ControlPlaneDependencies["authorizationPolicy"],
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    deviceHealthService: service,
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => undefined,
  } as ControlPlaneDependencies & { readonly deviceHealthService: DeviceHealthService };

  return {
    app: createApp(dependencies, { disableRequestLogging: true, logger }),
    logger,
  };
}

function expectMarkerAbsent(value: unknown): void {
  expectMarkersAbsent(value, [authorizationMarker, bodyMarker, credentialId]);
}

describe("device health HTTP boundary", () => {
  it("maps only an authenticated nested version-1 health payload without invoking operator authorization", async () => {
    const service = new RecordingHealthService(true);
    const { app, logger } = createHealthApp(service);

    try {
      const response = await app.inject({
        headers: { authorization: validAuthorization, "content-type": "application/json" },
        method: "POST",
        payload: validHealthPayload,
        url: healthPath,
      });

      expect(response.statusCode).toBe(204);
      expect(response.body).toBe("");
      expect(service.calls).toHaveLength(1);
      expect(service.calls[0]?.credential.credentialId).toBe(credentialId);
      expect(service.calls[0]?.snapshot).toEqual({ schemaVersion: 1, serviceState: "healthy" });
      expectMarkerAbsent({ body: response.body, headers: response.headers, logs: logger.records });
    } finally {
      await app.close();
    }
  });

  it("accepts a valid nested health envelope at the exact 512 raw-octet boundary", async () => {
    const service = new RecordingHealthService(true);
    const { app } = createHealthApp(service);
    const payload = JSON.stringify(validHealthPayload).padEnd(512, " ");

    try {
      expect(Buffer.byteLength(payload, "utf8")).toBe(512);
      const response = await app.inject({
        headers: { authorization: validAuthorization, "content-type": "application/json" },
        method: "POST",
        payload,
        url: healthPath,
      });

      expect(response.statusCode).toBe(204);
      expect(service.calls).toHaveLength(1);
      expect(service.calls[0]?.snapshot).toEqual({ schemaVersion: 1, serviceState: "healthy" });
    } finally {
      await app.close();
    }
  });

  it("returns a generic invalid-request response for ambiguous oversized content lengths", async () => {
    const service = new RecordingHealthService(true);
    const { app } = createHealthApp(service);

    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (address === null || typeof address === "string") {
        throw new Error("device health test listener address is invalid");
      }

      const response = await sendRawRequest(
        address.port,
        "POST /v1/device/health HTTP/1.1\r\n" +
          "Host: device.example.test\r\n" +
          `Authorization: ${validAuthorization}\r\n` +
          "Content-Type: application/json\r\n" +
          "Content-Length: 0\r\n" +
          "Content-Length: 513\r\n" +
          "Connection: close\r\n" +
          "\r\n",
      );

      expect(response).toMatch(/^HTTP\/1\.1 400 /);
      expect(response.toLowerCase()).toContain("content-type: application/json");
      expect(response).toContain('{"error":"invalid request"}');
      expect(service.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("returns a generic invalid-request response when malformed framing targets a queried health URI", async () => {
    const service = new RecordingHealthService(true);
    const { app } = createHealthApp(service);

    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (address === null || typeof address === "string") {
        throw new Error("device health test listener address is invalid");
      }

      const response = await sendRawRequest(
        address.port,
        "POST /v1/device/health?unexpected=1 HTTP/1.1\r\n" +
          "Host: device.example.test\r\n" +
          "Content-Type: application/json\r\n" +
          "Content-Length: 0\r\n" +
          "Content-Length: 513\r\n" +
          "Connection: close\r\n" +
          "\r\n",
      );

      expect(response).toMatch(/^HTTP\/1\.1 400 /);
      expect(response.toLowerCase()).toContain("content-type: application/json");
      expect(response).toContain('{"error":"invalid request"}');
      expect(service.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("rejects a streamed health body above the raw-octet limit", async () => {
    const service = new RecordingHealthService(true);
    const { app } = createHealthApp(service);
    const payload = JSON.stringify(validHealthPayload).padEnd(513, " ");

    try {
      expect(Buffer.byteLength(payload, "utf8")).toBe(513);
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (address === null || typeof address === "string") {
        throw new Error("device health test listener address is invalid");
      }

      const response = await sendRawRequest(
        address.port,
        "POST /v1/device/health HTTP/1.1\r\n" +
          "Host: device.example.test\r\n" +
          `Authorization: ${validAuthorization}\r\n` +
          "Content-Type: application/json\r\n" +
          "Transfer-Encoding: chunked\r\n" +
          "Connection: close\r\n" +
          "\r\n" +
          `${payload.length.toString(16)}\r\n` +
          `${payload}\r\n` +
          "0\r\n\r\n",
      );

      expect(response).toMatch(/^HTTP\/1\.1 413 /);
      expect(response).toContain('{"error":"payload too large"}');
      expect(service.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("rejects malformed authentication before parsing and rejects invalid framed or unknown health input", async () => {
    const service = new RecordingHealthService(true);
    const { app, logger } = createHealthApp(service);
    const oversizedPayload = JSON.stringify({
      version: 1,
      service: { state: "healthy" },
      value: "x".repeat(512),
    });

    try {
      const responses = await Promise.all([
        app.inject({
          headers: { "content-type": "application/json" },
          method: "POST",
          payload: `{"${bodyMarker}":`,
          url: healthPath,
        }),
        app.inject({
          headers: { authorization: validAuthorization },
          method: "POST",
          url: `${healthPath}?scope=forbidden`,
        }),
        app.inject({
          headers: {
            authorization: validAuthorization,
            "content-encoding": "gzip",
            "content-type": "application/json",
          },
          method: "POST",
          payload: JSON.stringify(validHealthPayload),
          url: healthPath,
        }),
        app.inject({
          headers: {
            authorization: validAuthorization,
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
          payload: JSON.stringify(validHealthPayload),
          url: healthPath,
        }),
        app.inject({
          headers: { authorization: validAuthorization, "content-type": "application/json" },
          method: "POST",
          payload: { ...validHealthPayload, unexpected: bodyMarker },
          url: healthPath,
        }),
        app.inject({
          headers: { authorization: validAuthorization, "content-type": "application/json" },
          method: "POST",
          payload: { version: 1, service: { state: "healthy", unexpected: bodyMarker } },
          url: healthPath,
        }),
        app.inject({
          headers: { authorization: validAuthorization, "content-type": "application/json" },
          method: "POST",
          payload: { ...validHealthPayload, receivedAt: "2026-08-23T00:00:00.000Z" },
          url: healthPath,
        }),
        app.inject({
          headers: { authorization: validAuthorization, "content-type": "application/json" },
          method: "POST",
          payload: oversizedPayload,
          url: healthPath,
        }),
      ]);

      expect(responses[0]?.statusCode).toBe(401);
      for (const response of responses.slice(1, 7)) {
        expect(response?.statusCode).toBe(400);
        expect(response?.json()).toEqual({ error: "invalid request" });
      }
      expect(responses[7]?.statusCode).toBe(413);
      expect(responses[7]?.json()).toEqual({ error: "payload too large" });
      expect(service.calls).toEqual([]);
      expectMarkerAbsent({
        responses: responses.map((response) => response?.body),
        logs: logger.records,
      });
    } finally {
      await app.close();
    }
  });

  it("keeps device-authentication and internal failures generic", async () => {
    const denied = createHealthApp(new RecordingHealthService(false));
    const failing = createHealthApp(new RecordingHealthService(new Error(bodyMarker)));

    try {
      const [deniedResponse, failingResponse] = await Promise.all([
        denied.app.inject({
          headers: { authorization: validAuthorization, "content-type": "application/json" },
          method: "POST",
          payload: { version: 1, service: { state: "unhealthy" } },
          url: healthPath,
        }),
        failing.app.inject({
          headers: { authorization: validAuthorization, "content-type": "application/json" },
          method: "POST",
          payload: { version: 1, service: { state: "unhealthy" } },
          url: healthPath,
        }),
      ]);

      expect(deniedResponse.statusCode).toBe(401);
      expect(deniedResponse.json()).toEqual({ error: "unauthenticated" });
      expect(failingResponse.statusCode).toBe(500);
      expect(failingResponse.json()).toEqual({ error: "internal server error" });
      expectMarkerAbsent({
        deniedResponse: {
          body: deniedResponse.body,
          headers: deniedResponse.headers,
          statusCode: deniedResponse.statusCode,
        },
        deniedLogs: denied.logger.records,
        failingResponse: {
          body: failingResponse.body,
          headers: failingResponse.headers,
          statusCode: failingResponse.statusCode,
        },
        failingLogs: failing.logger.records,
      });
    } finally {
      await Promise.all([denied.app.close(), failing.app.close()]);
    }
  });
});
