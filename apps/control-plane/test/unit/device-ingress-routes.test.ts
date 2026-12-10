import type { InjectOptions } from "fastify";
import { describe, expect, it } from "vitest";

import {
  createApp,
  type ControlPlaneAppOptions,
  type ControlPlaneDependencies,
} from "../../src/app.js";
import { DeviceIngressUnavailableError } from "../../src/device-ingress/admission.js";
import { DeviceRateLimitedError } from "../../src/device-ingress/rate-limit.js";

// ADR-009: device refusals answer 503 or 429, and only a 503 on a device
// route is recorded for degraded presence.

const authorization = `Bearer aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.${"A".repeat(43)}`;

type Logger = NonNullable<ControlPlaneAppOptions["logger"]>;

function createDeviceApp(
  failure: Error,
  refusals: number[],
  warnings: unknown[] = [],
  errors: unknown[] = [],
) {
  const ignore = (): void => undefined;
  const fail = () => Promise.reject(failure);
  const logger: Logger = {
    child: () => logger,
    debug: ignore,
    error: (entry: unknown) => {
      errors.push(entry);
    },
    fatal: ignore,
    info: ignore,
    level: "info",
    trace: ignore,
    warn: (entry: unknown) => {
      warnings.push(entry);
    },
  };
  const dependencies: ControlPlaneDependencies = {
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: { authorize: () => Promise.resolve(undefined) },
    controlPlaneCondition: { recordRefusedTraffic: () => refusals.push(Date.now()) },
    credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
    credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
    deviceEnrollmentService: { completeWithOutcome: fail },
    deviceHealthService: { record: fail },
    deviceHeartbeatService: { record: fail },
    deviceJobService: { poll: fail, reportOutcome: fail, start: fail },
    registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => undefined,
  };
  return createApp(dependencies, { logger });
}

describe("device ingress refusals", () => {
  it("answers 503 with Retry-After and records the refusal", async () => {
    const refusals: number[] = [];
    const app = createDeviceApp(new DeviceIngressUnavailableError(), refusals);
    try {
      const response = await app.inject({
        headers: { authorization },
        method: "POST",
        url: "/v1/device/heartbeat",
      });
      expect(response.statusCode).toBe(503);
      expect(response.headers["retry-after"]).toBe("5");
      expect(response.json()).toEqual({ error: "service unavailable" });
      expect(refusals).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("logs what failed in the database, if anything did, and none of its texts", async () => {
    const stack = expect.any(Array) as unknown;
    const refusedConnection = Object.assign(new Error("connect ECONNREFUSED 192.0.2.5:5432"), {
      code: "ECONNREFUSED",
    });
    const cancelledStatement = Object.assign(new Error("canceling statement of 192.0.2.5"), {
      code: "57014",
    });
    for (const { failure, logged } of [
      { failure: new DeviceIngressUnavailableError(), logged: {} },
      {
        failure: new DeviceIngressUnavailableError({ cause: refusedConnection }),
        logged: { error: { code: "ECONNREFUSED", type: "Error" }, stack },
      },
      { failure: cancelledStatement, logged: { error: { code: "57014", type: "Error" }, stack } },
    ]) {
      const warnings: unknown[] = [];
      const app = createDeviceApp(failure, [], warnings);
      try {
        const response = await app.inject({
          headers: { authorization },
          method: "POST",
          url: "/v1/device/heartbeat",
        });
        expect(response.statusCode).toBe(503);
        expect(response.json()).toEqual({ error: "service unavailable" });
        expect(warnings).toEqual([{ event: "device-ingress-unavailable", ...logged }]);
        expect(JSON.stringify(warnings)).not.toContain("192.0.2.5");
      } finally {
        await app.close();
      }
    }
  });

  it("answers 429 with the limiter's Retry-After without recording a refusal", async () => {
    const refusals: number[] = [];
    const app = createDeviceApp(new DeviceRateLimitedError(7), refusals);
    try {
      const response = await app.inject({
        headers: { authorization },
        method: "POST",
        url: "/v1/device/heartbeat",
      });
      expect(response.statusCode).toBe(429);
      expect(response.headers["retry-after"]).toBe("7");
      expect(response.json()).toEqual({ error: "too many requests" });

      const unauthenticated = await app.inject({ method: "POST", url: "/v1/device/heartbeat" });
      expect(unauthenticated.statusCode).toBe(401);
      expect(refusals).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});

describe("device failures", () => {
  it("logs what failed behind each 500, and none of its texts", async () => {
    const failure = Object.assign(new Error("duplicate key of 192.0.2.5"), {
      code: "23505",
      constraint: "devices_pkey",
      detail: "Key (address)=(192.0.2.5) already exists.",
      table: "devices",
    });
    const refusals: number[] = [];
    const errors: unknown[] = [];
    const app = createDeviceApp(failure, refusals, [], errors);
    const job = "/v1/device/jobs/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const secret = `${"B".repeat(42)}A`;
    const requests: readonly (readonly [string, string, InjectOptions["payload"]?])[] = [
      [
        "device-enrollment-internal-failure",
        "/v1/device/enrollment",
        { deviceCredentialSecret: secret, enrollmentAttemptId: secret },
      ],
      [
        "device-health-internal-failure",
        "/v1/device/health",
        { service: { state: "healthy" }, version: 1 },
      ],
      ["device-heartbeat-internal-failure", "/v1/device/heartbeat"],
      ["device-job-internal-failure", "/v1/device/jobs/poll"],
      ["device-job-internal-failure", `${job}/start`, { executionAttemptId: secret }],
      [
        "device-job-internal-failure",
        `${job}/outcome`,
        { executionAttemptId: secret, outcome: "ambiguous" },
      ],
    ];
    try {
      for (const [event, url, payload] of requests) {
        const response = await app.inject({
          headers: { authorization },
          method: "POST",
          url,
          ...(payload === undefined ? {} : { payload }),
        });
        expect(response.statusCode, url).toBe(500);
        expect(response.json()).toEqual({ error: "internal server error" });
        const logged = errors.splice(0);
        expect(logged, url).toEqual([
          {
            error: { code: "23505", constraint: "devices_pkey", table: "devices", type: "Error" },
            event,
            stack: expect.arrayContaining([expect.stringMatching(/^at /)]) as unknown,
          },
        ]);
        expect(JSON.stringify(logged)).not.toContain("192.0.2.5");
      }
      expect(refusals).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});
