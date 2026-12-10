import { isIPv4, isIPv6 } from "node:net";

import type { FastifyBaseLogger, FastifyReply } from "fastify";

/**
 * ADR-009:
 * - each verified device has a token bucket across its routes;
 * - each source address has a bucket spent only by rejected requests (`401`)
 *   and enrollment attempts, checked before authentication.
 * Both live in this instance's memory and reset when it restarts.
 */
export const DEVICE_RATE_LIMIT = { capacity: 10, refillPerSecond: 30 / 60 } as const;
export const SOURCE_REJECTION_LIMIT = { capacity: 60, refillPerSecond: 1 } as const;
export const RATE_LIMIT_MAXIMUM_TRACKED_KEYS = 10_000;
export const RATE_LIMIT_MINIMUM_RETRY_AFTER_SECONDS = 2;
const PRUNE_INTERVAL_MILLISECONDS = 60_000;
const FULL_TABLE_PRUNE_INTERVAL_MILLISECONDS = 1_000;

export type RateLimitDecision =
  { readonly allowed: true } | { readonly allowed: false; readonly retryAfterSeconds: number };

export type TokenBucketOptions = Readonly<{
  readonly capacity: number;
  readonly maximumTrackedKeys: number;
  readonly now?: () => number;
  readonly refillPerSecond: number;
}>;

type Bucket = { tokens: number; updatedAt: number };

export class DeviceRateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("device rate limited");
    this.name = "DeviceRateLimitedError";
  }
}

/**
 * Token buckets keyed by string. An unknown key is a full bucket, so only keys
 * that spent something are stored, and refilled buckets are dropped. When the
 * table is full an untracked key is allowed: the device admission bound still
 * applies to it.
 */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;
  private lastPrune: number;

  constructor(private readonly options: TokenBucketOptions) {
    if (
      !Number.isSafeInteger(options.capacity) ||
      options.capacity < 1 ||
      !(options.refillPerSecond > 0) ||
      !Number.isSafeInteger(options.maximumTrackedKeys) ||
      options.maximumTrackedKeys < 1
    ) {
      throw new Error("rate limit options are invalid");
    }
    this.now = options.now ?? (() => performance.now());
    this.lastPrune = this.now();
  }

  /** Spends one token if one is available. */
  take(key: string): RateLimitDecision {
    const decision = this.check(key);
    if (decision.allowed) {
      this.spend(key);
    }
    return decision;
  }

  /** Reports whether one token is available, without spending it. */
  check(key: string): RateLimitDecision {
    const tokens = this.tokens(key, this.now());
    if (tokens >= 1) {
      return { allowed: true };
    }
    return { allowed: false, retryAfterSeconds: this.retryAfterSeconds(tokens) };
  }

  /** Spends one token, never going below zero. */
  spend(key: string): void {
    const now = this.now();
    this.prune(now);
    const tokens = this.tokens(key, now);
    const existing = this.buckets.get(key);
    if (existing === undefined && this.buckets.size >= this.options.maximumTrackedKeys) {
      return;
    }
    this.buckets.set(key, { tokens: Math.max(0, tokens - 1), updatedAt: now });
  }

  /** The number of keys currently stored; for tests. */
  get trackedKeys(): number {
    return this.buckets.size;
  }

  private tokens(key: string, now: number): number {
    const bucket = this.buckets.get(key);
    if (bucket === undefined) {
      return this.options.capacity;
    }
    const elapsedSeconds = Math.max(0, now - bucket.updatedAt) / 1_000;
    return Math.min(
      this.options.capacity,
      bucket.tokens + elapsedSeconds * this.options.refillPerSecond,
    );
  }

  private retryAfterSeconds(tokens: number): number {
    return Math.max(
      RATE_LIMIT_MINIMUM_RETRY_AFTER_SECONDS,
      Math.ceil((1 - tokens) / this.options.refillPerSecond),
    );
  }

  private prune(now: number): void {
    // A full table is swept at most once a second, so a flood of new keys
    // cannot make every request walk the whole table.
    const interval =
      this.buckets.size >= this.options.maximumTrackedKeys
        ? FULL_TABLE_PRUNE_INTERVAL_MILLISECONDS
        : PRUNE_INTERVAL_MILLISECONDS;
    if (now - this.lastPrune < interval) {
      return;
    }
    this.lastPrune = now;
    for (const [key] of this.buckets) {
      if (this.tokens(key, now) >= this.options.capacity) {
        this.buckets.delete(key);
      }
    }
  }
}

export function createDeviceRateLimiter(now?: () => number): TokenBucketLimiter {
  return new TokenBucketLimiter({
    ...DEVICE_RATE_LIMIT,
    maximumTrackedKeys: RATE_LIMIT_MAXIMUM_TRACKED_KEYS,
    ...(now === undefined ? {} : { now }),
  });
}

export function createSourceRejectionLimiter(now?: () => number): TokenBucketLimiter {
  return new TokenBucketLimiter({
    ...SOURCE_REJECTION_LIMIT,
    maximumTrackedKeys: RATE_LIMIT_MAXIMUM_TRACKED_KEYS,
    ...(now === undefined ? {} : { now }),
  });
}

/** Spends a verified device's allowance, or throws DeviceRateLimitedError. */
export function requireDeviceAllowance(
  limiter: TokenBucketLimiter | undefined,
  deviceId: string,
): void {
  if (limiter === undefined) {
    return;
  }
  const decision = limiter.take(deviceId);
  if (!decision.allowed) {
    throw new DeviceRateLimitedError(decision.retryAfterSeconds);
  }
}

function expandIPv6(address: string): string[] | undefined {
  const [head = "", tail, extra] = address.split("::");
  if (extra !== undefined) {
    return undefined;
  }
  const parse = (part: string): string[] => (part === "" ? [] : part.split(":"));
  const headGroups = parse(head);
  const tailGroups = tail === undefined ? [] : parse(tail);
  const missing = 8 - headGroups.length - tailGroups.length;
  if (tail === undefined ? missing !== 0 : missing < 0) {
    return undefined;
  }
  return [...headGroups, ...Array<string>(missing).fill("0"), ...tailGroups].map((group) =>
    group.toLowerCase().padStart(4, "0"),
  );
}

/**
 * The key a source address is limited under: an IPv4 address itself (also
 * when IPv4-mapped), or the /64 prefix of an IPv6 address, which one site or
 * subscriber usually holds whole.
 */
export function sourceKey(address: string | undefined): string | undefined {
  if (address === undefined) {
    return undefined;
  }
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/iu.exec(address)?.[1];
  if (mapped !== undefined && isIPv4(mapped)) {
    return mapped;
  }
  if (isIPv4(address)) {
    return address;
  }
  const withoutZone = address.split("%")[0] ?? "";
  if (!isIPv6(withoutZone) || withoutZone.includes(".")) {
    return undefined;
  }
  const groups = expandIPv6(withoutZone);
  return groups === undefined ? undefined : `${groups.slice(0, 4).join(":")}::/64`;
}

export function sendDeviceRateLimited(
  reply: FastifyReply,
  logger: FastifyBaseLogger,
  retryAfterSeconds: number,
): FastifyReply {
  logger.warn({ event: "device-ingress-rate-limited" }, "device ingress rate limited");
  return reply
    .code(429)
    .header("Retry-After", String(retryAfterSeconds))
    .send({ error: "too many requests" });
}
