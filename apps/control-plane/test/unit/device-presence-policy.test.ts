import { describe, expect, it } from "vitest";

import {
  ControlPlaneCondition,
  DEVICE_PRESENCE_FRESHNESS_MILLISECONDS,
  projectDevicePresence,
  projectDevicePresenceStatus,
} from "../../src/device-presence/policy.js";

describe("device presence freshness policy", () => {
  const evaluatedAt = new Date("2026-08-05T12:00:00.000Z");

  it("classifies a device without authenticated receipt evidence as unknown", () => {
    expect(projectDevicePresenceStatus(null, evaluatedAt)).toBe("unknown");
  });

  it("classifies a receipt exactly at the inclusive five-minute cutoff as online", () => {
    const lastHeartbeatReceivedAt = new Date(
      evaluatedAt.getTime() - DEVICE_PRESENCE_FRESHNESS_MILLISECONDS,
    );

    expect(projectDevicePresenceStatus(lastHeartbeatReceivedAt, evaluatedAt)).toBe("online");
  });

  it("classifies a receipt one millisecond older than the cutoff as offline", () => {
    const lastHeartbeatReceivedAt = new Date(
      evaluatedAt.getTime() - DEVICE_PRESENCE_FRESHNESS_MILLISECONDS - 1,
    );

    expect(projectDevicePresenceStatus(lastHeartbeatReceivedAt, evaluatedAt)).toBe("offline");
  });

  it("classifies newer server receipt evidence as online", () => {
    const lastHeartbeatReceivedAt = new Date(evaluatedAt.getTime() + 1);

    expect(projectDevicePresenceStatus(lastHeartbeatReceivedAt, evaluatedAt)).toBe("online");
  });
});

describe("device presence while the control plane is degraded", () => {
  const evaluatedAt = new Date("2026-08-05T12:00:00.000Z");
  const at = (offset: number) => new Date(evaluatedAt.getTime() + offset);
  const stale = at(-DEVICE_PRESENCE_FRESHNESS_MILLISECONDS - 1);

  it("reports a stale device unknown with the reason, and changes nothing else", () => {
    expect(projectDevicePresence(stale, evaluatedAt, "control-plane-started")).toEqual({
      status: "unknown",
      statusReason: "control-plane-started",
    });
    expect(projectDevicePresence(stale, evaluatedAt, undefined)).toEqual({
      status: "offline",
      statusReason: null,
    });
    expect(
      projectDevicePresence(evaluatedAt, evaluatedAt, "control-plane-refused-traffic"),
    ).toEqual({ status: "online", statusReason: null });
    expect(projectDevicePresence(null, evaluatedAt, "control-plane-refused-traffic")).toEqual({
      status: "unknown",
      statusReason: null,
    });
  });

  it("is degraded for five minutes, inclusive, after the instance starts", () => {
    const condition = new ControlPlaneCondition(at(-DEVICE_PRESENCE_FRESHNESS_MILLISECONDS));
    expect(condition.degradation(evaluatedAt)).toBe("control-plane-started");
    expect(condition.degradation(at(1))).toBeUndefined();
  });

  it("is degraded for five minutes, inclusive, after the last refused device traffic", () => {
    const condition = new ControlPlaneCondition(at(-3_600_000));
    expect(condition.degradation(evaluatedAt)).toBeUndefined();

    condition.recordRefusedTraffic(at(-DEVICE_PRESENCE_FRESHNESS_MILLISECONDS));
    condition.recordRefusedTraffic(at(-3_600_000));
    expect(condition.degradation(evaluatedAt)).toBe("control-plane-refused-traffic");
    expect(condition.degradation(at(1))).toBeUndefined();
  });

  it("names a recent refusal over a recent start", () => {
    const condition = new ControlPlaneCondition(evaluatedAt);
    condition.recordRefusedTraffic(evaluatedAt);
    expect(condition.degradation(evaluatedAt)).toBe("control-plane-refused-traffic");
  });
});
