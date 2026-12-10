// ADR-009: the device retry contract. The development simulator
// implements it and is its reference; a production agent follows the same rules.
//
// - Heartbeats and polls run every 60 seconds with ±10 seconds of jitter, and
//   a device waits a random 0 to 60 seconds after it starts before its first.
// - After a network error, a timeout, `429` or `5xx`, it backs off
//   exponentially with full jitter, from 2 seconds up to 5 minutes, or waits
//   for `Retry-After` if that is longer (honoured up to 5 minutes). A success
//   resets the backoff.
// - `400`, `404` and `409` are not retried; `401` means the credential is
//   unusable.

export const DEVICE_CYCLE_MILLISECONDS = 60_000;
export const DEVICE_CYCLE_JITTER_MILLISECONDS = 10_000;
export const DEVICE_INITIAL_DELAY_MAXIMUM_MILLISECONDS = 60_000;
export const DEVICE_BACKOFF_BASE_MILLISECONDS = 2_000;
export const DEVICE_BACKOFF_CAP_MILLISECONDS = 300_000;
export const DEVICE_RETRY_AFTER_CAP_MILLISECONDS = 300_000;

/** A source of uniform numbers in [0, 1). */
export type Random = () => number;

export function initialDelay(random: Random = Math.random): number {
  return Math.floor(random() * DEVICE_INITIAL_DELAY_MAXIMUM_MILLISECONDS);
}

export function cycleDelay(random: Random = Math.random): number {
  return Math.floor(
    DEVICE_CYCLE_MILLISECONDS -
      DEVICE_CYCLE_JITTER_MILLISECONDS +
      random() * 2 * DEVICE_CYCLE_JITTER_MILLISECONDS,
  );
}

export function isRetryableStatus(statusCode: number): boolean {
  return statusCode === 429 || statusCode >= 500;
}

/** `Retry-After` in whole seconds, as the control plane sends it, capped; otherwise undefined. */
export function parseRetryAfter(value: string | string[] | undefined): number | undefined {
  if (typeof value !== "string" || !/^[0-9]{1,6}$/u.test(value)) {
    return undefined;
  }
  return Math.min(Number(value) * 1_000, DEVICE_RETRY_AFTER_CAP_MILLISECONDS);
}

/** Exponential backoff with full jitter, honouring a longer `Retry-After`. */
export class DeviceBackoff {
  private failures = 0;

  constructor(private readonly random: Random = Math.random) {}

  /** The wait before the next attempt after one more failure. */
  next(retryAfterMilliseconds?: number): number {
    const ceiling = Math.min(
      DEVICE_BACKOFF_CAP_MILLISECONDS,
      DEVICE_BACKOFF_BASE_MILLISECONDS * 2 ** Math.min(this.failures, 30),
    );
    this.failures += 1;
    const jittered = Math.floor(this.random() * ceiling);
    return Math.max(jittered, retryAfterMilliseconds ?? 0);
  }

  reset(): void {
    this.failures = 0;
  }
}
