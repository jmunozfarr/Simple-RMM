import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createAdmittedTransactionRunner,
  createDeviceIngressAdmission,
  DeviceIngressUnavailableError,
  isDeviceIngressUnavailable,
} from "../../src/device-ingress/admission.js";
import type { TransactionRunner } from "../../src/device-registration/transaction-runner.js";

const options = { maximumActive: 2, maximumWaiting: 2, waitMilliseconds: 2_000 };

async function settled(promise: Promise<unknown>): Promise<"pending" | "fulfilled" | "rejected"> {
  let state: "pending" | "fulfilled" | "rejected" = "pending";
  promise.then(
    () => {
      state = "fulfilled";
    },
    () => {
      state = "rejected";
    },
  );
  await Promise.resolve();
  await Promise.resolve();
  return state;
}

describe("device ingress admission", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("admits up to the active limit at once", async () => {
    const admission = createDeviceIngressAdmission(options);
    await expect(admission.acquire()).resolves.toBeTypeOf("function");
    await expect(admission.acquire()).resolves.toBeTypeOf("function");
    expect(await settled(admission.acquire())).toBe("pending");
  });

  it("hands a released slot to the oldest waiter", async () => {
    const admission = createDeviceIngressAdmission(options);
    const release = await admission.acquire();
    await admission.acquire();
    const first = admission.acquire();
    const second = admission.acquire();

    release();
    expect(await settled(first)).toBe("fulfilled");
    expect(await settled(second)).toBe("pending");
  });

  it("refuses a waiter after the wait bound, and only then", async () => {
    const admission = createDeviceIngressAdmission(options);
    await admission.acquire();
    await admission.acquire();
    const waiting = admission.acquire();
    const outcome = waiting.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(await settled(waiting)).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBeInstanceOf(DeviceIngressUnavailableError);
  });

  it("refuses at once when the wait queue is full", async () => {
    const admission = createDeviceIngressAdmission(options);
    await admission.acquire();
    await admission.acquire();
    void admission.acquire().catch(() => undefined);
    void admission.acquire().catch(() => undefined);

    await expect(admission.acquire()).rejects.toBeInstanceOf(DeviceIngressUnavailableError);
  });

  it("does not give a timed-out waiter's place to anyone twice", async () => {
    const admission = createDeviceIngressAdmission({ ...options, maximumActive: 1 });
    const release = await admission.acquire();
    const expired = admission.acquire().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await expired).toBeInstanceOf(DeviceIngressUnavailableError);

    const next = admission.acquire();
    release();
    const releaseNext = await next;
    expect(await settled(admission.acquire())).toBe("pending");
    releaseNext();
  });

  it("ignores a repeated release", async () => {
    const admission = createDeviceIngressAdmission({ ...options, maximumActive: 1 });
    const release = await admission.acquire();
    release();
    release();
    await admission.acquire();
    expect(await settled(admission.acquire())).toBe("pending");
  });

  it("rejects invalid options", () => {
    for (const invalid of [
      { ...options, maximumActive: 0 },
      { ...options, maximumWaiting: -1 },
      { ...options, waitMilliseconds: 1.5 },
    ]) {
      expect(() => createDeviceIngressAdmission(invalid)).toThrow(
        "device ingress admission options are invalid",
      );
    }
  });
});

describe("admitted transaction runner", () => {
  it("releases the slot when the transaction succeeds or fails", async () => {
    const admission = createDeviceIngressAdmission({
      maximumActive: 1,
      maximumWaiting: 0,
      waitMilliseconds: 0,
    });
    const runner: TransactionRunner = {
      run: (operation) => operation({} as never),
    };
    const admitted = createAdmittedTransactionRunner(runner, admission);

    await expect(admitted.run(() => Promise.resolve("done"))).resolves.toBe("done");
    await expect(admitted.run(() => Promise.reject(new Error("failed")))).rejects.toThrow("failed");
    await expect(admitted.run(() => Promise.resolve("again"))).resolves.toBe("again");
  });

  it("never starts the transaction when admission is refused", async () => {
    const admission = createDeviceIngressAdmission({
      maximumActive: 1,
      maximumWaiting: 0,
      waitMilliseconds: 0,
    });
    let started = false;
    const runner: TransactionRunner = {
      run: (operation) => {
        started = true;
        return operation({} as never);
      },
    };
    const admitted = createAdmittedTransactionRunner(runner, admission);
    await admission.acquire();

    await expect(admitted.run(() => Promise.resolve(undefined))).rejects.toBeInstanceOf(
      DeviceIngressUnavailableError,
    );
    expect(started).toBe(false);
  });

  it("refuses a transaction that cannot start, and releases its slot", async () => {
    const admission = createDeviceIngressAdmission({
      maximumActive: 1,
      maximumWaiting: 0,
      waitMilliseconds: 0,
    });
    const failure = new Error("no connection");
    let reachable = false;
    const runner: TransactionRunner = {
      run: (operation) => (reachable ? operation({} as never) : Promise.reject(failure)),
    };
    const admitted = createAdmittedTransactionRunner(runner, admission);

    const refusal: unknown = await admitted
      .run(() => Promise.resolve("done"))
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(DeviceIngressUnavailableError);
    expect((refusal as Error).cause).toBe(failure);

    reachable = true;
    await expect(admitted.run(() => Promise.resolve("done"))).resolves.toBe("done");
  });

  // A refusal says that nothing changed, and a lost COMMIT may have taken effect.
  it("does not refuse a transaction that fails once it has started", async () => {
    const failure = new Error("connection lost during COMMIT");
    const runner: TransactionRunner = {
      run: async (operation) => {
        await operation({} as never);
        throw failure;
      },
    };
    const admitted = createAdmittedTransactionRunner(runner, createDeviceIngressAdmission());

    await expect(admitted.run(() => Promise.resolve("done"))).rejects.toBe(failure);
    expect(isDeviceIngressUnavailable(failure)).toBe(false);
  });
});

describe("device ingress unavailability", () => {
  it("covers a refused transaction and a statement cancelled by statement_timeout only", () => {
    expect(isDeviceIngressUnavailable(new DeviceIngressUnavailableError())).toBe(true);
    expect(
      isDeviceIngressUnavailable(Object.assign(new Error("canceled"), { code: "57014" })),
    ).toBe(true);
    for (const other of [
      new Error("boom"),
      Object.assign(new Error("deadlock"), { code: "40P01" }),
      undefined,
      "57014",
    ]) {
      expect(isDeviceIngressUnavailable(other)).toBe(false);
    }
  });
});

describe("device ingress admission statistics", () => {
  it("reports active and waiting requests, and the peak since the last statistics", async () => {
    const admission = createDeviceIngressAdmission({
      maximumActive: 1,
      maximumWaiting: 10,
      waitMilliseconds: 60_000,
    });
    expect(admission.takeStatistics()).toEqual({ active: 0, peakWaiting: 0, waiting: 0 });

    const release = await admission.acquire();
    const first = admission.acquire();
    const second = admission.acquire();
    const third = admission.acquire();
    expect(admission.takeStatistics()).toEqual({ active: 1, peakWaiting: 3, waiting: 3 });

    release();
    (await first)();
    expect(admission.takeStatistics()).toEqual({ active: 1, peakWaiting: 3, waiting: 1 });
    expect(admission.takeStatistics()).toEqual({ active: 1, peakWaiting: 1, waiting: 1 });

    (await second)();
    (await third)();
    expect(admission.takeStatistics()).toEqual({ active: 0, peakWaiting: 1, waiting: 0 });
  });
});
