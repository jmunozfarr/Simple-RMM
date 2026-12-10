import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import type { DeviceCredentialInput } from "../../src/device-authentication/credential-context.js";
import type {
  DeliveredRemoteJob,
  DeviceJobService,
  ExecutionStartDecision,
  OutcomeReport,
  OutcomeReportResult,
} from "../../src/remote-jobs/device-service.js";

const credentialId = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
const authorization = `Bearer ${credentialId}.${"A".repeat(43)}`;
const jobId = "6fa459ea-ee8a-4ca4-894e-db77e160355e";
const attempt = "B".repeat(22);
const delivered: DeliveredRemoteJob = {
  expiresAt: new Date("2026-11-29T13:00:00.000Z"),
  jobId,
  operationKey: "development-simulated-operation",
  operationRevision: 1,
  resultContract: { key: "development-simulated-result", revision: 1 },
  runbookId: "5eed0000-0000-4000-8000-00000000c001",
  runbookVersion: 1,
};
const result = {
  contract: { key: "development-simulated-result", revision: 1 },
  data: { durationMilliseconds: 4, simulatedEffect: "recorded" },
};

interface Call {
  readonly arguments_: readonly unknown[];
  readonly credentialId: string;
  readonly method: string;
}

function createService(
  answers: Partial<{
    outcome: OutcomeReportResult | undefined;
    poll: readonly DeliveredRemoteJob[] | undefined;
    start: ExecutionStartDecision | undefined;
  }> = {},
) {
  const calls: Call[] = [];
  const record = (method: string, credential: DeviceCredentialInput, ...arguments_: unknown[]) => {
    calls.push({ arguments_, credentialId: credential.credentialId, method });
  };
  const service: DeviceJobService = {
    poll: (credential) => {
      record("poll", credential);
      return Promise.resolve("poll" in answers ? answers.poll : [delivered]);
    },
    reportOutcome: (credential, id: string, report: OutcomeReport) => {
      record("reportOutcome", credential, id, report);
      return Promise.resolve("outcome" in answers ? answers.outcome : "recorded");
    },
    start: (credential, id: string, executionAttemptId: string) => {
      record("start", credential, id, executionAttemptId);
      return Promise.resolve("start" in answers ? answers.start : { decision: "start" });
    },
  };
  return { calls, service };
}

function createTestApp(service: DeviceJobService) {
  return createApp({
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: {} as ControlPlaneDependencies["authorizationPolicy"],
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    deviceJobService: service,
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => undefined,
  });
}

function postJson(url: string, payload: unknown, headers: Record<string, string> = {}) {
  const body = JSON.stringify(payload);
  return {
    headers: {
      authorization,
      "content-length": String(Buffer.byteLength(body)),
      "content-type": "application/json",
      ...headers,
    },
    method: "POST" as const,
    payload: body,
    url,
  };
}

describe("device job routes", () => {
  it("polls with the device credential and an empty body", async () => {
    const { calls, service } = createService();
    const app = createTestApp(service);
    try {
      const response = await app.inject({
        headers: { authorization, "content-length": "0" },
        method: "POST",
        url: "/v1/device/jobs/poll",
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ jobs: [JSON.parse(JSON.stringify(delivered))] });
      expect(calls).toEqual([{ arguments_: [], credentialId, method: "poll" }]);
    } finally {
      await app.close();
    }
  });

  it("answers 401 without calling the service for a missing or malformed credential", async () => {
    const { calls, service } = createService();
    const app = createTestApp(service);
    try {
      for (const headers of [
        {},
        { authorization: "Bearer not-a-credential" },
        { authorization: `Basic ${"A".repeat(43)}` },
      ]) {
        const response = await app.inject({ headers, method: "POST", url: "/v1/device/jobs/poll" });
        expect(response.statusCode).toBe(401);
        expect(response.headers["www-authenticate"]).toBe('Bearer realm="remoteops"');
      }
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("answers 401 when the service does not authenticate the credential", async () => {
    const { service } = createService({ outcome: undefined, poll: undefined, start: undefined });
    const app = createTestApp(service);
    try {
      expect(
        (
          await app.inject({
            headers: { authorization },
            method: "POST",
            url: "/v1/device/jobs/poll",
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject(
            postJson(`/v1/device/jobs/${jobId}/start`, { executionAttemptId: attempt }),
          )
        ).statusCode,
      ).toBe(401);
      expect(
        (await app.inject(postJson(`/v1/device/jobs/${jobId}/outcome`, { outcome: "declined" })))
          .statusCode,
      ).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("rejects unexpected framing before reading the credential", async () => {
    const { calls, service } = createService();
    const app = createTestApp(service);
    try {
      for (const request of [
        { headers: { authorization }, method: "POST" as const, url: "/v1/device/jobs/poll?all=1" },
        {
          headers: { authorization, "content-type": "application/json" },
          method: "POST" as const,
          payload: "{}",
          url: "/v1/device/jobs/poll",
        },
        postJson(
          `/v1/device/jobs/${jobId}/start`,
          { executionAttemptId: attempt },
          { "content-type": "application/json; charset=utf-8" },
        ),
        postJson(`/v1/device/jobs/${jobId}/start?x=1`, { executionAttemptId: attempt }),
      ]) {
        const response = await app.inject(request);
        expect(response.statusCode, request.url).toBe(400);
      }
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("passes the start decision through and validates the attempt identifier", async () => {
    for (const decision of [
      { decision: "start" },
      { decision: "reject", reason: "revoked" },
    ] as const) {
      const { calls, service } = createService({ start: decision });
      const app = createTestApp(service);
      try {
        const response = await app.inject(
          postJson(`/v1/device/jobs/${jobId}/start`, { executionAttemptId: attempt }),
        );
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(decision);
        expect(calls[0]?.arguments_).toEqual([jobId, attempt]);
      } finally {
        await app.close();
      }
    }

    const { calls, service } = createService();
    const app = createTestApp(service);
    try {
      for (const payload of [
        {},
        { executionAttemptId: "short" },
        { executionAttemptId: attempt, extra: 1 },
      ]) {
        expect(
          (await app.inject(postJson(`/v1/device/jobs/${jobId}/start`, payload))).statusCode,
        ).toBe(400);
      }
      expect(
        (
          await app.inject(
            postJson("/v1/device/jobs/not-a-uuid/start", { executionAttemptId: attempt }),
          )
        ).statusCode,
      ).toBe(400);
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("accepts only closed outcomes, with a result exactly when the job completed", async () => {
    const { calls, service } = createService();
    const app = createTestApp(service);
    try {
      for (const payload of [
        { executionAttemptId: attempt, outcome: "succeeded", result },
        { executionAttemptId: attempt, outcome: "failed", result },
        { executionAttemptId: attempt, outcome: "ambiguous" },
        { outcome: "declined" },
      ]) {
        const response = await app.inject(postJson(`/v1/device/jobs/${jobId}/outcome`, payload));
        expect(response.statusCode, JSON.stringify(payload)).toBe(200);
        expect(response.json()).toEqual({ outcome: payload.outcome });
      }
      // The route passes the result through; the service validates its data.
      expect(calls[0]?.arguments_).toEqual([
        jobId,
        { executionAttemptId: attempt, outcome: "succeeded", result },
      ]);
      for (const payload of [
        { outcome: "succeeded", result },
        { executionAttemptId: attempt, outcome: "succeeded" },
        { executionAttemptId: attempt, outcome: "ambiguous", result },
        { outcome: "declined", result },
        { executionAttemptId: attempt, outcome: "declined" },
        { executionAttemptId: attempt, outcome: "rebooted", result },
        { executionAttemptId: attempt, outcome: "succeeded", result: { ...result, logs: "x" } },
        { executionAttemptId: attempt, outcome: "succeeded", result: { data: result.data } },
        {
          executionAttemptId: attempt,
          outcome: "succeeded",
          result: { ...result, contract: { key: "development-simulated-result", revision: 0 } },
        },
        {
          executionAttemptId: attempt,
          outcome: "succeeded",
          result: { ...result, contract: { ...result.contract, schema: "x" } },
        },
      ]) {
        expect(
          (await app.inject(postJson(`/v1/device/jobs/${jobId}/outcome`, payload))).statusCode,
          JSON.stringify(payload),
        ).toBe(400);
      }
      expect(calls).toHaveLength(4);
    } finally {
      await app.close();
    }

    for (const [answer, status] of [
      ["conflict", 409],
      ["invalid-result", 400],
      ["not-found", 404],
      ["unchanged", 200],
    ] as const) {
      const { service: answering } = createService({ outcome: answer });
      const answeringApp = createTestApp(answering);
      try {
        const response = await answeringApp.inject(
          postJson(`/v1/device/jobs/${jobId}/outcome`, {
            executionAttemptId: attempt,
            outcome: "failed",
            result,
          }),
        );
        expect(response.statusCode).toBe(status);
      } finally {
        await answeringApp.close();
      }
    }
  });
});
