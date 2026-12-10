import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import {
  cycleDelay,
  DEVICE_CYCLE_MILLISECONDS,
  DeviceBackoff,
  initialDelay,
  isRetryableStatus,
  parseRetryAfter,
  type Random,
} from "./device-retry.js";
import {
  createDeviceExecutor,
  MemoryExecutionJournal,
  type DeliveredJob,
  type DeviceJobClient,
  type OutcomeAnswer,
  type SimulatedAdapter,
  type StartDecision,
} from "./device-executor.js";

import {
  DEVICE_SIMULATOR_CA_CERTIFICATE_PATH,
  DEVICE_SIMULATOR_HOSTNAME,
  DEVICE_SIMULATOR_PORT,
} from "../src/device-heartbeat/simulator.js";

// Development device simulator (ADR-011). It reads registration or recovery
// material from standard input, enrolls over HTTPS (ADR-003) and then sends
// heartbeats. The device credential exists only in this process's memory: no
// credential file is written, so every run needs fresh material.

export const DEVICE_ENROLLMENT_REQUEST_PATH = "/v1/device/enrollment";
export const DEVICE_HEARTBEAT_REQUEST_PATH = "/v1/device/heartbeat";
export const DEVICE_JOB_POLL_REQUEST_PATH = "/v1/device/jobs/poll";
const CA_CERTIFICATE_MAXIMUM_BYTES = 1024 * 1024;
const MATERIAL_INPUT_MAXIMUM_BYTES = 1024;
const RESPONSE_MAXIMUM_BYTES = 4096;
const REQUEST_TIMEOUT_MILLISECONDS = 10_000;
const ENROLLMENT_ATTEMPTS = 6;

export class DeviceSimulatorError extends Error {}

/** A request the device may retry later (ADR-009 retry contract), or must not. */
export class DeviceRequestFailure extends DeviceSimulatorError {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMilliseconds?: number,
  ) {
    super(message);
  }
}

const materialFormatMessage =
  'registration material must be the JSON object the issuance route returns: {"materialSecret":"...","materialSelector":"..."}';

const registrationMaterialSchema = z
  .object({
    materialSecret: z.string().regex(/^[A-Za-z0-9_-]{43,171}$/u),
    materialSelector: z.string().uuid(),
  })
  .strict();

const enrollmentResponseSchema = z
  .object({ credentialId: z.string().uuid(), deviceId: z.string().uuid() })
  .strict();

export type RegistrationMaterial = z.infer<typeof registrationMaterialSchema>;

const deliveredJobsSchema = z
  .object({
    jobs: z
      .array(
        z
          .object({
            expiresAt: z.string(),
            jobId: z.string().uuid(),
            operationKey: z.string().min(1).max(128),
            operationRevision: z.number().int().positive(),
            resultContract: z
              .object({
                key: z.string().min(1).max(128),
                revision: z.number().int().positive(),
              })
              .strict(),
            runbookId: z.string().uuid(),
            runbookVersion: z.number().int().positive(),
          })
          .strict(),
      )
      .max(10),
  })
  .strict();

const startDecisionSchema = z.union([
  z.object({ decision: z.literal("start") }).strict(),
  z.object({ decision: z.literal("reject"), reason: z.string().min(1).max(64) }).strict(),
]);

export interface DeviceClientOptions {
  /** TCP address to connect to. TLS always verifies the control-plane name. */
  readonly address?: string;
  readonly caCertificate: Buffer;
  readonly port?: number;
}

export interface EnrolledDevice {
  /** `<credential id>.<secret>`. It is never printed or written anywhere. */
  readonly credential: string;
  readonly credentialId: string;
  readonly deviceId: string;
}

// `failed` is retried with backoff; `refused` (400, 404, 409) waits for the next
// cycle; `rejected` (401) means the credential is unusable.
export type HeartbeatOutcome = "accepted" | "failed" | "refused" | "rejected";

export interface HeartbeatResult {
  readonly outcome: HeartbeatOutcome;
  readonly retryAfterMilliseconds?: number;
}

interface DeviceResponse {
  readonly body: string;
  readonly retryAfterMilliseconds?: number;
  readonly statusCode: number;
}

export function readRegistrationMaterialInput(input: NodeJS.ReadableStream): Promise<string> {
  // The first line, or everything before end of input, so both a pasted line
  // and a piped issuance response work.
  return new Promise((resolve, reject) => {
    let received = "";
    const finish = (error?: Error): void => {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      input.pause();
      if (error === undefined) {
        resolve(received.split("\n", 1)[0]?.trim() ?? "");
      } else {
        reject(error);
      }
    };
    const onData = (chunk: Buffer | string): void => {
      received += chunk.toString();
      if (Buffer.byteLength(received) > MATERIAL_INPUT_MAXIMUM_BYTES) {
        finish(new DeviceSimulatorError(materialFormatMessage));
      } else if (received.includes("\n")) {
        finish();
      }
    };
    const onEnd = (): void => {
      finish();
    };
    const onError = (): void => {
      finish(new DeviceSimulatorError("standard input could not be read"));
    };

    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onError);
  });
}

export function parseRegistrationMaterial(input: string): RegistrationMaterial {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    throw new DeviceSimulatorError(materialFormatMessage);
  }

  const parsed = registrationMaterialSchema.safeParse(value);
  if (!parsed.success) {
    throw new DeviceSimulatorError(materialFormatMessage);
  }
  return parsed.data;
}

function sendRequest(
  options: DeviceClientOptions,
  path: string,
  headers: Readonly<Record<string, string>>,
  body?: string,
): Promise<DeviceResponse> {
  const requestOptions: RequestOptions = {
    agent: false,
    ca: options.caCertificate,
    headers,
    hostname: options.address ?? DEVICE_SIMULATOR_HOSTNAME,
    method: "POST",
    path,
    port: options.port ?? DEVICE_SIMULATOR_PORT,
    rejectUnauthorized: true,
    servername: DEVICE_SIMULATOR_HOSTNAME,
    timeout: REQUEST_TIMEOUT_MILLISECONDS,
  };

  return new Promise((resolve, reject) => {
    const request = httpsRequest(requestOptions, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > RESPONSE_MAXIMUM_BYTES) {
          request.destroy(new Error("the response is too large"));
          return;
        }
        chunks.push(chunk);
      });
      response.once("error", reject);
      response.once("end", () => {
        const retryAfterMilliseconds = parseRetryAfter(response.headers["retry-after"]);
        resolve({
          body: Buffer.concat(chunks).toString("utf8"),
          ...(retryAfterMilliseconds === undefined ? {} : { retryAfterMilliseconds }),
          statusCode: response.statusCode ?? 0,
        });
      });
    });
    request.once("timeout", () => {
      request.destroy(new Error("the request timed out"));
    });
    request.once("error", reject);
    request.end(body);
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function enrollDevice(
  options: DeviceClientOptions,
  material: RegistrationMaterial,
  wait: (milliseconds: number) => Promise<unknown> = (milliseconds) => sleep(milliseconds),
  backoff: DeviceBackoff = new DeviceBackoff(),
): Promise<EnrolledDevice> {
  // One attempt identifier and credential secret for every retry, so a retry
  // after a lost response retrieves the same enrollment instead of failing.
  const enrollmentAttemptId = randomBytes(16).toString("base64url");
  const deviceCredentialSecret = randomBytes(32).toString("base64url");
  const body = JSON.stringify({ deviceCredentialSecret, enrollmentAttemptId });
  const headers = {
    Authorization: `Bearer ${material.materialSelector}.${material.materialSecret}`,
    "Content-Length": String(Buffer.byteLength(body)),
    "Content-Type": "application/json",
  };

  for (let attempt = 1; ; attempt += 1) {
    let response: DeviceResponse | undefined;
    try {
      response = await sendRequest(options, DEVICE_ENROLLMENT_REQUEST_PATH, headers, body);
    } catch {
      response = undefined;
    }

    if (response?.statusCode === 200 || response?.statusCode === 201) {
      const parsed = enrollmentResponseSchema.safeParse(parseJson(response.body));
      if (!parsed.success) {
        throw new DeviceSimulatorError(
          "the control plane returned an unexpected enrollment response",
        );
      }
      return {
        credential: `${parsed.data.credentialId}.${deviceCredentialSecret}`,
        credentialId: parsed.data.credentialId,
        deviceId: parsed.data.deviceId,
      };
    }
    if (response?.statusCode === 401) {
      throw new DeviceSimulatorError(
        "the control plane rejected the registration material: it is unknown, expired or already used",
      );
    }
    if (response !== undefined && !isRetryableStatus(response.statusCode)) {
      throw new DeviceSimulatorError(`enrollment failed with HTTP ${response.statusCode}`);
    }
    if (attempt >= ENROLLMENT_ATTEMPTS) {
      throw new DeviceSimulatorError(
        "enrollment failed: the control plane is unreachable, unavailable or not trusted",
      );
    }
    await wait(backoff.next(response?.retryAfterMilliseconds));
  }
}

export async function sendHeartbeat(
  options: DeviceClientOptions,
  device: EnrolledDevice,
): Promise<HeartbeatResult> {
  let response: DeviceResponse;
  try {
    response = await sendRequest(options, DEVICE_HEARTBEAT_REQUEST_PATH, {
      Authorization: `Bearer ${device.credential}`,
      "Content-Length": "0",
    });
  } catch {
    return { outcome: "failed" };
  }
  if (response.statusCode === 204) {
    return { outcome: "accepted" };
  }
  if (response.statusCode === 401) {
    return { outcome: "rejected" };
  }
  if (!isRetryableStatus(response.statusCode)) {
    return { outcome: "refused" };
  }
  return response.retryAfterMilliseconds === undefined
    ? { outcome: "failed" }
    : { outcome: "failed", retryAfterMilliseconds: response.retryAfterMilliseconds };
}

function requestFailure(operation: string, response: DeviceResponse): DeviceRequestFailure {
  return new DeviceRequestFailure(
    `${operation} failed with HTTP ${response.statusCode}`,
    isRetryableStatus(response.statusCode),
    response.retryAfterMilliseconds,
  );
}

/**
 * The device side of the ADR-005 job routes, authenticated with the in-memory
 * credential. Job identifiers come only from validated poll responses.
 */
export function createDeviceJobClient(
  options: DeviceClientOptions,
  device: EnrolledDevice,
): DeviceJobClient {
  const authorization = `Bearer ${device.credential}`;
  // A network error or timeout is always retryable.
  const send = async (
    path: string,
    headers: Readonly<Record<string, string>>,
    body?: string,
  ): Promise<DeviceResponse> => {
    try {
      return await sendRequest(options, path, headers, body);
    } catch {
      throw new DeviceRequestFailure("the control plane is unreachable", true);
    }
  };
  const post = (path: string, body: unknown) => {
    const text = JSON.stringify(body);
    return send(
      path,
      {
        Authorization: authorization,
        "Content-Length": String(Buffer.byteLength(text)),
        "Content-Type": "application/json",
      },
      text,
    );
  };

  return {
    async poll(): Promise<readonly DeliveredJob[]> {
      const response = await send(DEVICE_JOB_POLL_REQUEST_PATH, {
        Authorization: authorization,
        "Content-Length": "0",
      });
      const parsed = deliveredJobsSchema.safeParse(parseJson(response.body));
      if (response.statusCode !== 200 || !parsed.success) {
        throw requestFailure("job poll", response);
      }
      return parsed.data.jobs.map(({ jobId, operationKey, operationRevision, resultContract }) => ({
        jobId,
        operationKey,
        operationRevision,
        resultContract,
      }));
    },
    async start(jobId, executionAttemptId): Promise<StartDecision> {
      const response = await post(`/v1/device/jobs/${jobId}/start`, { executionAttemptId });
      const parsed = startDecisionSchema.safeParse(parseJson(response.body));
      if (response.statusCode !== 200 || !parsed.success) {
        throw requestFailure("job start", response);
      }
      return parsed.data;
    },
    async reportOutcome(jobId, report): Promise<OutcomeAnswer> {
      const response = await post(`/v1/device/jobs/${jobId}/outcome`, report);
      // A 400 for a report with a result means the control plane refused the
      // result and recorded nothing (ADR-005).
      if (response.statusCode === 400 && "result" in report) {
        return "result-refused";
      }
      // 409 and 404 are final too: the control plane already holds the
      // authoritative state, so the device must not retry.
      if (![200, 404, 409].includes(response.statusCode)) {
        throw requestFailure("job outcome report", response);
      }
      return "final";
    },
  };
}

/**
 * The wait before the next cycle: the regular cadence after a cycle with no
 * retryable failure, which resets the backoff, and otherwise the backoff,
 * honouring the longest `Retry-After` seen in the cycle.
 */
export function nextCycleDelay(
  backoff: DeviceBackoff,
  heartbeat: HeartbeatResult,
  cycleFailure: unknown,
  random: Random = Math.random,
): number {
  const jobRetry =
    cycleFailure instanceof DeviceRequestFailure && cycleFailure.retryable
      ? cycleFailure
      : undefined;
  if (heartbeat.outcome !== "failed" && jobRetry === undefined) {
    backoff.reset();
    return cycleDelay(random);
  }
  const retryAfter = Math.max(
    heartbeat.retryAfterMilliseconds ?? 0,
    jobRetry?.retryAfterMilliseconds ?? 0,
  );
  return backoff.next(retryAfter === 0 ? undefined : retryAfter);
}

/** The only operation the simulator runs: the synthetic development runbooks (ADR-005). */
export function createDevelopmentAdapter(log: (text: string) => void): SimulatedAdapter {
  return {
    operationKey: "development-simulated-operation",
    operationRevision: 1,
    resultContract: { key: "development-simulated-result", revision: 1 },
    run: (jobId) => {
      const startedAt = Date.now();
      log(`${new Date().toISOString()} job ${jobId} running simulated maintenance`);
      return Promise.resolve({
        data: { durationMilliseconds: Date.now() - startedAt, simulatedEffect: "recorded" },
        outcome: "succeeded",
      });
    },
  };
}

export function readCaCertificate(): Buffer {
  const certificate = readFileSync(DEVICE_SIMULATOR_CA_CERTIFICATE_PATH);
  if (certificate.byteLength < 1 || certificate.byteLength > CA_CERTIFICATE_MAXIMUM_BYTES) {
    throw new DeviceSimulatorError("the control-plane CA certificate is unavailable");
  }
  return certificate;
}

async function runAsMainModule(): Promise<void> {
  const write = (text: string): void => {
    process.stdout.write(`${text}\n`);
  };
  const stop = new AbortController();

  try {
    const material = parseRegistrationMaterial(await readRegistrationMaterialInput(process.stdin));
    process.once("SIGINT", () => stop.abort());
    process.once("SIGTERM", () => stop.abort());

    const options = { caCertificate: readCaCertificate() };
    const device = await enrollDevice(options, material, (milliseconds) =>
      sleep(milliseconds, undefined, { signal: stop.signal }),
    );
    write(`enrolled device ${device.deviceId} with credential ${device.credentialId}`);
    write(
      `sending a heartbeat and checking for jobs about every ${DEVICE_CYCLE_MILLISECONDS / 1000} seconds; press Ctrl+C to stop`,
    );
    const executor = createDeviceExecutor({
      adapters: [createDevelopmentAdapter(write)],
      client: createDeviceJobClient(options, device),
      journal: new MemoryExecutionJournal(),
      newAttemptId: () => randomBytes(16).toString("base64url"),
      onResult: (jobId, result, detail) => {
        write(
          `${new Date().toISOString()} job ${jobId} ${result}${detail === undefined ? "" : ` (${detail})`}`,
        );
      },
    });

    const backoff = new DeviceBackoff();
    const firstDelay = initialDelay();
    write(`first heartbeat in ${Math.ceil(firstDelay / 1000)} seconds`);
    await sleep(firstDelay, undefined, { signal: stop.signal });
    while (!stop.signal.aborted) {
      const heartbeat = await sendHeartbeat(options, device);
      const time = new Date().toISOString();
      if (heartbeat.outcome === "rejected") {
        process.stderr.write(
          `${time} heartbeat rejected: the credential was revoked or replaced by recovery\n`,
        );
        process.exitCode = 1;
        return;
      }
      write(`${time} heartbeat ${heartbeat.outcome}`);
      let cycleFailure: unknown;
      try {
        await executor.runCycle();
      } catch (error) {
        cycleFailure = error;
      }
      const delay = nextCycleDelay(backoff, heartbeat, cycleFailure);
      if (cycleFailure !== undefined) {
        write(`${new Date().toISOString()} job processing failed`);
      }
      write(`next attempt in ${Math.ceil(delay / 1000)} seconds`);
      await sleep(delay, undefined, { signal: stop.signal });
    }
  } catch (error) {
    if (!stop.signal.aborted) {
      process.stderr.write(
        error instanceof DeviceSimulatorError
          ? `device simulator failed: ${error.message}\n`
          : "device simulator failed\n",
      );
      process.exitCode = 1;
      return;
    }
  }
  write("device simulator stopped");
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  void runAsMainModule();
}
