import Fastify from "fastify";
import { describe, expect, it } from "vitest";

import {
  DeviceIngressSummary,
  startDeviceIngressSummaries,
  UNMATCHED_DEVICE_ROUTE,
} from "../../src/device-ingress/summary.js";
import { formatServerSummaries, parseServerSummaries } from "../device-load/server-summaries.js";

// ADR-009: the device load harness reads the summaries the
// control plane logs, through Fastify's own logger.

const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";

async function loggedSummary(fill: (summary: DeviceIngressSummary) => void): Promise<string> {
  const lines: string[] = [];
  const app = Fastify({
    logger: {
      level: "info",
      stream: {
        write: (line: string) => {
          lines.push(line);
        },
      },
    },
  });
  try {
    const summary = new DeviceIngressSummary();
    app.log.info("Server listening");
    const summaries = startDeviceIngressSummaries({
      admission: { takeStatistics: () => ({ active: 8, peakWaiting: 20, waiting: 2 }) },
      logger: app.log,
      pool: { idleCount: 0, totalCount: 10, waitingCount: 1 },
      summary,
    });
    fill(summary);
    app.log.info("request completed");
    summaries.stop();
  } finally {
    await app.close();
  }
  return lines.join("");
}

describe("device load server summaries", () => {
  it("reads the summary events Fastify logs and prints their figures only", async () => {
    const logs = await loggedSummary((summary) => {
      for (let latency = 1; latency <= 100; latency += 1) {
        summary.record("/v1/device/heartbeat", 204, latency / 10);
      }
      summary.record("/v1/device/jobs/poll", 200, 2.25);
      summary.record("/v1/device/jobs/:id/start", 401, 1);
      summary.record(UNMATCHED_DEVICE_ROUTE, 404, 0.3);
      summary.record("/v1/device/heartbeat", 503, 2_000);
    });

    const events = parseServerSummaries(logs);
    expect(events).toHaveLength(1);
    expect(formatServerSummaries(events ?? [])).toEqual([
      expect.stringMatching(
        /^server window 1: seconds=[0-9]+\.[0-9] pool total=10 idle=0 waiting=1 admission active=8 waiting=2 peak-waiting=20$/u,
      ),
      "server window 1 /v1/device/heartbeat: requests=101 2xx=100 3xx=0 4xx=0 5xx=1 401=0 429=0 503=1 latency-ms p50=5.1 p95=9.6 p99=10.0 max=2000.0",
      "server window 1 /v1/device/jobs/:id/start: requests=1 2xx=0 3xx=0 4xx=1 5xx=0 401=1 429=0 503=0 latency-ms p50=1.0 p95=1.0 p99=1.0 max=1.0",
      "server window 1 /v1/device/jobs/poll: requests=1 2xx=1 3xx=0 4xx=0 5xx=0 401=0 429=0 503=0 latency-ms p50=2.3 p95=2.3 p99=2.3 max=2.3",
      "server window 1 unmatched: requests=1 2xx=0 3xx=0 4xx=1 5xx=0 401=0 429=0 503=0 latency-ms p50=0.3 p95=0.3 p99=0.3 max=0.3",
      "server totals: windows=1 heartbeat-2xx=100",
    ]);
  });

  it("numbers several windows and totals their accepted heartbeats", () => {
    const line = (heartbeats: number) =>
      `${JSON.stringify({
        level: 30,
        time: 1,
        pid: 7,
        hostname: "control-plane",
        event: "device-ingress-summary",
        windowSeconds: 60,
        routes: [
          {
            route: "/v1/device/heartbeat",
            requests: heartbeats,
            statusClasses: { "2xx": heartbeats, "3xx": 0, "4xx": 0, "5xx": 0 },
            authenticationFailures: 0,
            rateLimited: 0,
            unavailable: 0,
            latencyMilliseconds: { max: 9, p50: 1, p95: 2, p99: 3 },
          },
        ],
        pool: { total: 1, idle: 1, waiting: 0 },
        admission: { active: 0, waiting: 0, peakWaiting: 0 },
        msg: "device ingress summary",
      })}\n`;

    const events = parseServerSummaries(`${line(1_000)}${line(500)}${line(0)}`);
    const lines = formatServerSummaries(events ?? []);
    expect(lines.filter((printed) => /^server window [0-9]+:/u.test(printed))).toHaveLength(3);
    expect(lines.at(-1)).toBe("server totals: windows=3 heartbeat-2xx=1500");
  });

  it("rejects a marked line that is not exactly a summary event, and logs without one", () => {
    const valid = {
      level: 30,
      time: 1,
      pid: 7,
      hostname: "control-plane",
      event: "device-ingress-summary",
      windowSeconds: 60,
      routes: [],
      pool: { total: 1, idle: 1, waiting: 0 },
      admission: { active: 0, waiting: 0, peakWaiting: 0 },
      msg: "device ingress summary",
    };
    const encode = (value: unknown) => `${JSON.stringify(value)}\n`;
    const route = {
      route: "/v1/device/heartbeat",
      requests: 1,
      statusClasses: { "2xx": 1, "3xx": 0, "4xx": 0, "5xx": 0 },
      authenticationFailures: 0,
      rateLimited: 0,
      unavailable: 0,
      latencyMilliseconds: { max: 1, p50: 1, p95: 1, p99: 1 },
    };

    expect(parseServerSummaries(encode(valid))).toHaveLength(1);
    expect(parseServerSummaries(`{"msg":"Server listening"}\n${encode(valid)}`)).toHaveLength(1);
    // Compose log prefixes are tolerated; the harness asks for none.
    expect(parseServerSummaries(`control-plane-1  | ${encode(valid)}`)).toHaveLength(1);
    for (const logs of [
      "",
      '{"msg":"Server listening"}\n',
      encode({ ...valid, url: `/v1/device/jobs/${uuid}/start` }),
      encode({ ...valid, reqId: "req-1" }),
      encode({ ...valid, routes: [{ ...route, route: `/v1/device/jobs/${uuid}/start` }] }),
      encode({ ...valid, routes: [{ ...route, organizationId: uuid }] }),
      encode({ ...valid, routes: [{ ...route, requests: -1 }] }),
      encode({ ...valid, routes: [{ ...route, requests: 1.5 }] }),
      encode({ ...valid, pool: { ...valid.pool, address: "10.0.0.1" } }),
      encode({ ...valid, level: 40 }),
      encode(valid).replace(/\}\n$/u, "\n"),
      `"event":"device-ingress-summary"\n`,
      encode(valid).repeat(61),
    ]) {
      expect(parseServerSummaries(logs)).toBeUndefined();
    }
    expect(parseServerSummaries(encode(valid).repeat(60))).toHaveLength(60);
  });
});
