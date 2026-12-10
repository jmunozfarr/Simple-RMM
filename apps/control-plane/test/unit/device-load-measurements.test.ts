import { describe, expect, it } from "vitest";

import {
  DEVICE_LOAD_CYCLE_JITTER_MILLISECONDS,
  DEVICE_LOAD_CYCLE_MILLISECONDS,
  failedExchangeResult,
  firstCycleDelay,
  formatDeviceLoadHeader,
  formatDeviceLoadSummary,
  DEVICE_LOAD_STEADY_P95_LIMIT_MILLISECONDS,
  evaluateDeviceLoadAcceptance,
  formatDeviceLoadAcceptance,
  formatHeartbeatTotals,
  nearestRankPercentile,
  nextCycleInterval,
  openFileLimits,
  parseDeviceLoadCount,
  parseDeviceLoadCredentials,
  summarizeDeviceLoad,
  type DeviceLoadOutcome,
} from "../device-load/measurements.js";

const record = (index: number) =>
  `${index.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000.${"A".repeat(43)}`;

const outcome = (
  route: DeviceLoadOutcome["route"],
  result: string,
  latencyMilliseconds: number,
): DeviceLoadOutcome => ({ latencyMilliseconds, result, route });

describe("device load workload (ADR-009)", () => {
  it("accepts only a decimal device count within the harness bound", () => {
    expect(parseDeviceLoadCount("1000")).toBe(1_000);
    expect(parseDeviceLoadCount("1")).toBe(1);
    expect(parseDeviceLoadCount("2000")).toBe(2_000);
    for (const value of [undefined, "", "0", "01", "2001", "1e3", " 10", "10 ", "-1", "9999"]) {
      expect(parseDeviceLoadCount(value)).toBeUndefined();
    }
  });

  it("starts each device within the first cycle and keeps cycles within the jitter", () => {
    expect(firstCycleDelay(() => 0)).toBe(0);
    expect(firstCycleDelay(() => 0.999_999)).toBeLessThan(DEVICE_LOAD_CYCLE_MILLISECONDS);
    expect(nextCycleInterval(() => 0)).toBe(
      DEVICE_LOAD_CYCLE_MILLISECONDS - DEVICE_LOAD_CYCLE_JITTER_MILLISECONDS,
    );
    expect(nextCycleInterval(() => 0.5)).toBe(DEVICE_LOAD_CYCLE_MILLISECONDS);
    expect(nextCycleInterval(() => 0.999_999)).toBeLessThan(
      DEVICE_LOAD_CYCLE_MILLISECONDS + DEVICE_LOAD_CYCLE_JITTER_MILLISECONDS,
    );
  });
});

describe("device load credential records", () => {
  it("reads exactly the expected newline-terminated records", () => {
    const content = `${record(1)}\n${record(2)}\n`;
    expect(parseDeviceLoadCredentials(content, 2)).toEqual([record(1), record(2)]);
  });

  it("rejects a wrong count, a missing newline, a malformed record or a repeated credential", () => {
    expect(parseDeviceLoadCredentials(`${record(1)}\n`, 2)).toBeUndefined();
    expect(parseDeviceLoadCredentials(`${record(1)}\n${record(2)}`, 2)).toBeUndefined();
    expect(parseDeviceLoadCredentials(`${record(1)}\n${record(1)}\n`, 2)).toBeUndefined();
    expect(parseDeviceLoadCredentials(`${record(1)}\n\n`, 2)).toBeUndefined();
    expect(parseDeviceLoadCredentials(`${record(0xab).toUpperCase()}\n`, 1)).toBeUndefined();
    expect(parseDeviceLoadCredentials(`${record(1)}=\n`, 1)).toBeUndefined();
    expect(parseDeviceLoadCredentials(`Bearer ${record(1)}\n`, 1)).toBeUndefined();
  });
});

describe("device load measurements", () => {
  it("names failed exchanges by timeout or Node.js error code only", () => {
    expect(failedExchangeResult(undefined, true)).toBe("timeout");
    expect(failedExchangeResult(Object.assign(new Error("x"), { code: "ECONNRESET" }), false)).toBe(
      "ECONNRESET",
    );
    expect(failedExchangeResult(new Error("credential abc"), false)).toBe("error");
    expect(failedExchangeResult({ code: "not an error code" }, false)).toBe("error");
    expect(failedExchangeResult("ECONNRESET", false)).toBe("error");
  });

  it("uses nearest-rank percentiles", () => {
    const values = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(nearestRankPercentile(values, 0.5)).toBe(50);
    expect(nearestRankPercentile(values, 0.95)).toBe(95);
    expect(nearestRankPercentile(values, 0.99)).toBe(99);
    expect(nearestRankPercentile([7], 0.99)).toBe(7);
    expect(nearestRankPercentile([], 0.5)).toBeUndefined();
  });

  it("summarizes one route, with latency over HTTP responses only", () => {
    const summary = summarizeDeviceLoad(
      [
        outcome("heartbeat", "204", 10),
        outcome("heartbeat", "204", 30),
        outcome("heartbeat", "503", 20),
        outcome("heartbeat", "timeout", 10_000),
        outcome("poll", "200", 99),
      ],
      "heartbeat",
    );

    expect(summary.requests).toBe(4);
    expect([...summary.results]).toEqual([
      ["204", 2],
      ["503", 1],
      ["timeout", 1],
    ]);
    expect(summary.latency).toEqual({ max: 30, p50: 20, p95: 30, p99: 30 });
    expect(summarizeDeviceLoad([outcome("poll", "ECONNRESET", 5)], "poll").latency).toBeUndefined();
  });

  it("accepts a steady phase of 2xx within the p95 limit and a burst of 204 or 503", () => {
    const steady = [
      ...Array.from({ length: 19 }, () => outcome("heartbeat", "204", 10)),
      outcome("heartbeat", "204", 400),
      outcome("poll", "200", DEVICE_LOAD_STEADY_P95_LIMIT_MILLISECONDS + 0.4),
    ];
    const burst = [outcome("heartbeat", "204", 900), outcome("heartbeat", "503", 2_000)];

    expect(DEVICE_LOAD_STEADY_P95_LIMIT_MILLISECONDS).toBe(50);
    expect(evaluateDeviceLoadAcceptance(steady, burst)).toEqual([]);
    expect(formatDeviceLoadAcceptance([])).toBe("device load acceptance: passed");
  });

  it("fails on any steady non-2xx, a steady p95 over the limit, or a burst result besides 204 and 503", () => {
    const steady = [outcome("heartbeat", "204", 10), outcome("poll", "200", 10)];
    const burst = [outcome("heartbeat", "204", 900)];

    for (const result of ["503", "429", "401", "timeout", "ECONNRESET"]) {
      expect(
        evaluateDeviceLoadAcceptance([...steady, outcome("heartbeat", result, 10)], burst),
      ).toEqual(["steady-results"]);
    }
    expect(
      evaluateDeviceLoadAcceptance(
        [...steady, outcome("poll", "200", DEVICE_LOAD_STEADY_P95_LIMIT_MILLISECONDS + 0.5)],
        burst,
      ),
    ).toEqual(["steady-p95"]);
    // A route without a single HTTP answer has no p95 and cannot pass.
    expect(evaluateDeviceLoadAcceptance([outcome("heartbeat", "204", 10)], burst)).toEqual([
      "steady-p95",
    ]);
    for (const result of ["429", "500", "timeout"]) {
      expect(
        evaluateDeviceLoadAcceptance(steady, [...burst, outcome("heartbeat", result, 1)]),
      ).toEqual(["burst-results"]);
    }
    expect(evaluateDeviceLoadAcceptance([], [])).toEqual([
      "steady-results",
      "steady-p95",
      "burst-results",
    ]);
    expect(formatDeviceLoadAcceptance(["steady-results", "steady-p95", "burst-results"])).toBe(
      "device load acceptance: failed reasons=steady-results,steady-p95,burst-results",
    );
  });
});

describe("device load report", () => {
  it("prints counts and timings in a fixed format", () => {
    const summary = summarizeDeviceLoad(
      [outcome("heartbeat", "204", 8.4), outcome("heartbeat", "timeout", 10_000)],
      "heartbeat",
    );

    expect(formatDeviceLoadHeader(1_000, "1024/524288")).toBe(
      "device load: devices=1000 steady=300s cycle=60s jitter=10s deadline=10s client-open-files=1024/524288",
    );
    expect(formatDeviceLoadSummary("burst", "heartbeat", summary, 2_500)).toBe(
      "burst heartbeat: requests=2 elapsed=2.5s throughput=0.8/s results=204:1,timeout:1 latency-ms p50=8 p95=8 p99=8 max=8",
    );
    expect(
      formatDeviceLoadSummary("steady", "poll", summarizeDeviceLoad([], "poll"), 300_000),
    ).toBe("steady poll: requests=0 elapsed=300.0s throughput=0.0/s results=none latency-ms n/a");
    expect(
      formatHeartbeatTotals([
        outcome("heartbeat", "204", 1),
        outcome("heartbeat", "timeout", 1),
        outcome("poll", "200", 1),
      ]),
    ).toBe("device load heartbeats attempted=2 accepted=1");
  });

  it("reads the open-file limits from /proc/self/limits", () => {
    const limits = [
      "Limit                     Soft Limit           Hard Limit           Units     ",
      "Max processes             unlimited            unlimited            processes ",
      "Max open files            1024                 524288               files     ",
    ].join("\n");
    expect(openFileLimits(limits)).toBe("1024/524288");
    expect(openFileLimits("Max open files unlimited unlimited files")).toBe("unlimited/unlimited");
    expect(openFileLimits(undefined)).toBe("unknown");
    expect(openFileLimits("no limits here")).toBe("unknown");
  });
});
