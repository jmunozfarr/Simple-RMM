import { describe, expect, it } from "vitest";

import {
  createDeviceRateLimiter,
  createSourceRejectionLimiter,
  DeviceRateLimitedError,
  requireDeviceAllowance,
  sourceKey,
  TokenBucketLimiter,
} from "../../src/device-ingress/rate-limit.js";

import { clock } from "./support.js";

describe("token bucket limiter", () => {
  it("allows a device a burst of 10, then 30 a minute, with Retry-After of at least 2 seconds", () => {
    const time = clock();
    const limiter = createDeviceRateLimiter(time.now);
    for (let index = 0; index < 10; index += 1) {
      expect(limiter.take("device")).toEqual({ allowed: true });
    }
    expect(limiter.take("device")).toEqual({ allowed: false, retryAfterSeconds: 2 });

    time.advance(1_999);
    expect(limiter.take("device").allowed).toBe(false);
    time.advance(1);
    expect(limiter.take("device")).toEqual({ allowed: true });
    expect(limiter.take("device").allowed).toBe(false);

    // A minute refills 30 tokens, capped at the burst of 10.
    time.advance(60_000);
    for (let index = 0; index < 10; index += 1) {
      expect(limiter.take("device").allowed).toBe(true);
    }
    expect(limiter.take("device").allowed).toBe(false);
  });

  it("keeps each key's allowance separate", () => {
    const limiter = createDeviceRateLimiter(clock().now);
    for (let index = 0; index < 10; index += 1) {
      limiter.take("busy");
    }
    expect(limiter.take("busy").allowed).toBe(false);
    expect(limiter.take("quiet")).toEqual({ allowed: true });
  });

  it("checks a source without spending, and spends only on demand, never below zero", () => {
    const time = clock();
    const limiter = createSourceRejectionLimiter(time.now);
    for (let index = 0; index < 100; index += 1) {
      expect(limiter.check("source")).toEqual({ allowed: true });
    }
    for (let index = 0; index < 75; index += 1) {
      limiter.spend("source");
    }
    expect(limiter.check("source")).toEqual({ allowed: false, retryAfterSeconds: 2 });
    time.advance(1_000);
    expect(limiter.check("source")).toEqual({ allowed: true });
  });

  it("drops refilled buckets and stops tracking new keys when full, allowing them", () => {
    const time = clock();
    const limiter = new TokenBucketLimiter({
      capacity: 1,
      maximumTrackedKeys: 2,
      now: time.now,
      refillPerSecond: 1,
    });
    limiter.take("a");
    limiter.take("b");
    expect(limiter.trackedKeys).toBe(2);

    expect(limiter.take("c")).toEqual({ allowed: true });
    expect(limiter.take("c")).toEqual({ allowed: true });
    expect(limiter.trackedKeys).toBe(2);
    expect(limiter.take("a").allowed).toBe(false);

    time.advance(1_000);
    limiter.take("d");
    expect(limiter.trackedKeys).toBe(1);
    expect(limiter.take("d").allowed).toBe(false);
  });

  it("rejects invalid options", () => {
    for (const options of [
      { capacity: 0, maximumTrackedKeys: 1, refillPerSecond: 1 },
      { capacity: 1, maximumTrackedKeys: 0, refillPerSecond: 1 },
      { capacity: 1, maximumTrackedKeys: 1, refillPerSecond: 0 },
      { capacity: 1, maximumTrackedKeys: 1, refillPerSecond: Number.NaN },
    ]) {
      expect(() => new TokenBucketLimiter(options)).toThrow("rate limit options are invalid");
    }
  });
});

describe("device allowance", () => {
  it("throws DeviceRateLimitedError with Retry-After once the allowance is spent", () => {
    const limiter = createDeviceRateLimiter(clock().now);
    for (let index = 0; index < 10; index += 1) {
      requireDeviceAllowance(limiter, "device");
    }
    expect(() => requireDeviceAllowance(limiter, "device")).toThrow(
      expect.objectContaining({ name: "DeviceRateLimitedError", retryAfterSeconds: 2 }),
    );
    expect(() => requireDeviceAllowance(limiter, "device")).toThrow(DeviceRateLimitedError);
  });

  it("does nothing without a limiter", () => {
    for (let index = 0; index < 100; index += 1) {
      requireDeviceAllowance(undefined, "device");
    }
  });
});

describe("source key", () => {
  it("keys IPv4 by address and IPv6 by its /64 prefix", () => {
    expect(sourceKey("192.0.2.7")).toBe("192.0.2.7");
    expect(sourceKey("::ffff:192.0.2.7")).toBe("192.0.2.7");
    expect(sourceKey("2001:db8:1:2:3:4:5:6")).toBe("2001:0db8:0001:0002::/64");
    expect(sourceKey("2001:DB8:1:2::9")).toBe("2001:0db8:0001:0002::/64");
    expect(sourceKey("2001:db8::1")).toBe("2001:0db8:0000:0000::/64");
    expect(sourceKey("fe80::1%eth0")).toBe("fe80:0000:0000:0000::/64");
    expect(sourceKey("::1")).toBe("0000:0000:0000:0000::/64");
  });

  it("gives no key for a missing or unparsable address", () => {
    for (const address of [undefined, "", "not-an-address", "1:2:3", "1::2::3"]) {
      expect(sourceKey(address)).toBeUndefined();
    }
  });
});
