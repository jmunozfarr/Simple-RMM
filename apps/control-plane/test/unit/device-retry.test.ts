import { describe, expect, it } from "vitest";

import {
  cycleDelay,
  DeviceBackoff,
  initialDelay,
  isRetryableStatus,
  parseRetryAfter,
} from "../../dev/device-retry.js";
import { DeviceRequestFailure, nextCycleDelay } from "../../dev/simulate-device.js";

// ADR-009: the device retry contract.

describe("device cadence", () => {
  it("cycles every 60 seconds within ±10 seconds", () => {
    expect(cycleDelay(() => 0)).toBe(50_000);
    expect(cycleDelay(() => 0.5)).toBe(60_000);
    expect(cycleDelay(() => 0.999_999)).toBeLessThan(70_000);
    expect(cycleDelay(() => 0.999_999)).toBeGreaterThanOrEqual(69_999);
  });

  it("waits 0 to 60 seconds before the first heartbeat", () => {
    expect(initialDelay(() => 0)).toBe(0);
    expect(initialDelay(() => 0.999_999)).toBeLessThan(60_000);
  });
});

describe("device backoff", () => {
  it("doubles its ceiling from 2 seconds to 5 minutes, with full jitter", () => {
    const top = new DeviceBackoff(() => 0.999_999);
    const ceilings = Array.from({ length: 10 }, () => top.next());
    expect(ceilings).toEqual([
      1_999, 3_999, 7_999, 15_999, 31_999, 63_999, 127_999, 255_999, 299_999, 299_999,
    ]);
    expect(new DeviceBackoff(() => 0).next()).toBe(0);
  });

  it("waits for a longer Retry-After, and resets after a success", () => {
    const backoff = new DeviceBackoff(() => 0.5);
    expect(backoff.next(30_000)).toBe(30_000);
    expect(backoff.next(1_000)).toBe(2_000);
    backoff.reset();
    expect(backoff.next()).toBe(1_000);
  });

  it("retries only network failures, 429 and 5xx", () => {
    for (const status of [429, 500, 502, 503, 504]) {
      expect(isRetryableStatus(status), String(status)).toBe(true);
    }
    for (const status of [200, 204, 400, 401, 404, 409, 413]) {
      expect(isRetryableStatus(status), String(status)).toBe(false);
    }
  });

  it("reads Retry-After in whole seconds, honoured up to 5 minutes", () => {
    expect(parseRetryAfter("5")).toBe(5_000);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter("301")).toBe(300_000);
    for (const value of [undefined, "", "-1", "1.5", "Wed, 21 Oct 2026 07:28:00 GMT", ["5"]]) {
      expect(parseRetryAfter(value)).toBeUndefined();
    }
  });
});

describe("next cycle delay", () => {
  const random = () => 0.5;

  it("keeps the cadence, and resets the backoff, after a cycle without retryable failures", () => {
    const backoff = new DeviceBackoff(random);
    backoff.next();
    backoff.next();
    expect(nextCycleDelay(backoff, { outcome: "accepted" }, undefined, random)).toBe(60_000);
    expect(
      nextCycleDelay(
        backoff,
        { outcome: "refused" },
        new DeviceRequestFailure("job start failed with HTTP 409", false),
        random,
      ),
    ).toBe(60_000);
    expect(backoff.next()).toBe(1_000);
  });

  it("backs off after a failed heartbeat or a retryable job failure, honouring Retry-After", () => {
    const backoff = new DeviceBackoff(random);
    expect(nextCycleDelay(backoff, { outcome: "failed" }, undefined, random)).toBe(1_000);
    expect(
      nextCycleDelay(
        backoff,
        { outcome: "accepted" },
        new DeviceRequestFailure("job poll failed with HTTP 503", true, 5_000),
        random,
      ),
    ).toBe(5_000);
    expect(
      nextCycleDelay(
        backoff,
        { outcome: "failed", retryAfterMilliseconds: 9_000 },
        new DeviceRequestFailure("job poll failed with HTTP 429", true, 2_000),
        random,
      ),
    ).toBe(9_000);
    expect(nextCycleDelay(backoff, { outcome: "failed" }, undefined, random)).toBe(8_000);
  });
});
