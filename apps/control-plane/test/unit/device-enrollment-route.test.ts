import { inspect } from "node:util";

import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import {
  InitialDeviceEnrollmentDeniedError,
  type DeviceEnrollmentCompletion,
  type InitialDeviceEnrollmentInput,
} from "../../src/device-registration/enroll-device.js";
import { disposeHighEntropySecret } from "../../src/device-registration/validation.js";

import { RecordingLogger } from "./support.js";

const enrollmentPath = "/v1/device/enrollment";
const materialSelector = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const assetId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const materialMarker = "syntheticEnrollmentMaterialMarker";
const deviceSecretMarker = "syntheticDeviceSecretMarker";
const validAuthorization = `Bearer ${materialSelector}.${materialMarker}${"A".repeat(
  43 - materialMarker.length,
)}`;
const validDeviceSecret = `${deviceSecretMarker}${"A".repeat(43 - deviceSecretMarker.length)}`;
const validAttemptId = "attemptAAAAAAAAAAAAAAA";
const validBody = {
  enrollmentAttemptId: validAttemptId,
  deviceCredentialSecret: validDeviceSecret,
};
const result = {
  credentialId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  deviceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
};

class RecordingEnrollmentService {
  readonly calls: InitialDeviceEnrollmentInput[] = [];

  constructor(private readonly outcome: DeviceEnrollmentCompletion["outcome"] | Error) {}

  completeWithOutcome(input: InitialDeviceEnrollmentInput): Promise<DeviceEnrollmentCompletion> {
    this.calls.push(input);
    try {
      return this.outcome instanceof Error
        ? Promise.reject(this.outcome)
        : Promise.resolve({ outcome: this.outcome, result });
    } finally {
      disposeHighEntropySecret(input.registrationSecret);
      disposeHighEntropySecret(input.deviceCredentialSecret);
    }
  }
}

function createEnrollmentApp(service: RecordingEnrollmentService): {
  readonly app: FastifyInstance;
  readonly logger: RecordingLogger;
} {
  const logger = new RecordingLogger();
  const dependencies = {
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: {} as ControlPlaneDependencies["authorizationPolicy"],
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    deviceEnrollmentService: service,
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => undefined,
  } as ControlPlaneDependencies;

  return { app: createApp(dependencies, { disableRequestLogging: true, logger }), logger };
}

async function enroll(
  service: RecordingEnrollmentService,
  options: {
    readonly headers?: Record<string, string | string[]>;
    readonly payload?: string;
    readonly url?: string;
  } = {},
) {
  const { app, logger } = createEnrollmentApp(service);
  try {
    const response = await app.inject({
      headers: {
        authorization: validAuthorization,
        "content-type": "application/json",
        ...options.headers,
      },
      method: "POST",
      payload: options.payload ?? JSON.stringify(validBody),
      url: options.url ?? enrollmentPath,
    });
    return { logger, response };
  } finally {
    await app.close();
  }
}

function expectNoSecretMarkers(value: unknown): void {
  const rendered = inspect(value, { depth: 10 });
  expect(rendered).not.toContain(materialMarker);
  expect(rendered).not.toContain(deviceSecretMarker);
}

describe("device enrollment route", () => {
  it("returns 201 with identifiers on a first enrollment and passes the parsed input", async () => {
    const service = new RecordingEnrollmentService("completed");
    const { logger, response } = await enroll(service, {
      payload: JSON.stringify({ ...validBody, assetId }),
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual(result);
    expect(service.calls).toHaveLength(1);
    expect(service.calls[0]?.materialSelector).toBe(materialSelector);
    expect(service.calls[0]?.enrollmentAttemptId).toBe(validAttemptId);
    expect(service.calls[0]?.assetIdHint).toBe(assetId);
    expectNoSecretMarkers([response.body, logger.records]);
  });

  it("returns 200 with the same identifiers when the attempt was already completed", async () => {
    const { response } = await enroll(new RecordingEnrollmentService("retrieved"));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(result);
  });

  it.each([
    ["a missing header", { authorization: "" }],
    ["a malformed header", { authorization: `Bearer ${materialSelector}` }],
    ["a non-bearer scheme", { authorization: validAuthorization.replace("Bearer", "Basic") }],
    ["duplicated headers", { authorization: [validAuthorization, validAuthorization] }],
  ])("returns the generic 401 for %s without calling the service", async (_name, headers) => {
    const service = new RecordingEnrollmentService("completed");
    const { logger, response } = await enroll(service, { headers });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "unauthenticated" });
    expect(response.headers["www-authenticate"]).toBe('Bearer realm="remoteops"');
    expect(service.calls).toHaveLength(0);
    expectNoSecretMarkers([response.body, logger.records]);
  });

  it("returns the same generic 401 when the service denies the material", async () => {
    const service = new RecordingEnrollmentService(new InitialDeviceEnrollmentDeniedError());
    const { logger, response } = await enroll(service);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "unauthenticated" });
    expect(service.calls).toHaveLength(1);
    expectNoSecretMarkers([response.body, logger.records]);
  });

  it.each([
    ["a wrong content type", { headers: { "content-type": "text/plain" } }],
    ["a query string", { url: `${enrollmentPath}?retry=1` }],
    ["invalid JSON", { payload: "{" }],
    ["a non-object body", { payload: "[]" }],
    ["an unknown field", { payload: JSON.stringify({ ...validBody, organizationId: assetId }) }],
    ["a missing secret", { payload: JSON.stringify({ enrollmentAttemptId: validAttemptId }) }],
    [
      "an attempt ID that is too short",
      { payload: JSON.stringify({ ...validBody, enrollmentAttemptId: "short" }) },
    ],
    [
      "a UUID attempt ID",
      { payload: JSON.stringify({ ...validBody, enrollmentAttemptId: materialSelector }) },
    ],
    [
      "a secret shorter than 32 bytes",
      { payload: JSON.stringify({ ...validBody, deviceCredentialSecret: "A".repeat(42) }) },
    ],
    [
      "a non-canonical base64url secret",
      { payload: JSON.stringify({ ...validBody, deviceCredentialSecret: `${"A".repeat(42)}B` }) },
    ],
    ["a malformed asset hint", { payload: JSON.stringify({ ...validBody, assetId: "asset" }) }],
  ])("returns 400 for %s without calling the service", async (_name, options) => {
    const service = new RecordingEnrollmentService("completed");
    const { logger, response } = await enroll(service, options);

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid request" });
    expect(service.calls).toHaveLength(0);
    expectNoSecretMarkers([response.body, logger.records]);
  });

  it("returns 413 for a body larger than the limit without calling the service", async () => {
    const service = new RecordingEnrollmentService("completed");
    const { response } = await enroll(service, {
      payload: JSON.stringify({ ...validBody, padding: "x".repeat(2048) }),
    });

    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: "payload too large" });
    expect(service.calls).toHaveLength(0);
  });

  it("returns a generic 500 for unexpected service failures", async () => {
    const service = new RecordingEnrollmentService(new Error(`database detail ${materialMarker}`));
    const { logger, response } = await enroll(service);

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "internal server error" });
    expectNoSecretMarkers([response.body, logger.records]);
  });

  it("is not registered when no enrollment service is provided", async () => {
    const app = createApp(
      {
        assetRepository: {} as ControlPlaneDependencies["assetRepository"],
        authorizationPolicy: {} as ControlPlaneDependencies["authorizationPolicy"],
        credentialRecoveryAuthorizationService:
          {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
        credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
        registrationMaterialIssuanceService:
          {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
        siteRepository: {} as ControlPlaneDependencies["siteRepository"],
        trustedPrincipalResolver: () => undefined,
      },
      { disableRequestLogging: true, logger: new RecordingLogger() },
    );
    try {
      const response = await app.inject({ method: "POST", url: enrollmentPath });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
