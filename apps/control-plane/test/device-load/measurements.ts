/**
 * ADR-009: the pure parts of the device load harness. They hold
 * the workload it drives, the device schedule, the credential records it
 * reads and the report it prints. The report carries counts and timings
 * only, never a credential, identifier or response body.
 */

export const DEVICE_LOAD_MAXIMUM_DEVICES = 2_000;
/** Each device sends one heartbeat and one job poll per cycle (ADR-009). */
export const DEVICE_LOAD_CYCLE_MILLISECONDS = 60_000;
export const DEVICE_LOAD_CYCLE_JITTER_MILLISECONDS = 10_000;
export const DEVICE_LOAD_STEADY_MILLISECONDS = 5 * 60_000;
/** The simulator's request timeout, applied as an absolute deadline per request. */
export const DEVICE_LOAD_REQUEST_DEADLINE_MILLISECONDS = 10_000;

export const DEVICE_LOAD_ROUTE_PATHS = {
  heartbeat: "/v1/device/heartbeat",
  poll: "/v1/device/jobs/poll",
} as const;

export type DeviceLoadRoute = keyof typeof DEVICE_LOAD_ROUTE_PATHS;
export type DeviceLoadScenario = "burst" | "steady";

export type DeviceLoadOutcome = Readonly<{
  readonly latencyMilliseconds: number;
  /** An HTTP status code, "timeout", or the Node.js error code of a failed exchange. */
  readonly result: string;
  readonly route: DeviceLoadRoute;
}>;

export type DeviceLoadLatency = Readonly<{
  readonly max: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
}>;

export type DeviceLoadSummary = Readonly<{
  /** Over the requests that received an HTTP response; failed exchanges are counted in results. */
  readonly latency: DeviceLoadLatency | undefined;
  readonly requests: number;
  readonly results: ReadonlyMap<string, number>;
}>;

const countPattern = /^[1-9][0-9]{0,3}$/;
const credentialRecordPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/;
const statusResultPattern = /^[1-5][0-9]{2}$/;
const errorCodePattern = /^E[A-Z0-9_]{1,31}$/;
const openFilesPattern = /^Max open files +([0-9]+|unlimited) +([0-9]+|unlimited) +files *$/m;

export function parseDeviceLoadCount(value: string | undefined): number | undefined {
  if (value === undefined || !countPattern.test(value)) {
    return undefined;
  }
  const count = Number(value);
  return count <= DEVICE_LOAD_MAXIMUM_DEVICES ? count : undefined;
}

/**
 * Exactly `count` newline-terminated `credentialId.secret` records, as the
 * load setup writes them, with no credential twice.
 */
export function parseDeviceLoadCredentials(
  content: string,
  count: number,
): readonly string[] | undefined {
  if (!content.endsWith("\n")) {
    return undefined;
  }
  const records = content.slice(0, -1).split("\n");
  if (records.length !== count) {
    return undefined;
  }
  const credentialIds = new Set<string>();
  for (const record of records) {
    if (!credentialRecordPattern.test(record)) {
      return undefined;
    }
    credentialIds.add(record.slice(0, 36));
  }
  return credentialIds.size === count ? records : undefined;
}

/** A device's first cycle starts at a random moment of the first cycle. */
export function firstCycleDelay(random: () => number): number {
  return Math.floor(random() * DEVICE_LOAD_CYCLE_MILLISECONDS);
}

/** The next cycle starts 60 seconds after the previous one, give or take 10. */
export function nextCycleInterval(random: () => number): number {
  return (
    DEVICE_LOAD_CYCLE_MILLISECONDS -
    DEVICE_LOAD_CYCLE_JITTER_MILLISECONDS +
    Math.floor(random() * 2 * DEVICE_LOAD_CYCLE_JITTER_MILLISECONDS)
  );
}

/** "timeout" or a Node.js error code; anything else is "error". */
export function failedExchangeResult(error: unknown, timedOut: boolean): string {
  if (timedOut) {
    return "timeout";
  }
  const code: unknown =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && errorCodePattern.test(code) ? code : "error";
}

/** The nearest-rank percentile of ascending values. */
export function nearestRankPercentile(
  ascending: readonly number[],
  fraction: number,
): number | undefined {
  if (ascending.length === 0) {
    return undefined;
  }
  const rank = Math.min(Math.max(Math.ceil(fraction * ascending.length), 1), ascending.length);
  return ascending[rank - 1];
}

export function summarizeDeviceLoad(
  outcomes: readonly DeviceLoadOutcome[],
  route: DeviceLoadRoute,
): DeviceLoadSummary {
  const results = new Map<string, number>();
  const latencies: number[] = [];
  let requests = 0;

  for (const outcome of outcomes) {
    if (outcome.route !== route) {
      continue;
    }
    requests += 1;
    results.set(outcome.result, (results.get(outcome.result) ?? 0) + 1);
    if (statusResultPattern.test(outcome.result)) {
      latencies.push(outcome.latencyMilliseconds);
    }
  }

  latencies.sort((left, right) => left - right);
  const p50 = nearestRankPercentile(latencies, 0.5);
  const p95 = nearestRankPercentile(latencies, 0.95);
  const p99 = nearestRankPercentile(latencies, 0.99);
  const max = latencies.at(-1);
  const latency =
    p50 === undefined || p95 === undefined || p99 === undefined || max === undefined
      ? undefined
      : { max, p50, p95, p99 };

  return { latency, requests, results };
}

/**
 * ADR-009 acceptance at the pilot envelope: every steady request succeeds,
 * with a client p95 of at most 50 ms on each route (about five to eight times
 * the baseline, to absorb the development PC's noise), and the burst gets only
 * `204` or the designed overload refusal, `503`.
 */
export const DEVICE_LOAD_STEADY_P95_LIMIT_MILLISECONDS = 50;

export type DeviceLoadAcceptanceFailure = "burst-results" | "steady-p95" | "steady-results";

export function evaluateDeviceLoadAcceptance(
  steady: readonly DeviceLoadOutcome[],
  burst: readonly DeviceLoadOutcome[],
): readonly DeviceLoadAcceptanceFailure[] {
  const failures: DeviceLoadAcceptanceFailure[] = [];
  if (steady.length === 0 || steady.some((outcome) => !/^2[0-9]{2}$/.test(outcome.result))) {
    failures.push("steady-results");
  }
  for (const route of Object.keys(DEVICE_LOAD_ROUTE_PATHS) as DeviceLoadRoute[]) {
    const p95 = summarizeDeviceLoad(steady, route).latency?.p95;
    // Compared as the report prints it, in whole milliseconds.
    if (p95 === undefined || Math.round(p95) > DEVICE_LOAD_STEADY_P95_LIMIT_MILLISECONDS) {
      failures.push("steady-p95");
      break;
    }
  }
  if (
    burst.length === 0 ||
    burst.some((outcome) => outcome.result !== "204" && outcome.result !== "503")
  ) {
    failures.push("burst-results");
  }
  return failures;
}

/** The report's last line; the harness fails the run after printing it. */
export function formatDeviceLoadAcceptance(
  failures: readonly DeviceLoadAcceptanceFailure[],
): string {
  return failures.length === 0
    ? "device load acceptance: passed"
    : `device load acceptance: failed reasons=${failures.join(",")}`;
}

function formatResults(results: ReadonlyMap<string, number>): string {
  const entries = [...results].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return entries.length === 0
    ? "none"
    : entries.map(([result, count]) => `${result}:${String(count)}`).join(",");
}

function formatLatency(latency: DeviceLoadLatency | undefined): string {
  if (latency === undefined) {
    return "latency-ms n/a";
  }
  const values = [latency.p50, latency.p95, latency.p99, latency.max].map((value) =>
    String(Math.round(value)),
  );
  return `latency-ms p50=${values[0] ?? ""} p95=${values[1] ?? ""} p99=${values[2] ?? ""} max=${values[3] ?? ""}`;
}

export function formatDeviceLoadSummary(
  scenario: DeviceLoadScenario,
  route: DeviceLoadRoute,
  summary: DeviceLoadSummary,
  elapsedMilliseconds: number,
): string {
  const seconds = elapsedMilliseconds / 1_000;
  const throughput = seconds > 0 ? summary.requests / seconds : 0;
  return [
    `${scenario} ${route}:`,
    `requests=${String(summary.requests)}`,
    `elapsed=${seconds.toFixed(1)}s`,
    `throughput=${throughput.toFixed(1)}/s`,
    `results=${formatResults(summary.results)}`,
    formatLatency(summary.latency),
  ].join(" ");
}

/** The soft and hard open-file limits from /proc/self/limits, or "unknown". */
export function openFileLimits(procLimits: string | undefined): string {
  const match = procLimits === undefined ? null : openFilesPattern.exec(procLimits);
  return match === null ? "unknown" : `${match[1] ?? ""}/${match[2] ?? ""}`;
}

export function formatDeviceLoadHeader(devices: number, openFiles: string): string {
  return [
    "device load:",
    `devices=${String(devices)}`,
    `steady=${String(DEVICE_LOAD_STEADY_MILLISECONDS / 1_000)}s`,
    `cycle=${String(DEVICE_LOAD_CYCLE_MILLISECONDS / 1_000)}s`,
    `jitter=${String(DEVICE_LOAD_CYCLE_JITTER_MILLISECONDS / 1_000)}s`,
    `deadline=${String(DEVICE_LOAD_REQUEST_DEADLINE_MILLISECONDS / 1_000)}s`,
    `client-open-files=${openFiles}`,
  ].join(" ");
}

/** The totals line; the harness compares it with the stored receipts. */
export function formatHeartbeatTotals(outcomes: readonly DeviceLoadOutcome[]): string {
  const heartbeats = outcomes.filter((outcome) => outcome.route === "heartbeat");
  const accepted = heartbeats.filter((outcome) => outcome.result === "204").length;
  return `device load heartbeats attempted=${String(heartbeats.length)} accepted=${String(accepted)}`;
}
