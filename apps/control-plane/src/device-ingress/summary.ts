import { performance } from "node:perf_hooks";

/**
 * ADR-009: once a minute, and once more when the server closes,
 * the instance logs one `device-ingress-summary` event for its device routes:
 * requests by route and status class, authentication failures (`401`),
 * `429` and `503` counts, server-side latency percentiles, and the runtime
 * pool's and the device admission's figures. It holds route patterns and
 * numbers only, never an identifier, an address or tenant data.
 */
export const DEVICE_INGRESS_SUMMARY_EVENT = "device-ingress-summary";
export const DEVICE_INGRESS_SUMMARY_INTERVAL_MILLISECONDS = 60_000;
/** Latency samples kept per route and window; beyond it, a uniform random sample. */
export const DEVICE_INGRESS_SUMMARY_LATENCY_SAMPLES = 1_000;
/** The route of a device request that matched no route, such as a `404`. */
export const UNMATCHED_DEVICE_ROUTE = "unmatched";

export interface DeviceIngressRequestRecorder {
  record(route: string, statusCode: number, elapsedMilliseconds: number): void;
}

export type DeviceIngressLatency = Readonly<{
  readonly max: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
}>;

export type DeviceIngressRouteSummary = Readonly<{
  readonly route: string;
  readonly requests: number;
  readonly statusClasses: Readonly<{
    readonly "2xx": number;
    readonly "3xx": number;
    readonly "4xx": number;
    readonly "5xx": number;
  }>;
  readonly authenticationFailures: number;
  readonly rateLimited: number;
  readonly unavailable: number;
  readonly latencyMilliseconds: DeviceIngressLatency;
}>;

export type DeviceIngressWindow = Readonly<{
  readonly windowSeconds: number;
  readonly routes: readonly DeviceIngressRouteSummary[];
}>;

type RouteWindow = {
  authenticationFailures: number;
  classes: [number, number, number, number];
  max: number;
  rateLimited: number;
  requests: number;
  samples: number[];
  unavailable: number;
};

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function nearestRank(ascending: readonly number[], fraction: number): number {
  if (ascending.length === 0) {
    return 0;
  }
  const rank = Math.min(Math.max(Math.ceil(fraction * ascending.length), 1), ascending.length);
  return ascending[rank - 1] ?? 0;
}

/** Counts and latency samples of the current window, per route pattern. */
export class DeviceIngressSummary implements DeviceIngressRequestRecorder {
  private routes = new Map<string, RouteWindow>();
  private windowStartedAt: number;

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly random: () => number = Math.random,
  ) {
    this.windowStartedAt = now();
  }

  record(route: string, statusCode: number, elapsedMilliseconds: number): void {
    let window = this.routes.get(route);
    if (window === undefined) {
      window = {
        authenticationFailures: 0,
        classes: [0, 0, 0, 0],
        max: 0,
        rateLimited: 0,
        requests: 0,
        samples: [],
        unavailable: 0,
      };
      this.routes.set(route, window);
    }

    window.requests += 1;
    const classIndex = Math.floor(statusCode / 100) - 2;
    if (classIndex >= 0 && classIndex <= 3) {
      window.classes[classIndex] = (window.classes[classIndex] ?? 0) + 1;
    }
    if (statusCode === 401) {
      window.authenticationFailures += 1;
    } else if (statusCode === 429) {
      window.rateLimited += 1;
    } else if (statusCode === 503) {
      window.unavailable += 1;
    }

    const latency = Number.isFinite(elapsedMilliseconds) ? Math.max(0, elapsedMilliseconds) : 0;
    window.max = Math.max(window.max, latency);
    // Reservoir sampling keeps a uniform sample of every request in the window.
    if (window.samples.length < DEVICE_INGRESS_SUMMARY_LATENCY_SAMPLES) {
      window.samples.push(latency);
    } else {
      const slot = Math.floor(this.random() * window.requests);
      if (slot < DEVICE_INGRESS_SUMMARY_LATENCY_SAMPLES) {
        window.samples[slot] = latency;
      }
    }
  }

  /** Ends the current window and returns its figures; a new window starts. */
  take(): DeviceIngressWindow {
    const now = this.now();
    const windowSeconds = roundTenth(Math.max(0, now - this.windowStartedAt) / 1_000);
    const routes = [...this.routes]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([route, window]): DeviceIngressRouteSummary => {
        const ascending = [...window.samples].sort((left, right) => left - right);
        return {
          route,
          requests: window.requests,
          statusClasses: {
            "2xx": window.classes[0],
            "3xx": window.classes[1],
            "4xx": window.classes[2],
            "5xx": window.classes[3],
          },
          authenticationFailures: window.authenticationFailures,
          rateLimited: window.rateLimited,
          unavailable: window.unavailable,
          latencyMilliseconds: {
            max: roundTenth(window.max),
            p50: roundTenth(nearestRank(ascending, 0.5)),
            p95: roundTenth(nearestRank(ascending, 0.95)),
            p99: roundTenth(nearestRank(ascending, 0.99)),
          },
        };
      });

    this.routes = new Map();
    this.windowStartedAt = now;
    return { routes, windowSeconds };
  }
}

export interface DeviceIngressSummaryLogger {
  info(object: object, message: string): void;
}

export interface RuntimePoolStatistics {
  readonly idleCount: number;
  readonly totalCount: number;
  readonly waitingCount: number;
}

export interface DeviceAdmissionStatisticsSource {
  takeStatistics(): Readonly<{ active: number; peakWaiting: number; waiting: number }>;
}

export type DeviceIngressSummaryOptions = Readonly<{
  readonly admission: DeviceAdmissionStatisticsSource;
  readonly intervalMilliseconds?: number;
  readonly logger: DeviceIngressSummaryLogger;
  readonly pool: RuntimePoolStatistics;
  readonly summary: DeviceIngressSummary;
}>;

export interface DeviceIngressSummaries {
  /** Stops the timer and logs the last, partial window once. */
  stop(): void;
}

/** Starts a fresh window, then logs one summary per interval until stopped. */
export function startDeviceIngressSummaries(
  options: DeviceIngressSummaryOptions,
): DeviceIngressSummaries {
  const emit = (): void => {
    const window = options.summary.take();
    const admission = options.admission.takeStatistics();
    options.logger.info(
      {
        event: DEVICE_INGRESS_SUMMARY_EVENT,
        windowSeconds: window.windowSeconds,
        routes: window.routes,
        pool: {
          total: options.pool.totalCount,
          idle: options.pool.idleCount,
          waiting: options.pool.waitingCount,
        },
        admission: {
          active: admission.active,
          waiting: admission.waiting,
          peakWaiting: admission.peakWaiting,
        },
      },
      "device ingress summary",
    );
  };

  options.summary.take();
  options.admission.takeStatistics();
  const timer = setInterval(
    emit,
    options.intervalMilliseconds ?? DEVICE_INGRESS_SUMMARY_INTERVAL_MILLISECONDS,
  );
  timer.unref();
  let stopped = false;

  return {
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      clearInterval(timer);
      emit();
    },
  };
}
