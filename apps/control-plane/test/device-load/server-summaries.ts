/**
 * ADR-009: the device load harness reads the control plane's
 * `device-ingress-summary` log events and prints their figures next to the
 * client's, so server time can be told from TLS and client time. Each event
 * must have exactly the expected shape; only numbers and route patterns are
 * printed, never the log line itself.
 */
import { z } from "zod";

import { DEVICE_LOAD_ROUTE_PATHS } from "./measurements.js";

const EVENT_MARKER = '"event":"device-ingress-summary"';
const MAXIMUM_WINDOWS = 60;
const count = z.number().int().nonnegative().max(1_000_000_000);
const milliseconds = z.number().nonnegative().max(3_600_000);

const routeSummarySchema = z
  .object({
    route: z.string().regex(/^(\/v1\/device(\/(:id|[a-z]+))+|unmatched)$/u),
    requests: count,
    statusClasses: z.object({ "2xx": count, "3xx": count, "4xx": count, "5xx": count }).strict(),
    authenticationFailures: count,
    rateLimited: count,
    unavailable: count,
    latencyMilliseconds: z
      .object({ max: milliseconds, p50: milliseconds, p95: milliseconds, p99: milliseconds })
      .strict(),
  })
  .strict();

const summaryEventSchema = z
  .object({
    level: z.literal(30),
    time: z.number(),
    pid: z.number().int(),
    hostname: z.string().max(255),
    event: z.literal("device-ingress-summary"),
    windowSeconds: z.number().nonnegative().max(86_400),
    routes: z.array(routeSummarySchema).max(32),
    pool: z.object({ total: count, idle: count, waiting: count }).strict(),
    admission: z.object({ active: count, waiting: count, peakWaiting: count }).strict(),
    msg: z.literal("device ingress summary"),
  })
  .strict();

export type ServerSummaryEvent = z.infer<typeof summaryEventSchema>;

/**
 * The summary events in Compose log output, in order. Lines without the
 * event marker are ignored; a marked line that is not exactly a summary
 * event makes the whole input invalid.
 */
export function parseServerSummaries(logs: string): readonly ServerSummaryEvent[] | undefined {
  const events: ServerSummaryEvent[] = [];
  for (const line of logs.split("\n")) {
    if (!line.includes(EVENT_MARKER)) {
      continue;
    }
    const start = line.indexOf("{");
    if (start < 0) {
      return undefined;
    }
    let value: unknown;
    try {
      value = JSON.parse(line.slice(start));
    } catch {
      return undefined;
    }
    const parsed = summaryEventSchema.safeParse(value);
    if (!parsed.success || events.length >= MAXIMUM_WINDOWS) {
      return undefined;
    }
    events.push(parsed.data);
  }
  return events.length === 0 ? undefined : events;
}

function tenth(value: number): string {
  return value.toFixed(1);
}

/**
 * One line per window, one per route in it, and the total of accepted
 * heartbeats the server answered, which the harness compares with the
 * client's count.
 */
export function formatServerSummaries(events: readonly ServerSummaryEvent[]): readonly string[] {
  const lines: string[] = [];
  let heartbeats = 0;
  events.forEach((event, index) => {
    const window = String(index + 1);
    lines.push(
      [
        `server window ${window}:`,
        `seconds=${tenth(event.windowSeconds)}`,
        `pool total=${String(event.pool.total)}`,
        `idle=${String(event.pool.idle)}`,
        `waiting=${String(event.pool.waiting)}`,
        `admission active=${String(event.admission.active)}`,
        `waiting=${String(event.admission.waiting)}`,
        `peak-waiting=${String(event.admission.peakWaiting)}`,
      ].join(" "),
    );
    for (const route of event.routes) {
      if (route.route === DEVICE_LOAD_ROUTE_PATHS.heartbeat) {
        heartbeats += route.statusClasses["2xx"];
      }
      const latency = route.latencyMilliseconds;
      lines.push(
        [
          `server window ${window} ${route.route}:`,
          `requests=${String(route.requests)}`,
          `2xx=${String(route.statusClasses["2xx"])}`,
          `3xx=${String(route.statusClasses["3xx"])}`,
          `4xx=${String(route.statusClasses["4xx"])}`,
          `5xx=${String(route.statusClasses["5xx"])}`,
          `401=${String(route.authenticationFailures)}`,
          `429=${String(route.rateLimited)}`,
          `503=${String(route.unavailable)}`,
          `latency-ms p50=${tenth(latency.p50)}`,
          `p95=${tenth(latency.p95)}`,
          `p99=${tenth(latency.p99)}`,
          `max=${tenth(latency.max)}`,
        ].join(" "),
      );
    }
  });
  lines.push(`server totals: windows=${String(events.length)} heartbeat-2xx=${String(heartbeats)}`);
  return lines;
}
