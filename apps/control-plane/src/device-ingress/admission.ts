import type { FastifyBaseLogger, FastifyReply } from "fastify";

import type { TransactionRunner } from "../device-registration/transaction-runner.js";
import { describeFailure } from "../http/operator-failures.js";

/**
 * ADR-009: device transactions wait a bounded time for one of a
 * fixed number of slots, below the runtime pool's size so that operator
 * requests keep connections free. A request that cannot be admitted is
 * refused before any database work, so it changes nothing.
 */
export const DEVICE_INGRESS_MAXIMUM_ACTIVE = 8;
export const DEVICE_INGRESS_MAXIMUM_WAITING = 2_000;
export const DEVICE_INGRESS_WAIT_MILLISECONDS = 2_000;
export const DEVICE_INGRESS_RETRY_AFTER_SECONDS = 5;

/** PostgreSQL `query_canceled`, raised when `statement_timeout` expires. */
const STATEMENT_TIMEOUT_SQLSTATE = "57014";

/** Nothing has changed. The cause, if any, is why the transaction could not start. */
export class DeviceIngressUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super("device ingress unavailable", options);
    this.name = "DeviceIngressUnavailableError";
  }
}

export type DeviceIngressAdmissionStatistics = Readonly<{
  readonly active: number;
  /** The most requests waiting at once since the previous statistics. */
  readonly peakWaiting: number;
  readonly waiting: number;
}>;

export interface DeviceIngressAdmission {
  /** Resolves with a release function, or rejects with DeviceIngressUnavailableError. */
  acquire(): Promise<() => void>;
  /** The current figures; the peak then restarts from the current waiting count. */
  takeStatistics(): DeviceIngressAdmissionStatistics;
}

export type DeviceIngressAdmissionOptions = Readonly<{
  readonly maximumActive: number;
  readonly maximumWaiting: number;
  readonly waitMilliseconds: number;
}>;

type Waiter = {
  readonly grant: () => void;
  readonly timer: NodeJS.Timeout;
};

export function createDeviceIngressAdmission(
  options: DeviceIngressAdmissionOptions = {
    maximumActive: DEVICE_INGRESS_MAXIMUM_ACTIVE,
    maximumWaiting: DEVICE_INGRESS_MAXIMUM_WAITING,
    waitMilliseconds: DEVICE_INGRESS_WAIT_MILLISECONDS,
  },
): DeviceIngressAdmission {
  if (
    !Number.isSafeInteger(options.maximumActive) ||
    options.maximumActive < 1 ||
    !Number.isSafeInteger(options.maximumWaiting) ||
    options.maximumWaiting < 0 ||
    !Number.isSafeInteger(options.waitMilliseconds) ||
    options.waitMilliseconds < 0
  ) {
    throw new Error("device ingress admission options are invalid");
  }

  let active = 0;
  let peakWaiting = 0;
  const waiters: Waiter[] = [];

  const releaseSlot = (): void => {
    const next = waiters.shift();
    if (next === undefined) {
      active -= 1;
      return;
    }
    // The slot passes straight to the oldest waiter.
    clearTimeout(next.timer);
    next.grant();
  };

  const releaseOnce = (): (() => void) => {
    let released = false;
    return () => {
      if (!released) {
        released = true;
        releaseSlot();
      }
    };
  };

  return {
    acquire(): Promise<() => void> {
      if (active < options.maximumActive) {
        active += 1;
        return Promise.resolve(releaseOnce());
      }
      if (waiters.length >= options.maximumWaiting) {
        return Promise.reject(new DeviceIngressUnavailableError());
      }

      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          grant: () => resolve(releaseOnce()),
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) {
              waiters.splice(index, 1);
            }
            reject(new DeviceIngressUnavailableError());
          }, options.waitMilliseconds),
        };
        waiters.push(waiter);
        peakWaiting = Math.max(peakWaiting, waiters.length);
      });
    },
    takeStatistics(): DeviceIngressAdmissionStatistics {
      const statistics = { active, peakWaiting, waiting: waiters.length };
      peakWaiting = waiters.length;
      return statistics;
    },
  };
}

/**
 * A transaction runner whose transactions first pass device ingress admission.
 * One that then gets no working connection is refused too, whatever the reason:
 * PostgreSQL cannot be reached, or other work holds every connection.
 */
export function createAdmittedTransactionRunner(
  runner: TransactionRunner,
  admission: DeviceIngressAdmission,
): TransactionRunner {
  return {
    async run(operation) {
      const release = await admission.acquire();
      let started = false;
      try {
        return await runner.run((client) => {
          started = true;
          return operation(client);
        });
      } catch (error) {
        if (!started) {
          throw new DeviceIngressUnavailableError({ cause: error });
        }
        throw error;
      } finally {
        release();
      }
    },
  };
}

/**
 * A transaction that was not admitted or could not start, or a statement
 * cancelled by `statement_timeout` and rolled back.
 */
export function isDeviceIngressUnavailable(error: unknown): boolean {
  if (error instanceof DeviceIngressUnavailableError) {
    return true;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === STATEMENT_TIMEOUT_SQLSTATE
  );
}

/**
 * The same generic answer whatever the request carried. The log also says what
 * failed in the database, if anything did.
 */
export function sendDeviceIngressUnavailable(
  reply: FastifyReply,
  logger: FastifyBaseLogger,
  error: unknown,
): FastifyReply {
  const failure = error instanceof DeviceIngressUnavailableError ? error.cause : error;
  logger.warn(
    {
      event: "device-ingress-unavailable",
      ...(failure === undefined ? {} : describeFailure(failure)),
    },
    "device ingress unavailable",
  );
  return reply
    .code(503)
    .header("Retry-After", String(DEVICE_INGRESS_RETRY_AFTER_SECONDS))
    .send({ error: "service unavailable" });
}
