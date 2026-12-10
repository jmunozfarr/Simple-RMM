import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import {
  DEVICE_INGRESS_SUMMARY_INTERVAL_MILLISECONDS,
  DeviceIngressSummary,
  startDeviceIngressSummaries,
  UNMATCHED_DEVICE_ROUTE,
} from "../../src/device-ingress/summary.js";

import { clock } from "./support.js";

// ADR-009: the periodic device ingress summary.

describe("device ingress summary window", () => {
  it("counts requests by route, status class, 401, 429 and 503, with nearest-rank latency", () => {
    const time = clock();
    const summary = new DeviceIngressSummary(time.now);
    for (let index = 1; index <= 100; index += 1) {
      summary.record("/v1/device/heartbeat", 204, index);
    }
    summary.record("/v1/device/jobs/poll", 200, 3.14);
    summary.record("/v1/device/jobs/poll", 401, 1);
    summary.record("/v1/device/jobs/poll", 429, 1);
    summary.record("/v1/device/jobs/poll", 503, 2_000.06);
    summary.record(UNMATCHED_DEVICE_ROUTE, 404, 0.5);
    time.advance(60_049);

    expect(summary.take()).toEqual({
      routes: [
        {
          authenticationFailures: 0,
          latencyMilliseconds: { max: 100, p50: 50, p95: 95, p99: 99 },
          rateLimited: 0,
          requests: 100,
          route: "/v1/device/heartbeat",
          statusClasses: { "2xx": 100, "3xx": 0, "4xx": 0, "5xx": 0 },
          unavailable: 0,
        },
        {
          authenticationFailures: 1,
          latencyMilliseconds: { max: 2_000.1, p50: 1, p95: 2_000.1, p99: 2_000.1 },
          rateLimited: 1,
          requests: 4,
          route: "/v1/device/jobs/poll",
          statusClasses: { "2xx": 1, "3xx": 0, "4xx": 2, "5xx": 1 },
          unavailable: 1,
        },
        {
          authenticationFailures: 0,
          latencyMilliseconds: { max: 0.5, p50: 0.5, p95: 0.5, p99: 0.5 },
          rateLimited: 0,
          requests: 1,
          route: UNMATCHED_DEVICE_ROUTE,
          statusClasses: { "2xx": 0, "3xx": 0, "4xx": 1, "5xx": 0 },
          unavailable: 0,
        },
      ],
      windowSeconds: 60,
    });
  });

  it("starts a new, empty window after each take", () => {
    const time = clock();
    const summary = new DeviceIngressSummary(time.now);
    summary.record("/v1/device/heartbeat", 204, 4);
    time.advance(1_000);
    summary.take();
    time.advance(2_500);
    expect(summary.take()).toEqual({ routes: [], windowSeconds: 2.5 });
  });

  it("keeps at most 1,000 latency samples per route, but counts every request and the true max", () => {
    // A random source that never replaces a kept sample.
    const summary = new DeviceIngressSummary(clock().now, () => 0.999_999);
    for (let index = 1; index <= 5_000; index += 1) {
      summary.record("/v1/device/heartbeat", 204, index);
    }
    const [route] = summary.take().routes;
    expect(route?.requests).toBe(5_000);
    expect(route?.latencyMilliseconds).toEqual({ max: 5_000, p50: 500, p95: 950, p99: 990 });
  });

  it("replaces kept samples at random once the reservoir is full", () => {
    // With 0.5, request n replaces slot floor(n / 2) while that is below 1,000.
    const summary = new DeviceIngressSummary(clock().now, () => 0.5);
    for (let index = 1; index <= 1_000; index += 1) {
      summary.record("/v1/device/heartbeat", 204, 1);
    }
    for (let index = 1; index <= 999; index += 1) {
      summary.record("/v1/device/heartbeat", 204, 9);
    }
    const [route] = summary.take().routes;
    expect(route?.requests).toBe(1_999);
    expect(route?.latencyMilliseconds).toEqual({ max: 9, p50: 1, p95: 9, p99: 9 });
  });
});

describe("device ingress summary events", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function sources() {
    const logged: { readonly message: string; readonly object: Record<string, unknown> }[] = [];
    let peakWaiting = 7;
    return {
      admission: {
        takeStatistics: () => {
          const statistics = { active: 8, peakWaiting, waiting: 3 };
          peakWaiting = 3;
          return statistics;
        },
      },
      logged,
      logger: {
        info: (object: object, message: string) => {
          logged.push({ message, object: object as Record<string, unknown> });
        },
      },
      pool: { idleCount: 1, totalCount: 10, waitingCount: 2 },
    };
  }

  it("logs one summary per minute, and a last one when stopped", () => {
    const { admission, logged, logger, pool } = sources();
    const summary = new DeviceIngressSummary();
    summary.record("/v1/device/heartbeat", 204, 1);
    const summaries = startDeviceIngressSummaries({ admission, logger, pool, summary });

    summary.record("/v1/device/jobs/poll", 200, 2);
    vi.advanceTimersByTime(DEVICE_INGRESS_SUMMARY_INTERVAL_MILLISECONDS - 1);
    expect(logged).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.message).toBe("device ingress summary");
    expect(logged[0]?.object).toMatchObject({
      admission: { active: 8, peakWaiting: 3, waiting: 3 },
      event: "device-ingress-summary",
      pool: { idle: 1, total: 10, waiting: 2 },
      // The request recorded before the start belongs to no window.
      routes: [expect.objectContaining({ requests: 1, route: "/v1/device/jobs/poll" })],
    });
    expect(Object.keys(logged[0]?.object ?? {})).toEqual([
      "event",
      "windowSeconds",
      "routes",
      "pool",
      "admission",
    ]);

    summary.record("/v1/device/heartbeat", 503, 2_000);
    summaries.stop();
    summaries.stop();
    expect(logged).toHaveLength(2);
    expect(logged[1]?.object).toMatchObject({
      routes: [expect.objectContaining({ route: "/v1/device/heartbeat", unavailable: 1 })],
    });

    vi.advanceTimersByTime(10 * DEVICE_INGRESS_SUMMARY_INTERVAL_MILLISECONDS);
    expect(logged).toHaveLength(2);
  });
});

describe("device ingress request recording", () => {
  const jobId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const credentialId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const authorization = `Bearer ${credentialId}.${"A".repeat(43)}`;

  it("records device routes by pattern only, never the URL's identifiers or operator routes", async () => {
    const summary = new DeviceIngressSummary();
    const dependencies: ControlPlaneDependencies = {
      assetRepository: {} as ControlPlaneDependencies["assetRepository"],
      authorizationPolicy: { authorize: () => Promise.resolve(undefined) },
      credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
      credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
      deviceIngressRecorder: summary,
      deviceJobService: {
        poll: () => Promise.resolve(undefined),
        reportOutcome: () => Promise.resolve(undefined),
        start: () => Promise.resolve(undefined),
      },
      registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
      siteRepository: {} as ControlPlaneDependencies["siteRepository"],
      trustedPrincipalResolver: () => undefined,
    };
    const app = createApp(dependencies);
    try {
      const started = await app.inject({
        headers: { authorization, "content-type": "application/json" },
        method: "POST",
        payload: { executionAttemptId: "C".repeat(22) },
        url: `/v1/device/jobs/${jobId}/start`,
      });
      expect(started.statusCode).toBe(401);
      const unknown = await app.inject({ method: "POST", url: `/v1/device/${jobId}` });
      expect(unknown.statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    } finally {
      await app.close();
    }

    const window = summary.take();
    expect(window.routes.map((route) => [route.route, route.requests])).toEqual([
      ["/v1/device/jobs/:id/start", 1],
      [UNMATCHED_DEVICE_ROUTE, 1],
    ]);
    const encoded = JSON.stringify(window);
    expect(encoded).not.toContain(jobId);
    expect(encoded).not.toContain(credentialId);
  });
});
