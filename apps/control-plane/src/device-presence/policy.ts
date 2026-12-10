export const DEVICE_PRESENCE_FRESHNESS_MILLISECONDS = 5 * 60 * 1_000;

export type DevicePresenceStatus = "offline" | "online" | "unknown";

export function projectDevicePresenceStatus(
  lastHeartbeatReceivedAt: Date | null,
  evaluatedAt: Date,
): DevicePresenceStatus {
  if (lastHeartbeatReceivedAt === null) {
    return "unknown";
  }

  const freshnessCutoff = evaluatedAt.getTime() - DEVICE_PRESENCE_FRESHNESS_MILLISECONDS;
  return lastHeartbeatReceivedAt.getTime() >= freshnessCutoff ? "online" : "offline";
}

/**
 * ADR-009: why a device without fresh evidence is `unknown`
 * rather than `offline`. The control plane itself may be why no receipt
 * arrived: it started within the freshness window, or refused device traffic
 * (`503`) within it, for capacity or for want of a database connection.
 */
export type DevicePresenceStatusReason = "control-plane-refused-traffic" | "control-plane-started";

export interface ControlPlaneConditionReader {
  degradation(evaluatedAt: Date): DevicePresenceStatusReason | undefined;
}

export interface DevicePresenceProjection {
  readonly status: DevicePresenceStatus;
  readonly statusReason: DevicePresenceStatusReason | null;
}

export function projectDevicePresence(
  lastHeartbeatReceivedAt: Date | null,
  evaluatedAt: Date,
  degradation: DevicePresenceStatusReason | undefined,
): DevicePresenceProjection {
  const status = projectDevicePresenceStatus(lastHeartbeatReceivedAt, evaluatedAt);
  if (status === "offline" && degradation !== undefined) {
    return { status: "unknown", statusReason: degradation };
  }
  return { status, statusReason: null };
}

/**
 * This instance's own record of when it started and when it last refused
 * device traffic. It lives in memory, like the ingress limits.
 */
export class ControlPlaneCondition implements ControlPlaneConditionReader {
  private lastRefusedTrafficAt: number | undefined;
  private readonly startedAt: number;

  constructor(startedAt: Date) {
    this.startedAt = startedAt.getTime();
  }

  recordRefusedTraffic(at: Date = new Date()): void {
    const time = at.getTime();
    if (this.lastRefusedTrafficAt === undefined || time > this.lastRefusedTrafficAt) {
      this.lastRefusedTrafficAt = time;
    }
  }

  degradation(evaluatedAt: Date): DevicePresenceStatusReason | undefined {
    const cutoff = evaluatedAt.getTime() - DEVICE_PRESENCE_FRESHNESS_MILLISECONDS;
    if (this.lastRefusedTrafficAt !== undefined && this.lastRefusedTrafficAt >= cutoff) {
      return "control-plane-refused-traffic";
    }
    if (this.startedAt >= cutoff) {
      return "control-plane-started";
    }
    return undefined;
  }
}
