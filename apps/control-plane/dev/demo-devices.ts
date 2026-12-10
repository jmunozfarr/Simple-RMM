import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { createDeviceExecutor, MemoryExecutionJournal } from "./device-executor.js";
import { DeviceBackoff, initialDelay } from "./device-retry.js";
import {
  createDevelopmentAdapter,
  createDeviceJobClient,
  DeviceSimulatorError,
  enrollDevice,
  nextCycleDelay,
  parseRegistrationMaterial,
  readCaCertificate,
  sendHeartbeat,
  type DeviceClientOptions,
  type EnrolledDevice,
} from "./simulate-device.js";

import {
  DEVICE_SIMULATOR_HOSTNAME,
  DEVICE_SIMULATOR_PORT,
} from "../src/device-heartbeat/simulator.js";

// Development demo devices (ADR-011). `./scripts/dev demo` starts this process
// in the background after `./scripts/dev up`. Through the control plane's own
// routes, as people and devices use them, it enrolls one simulated device on
// each asset of the development seed, adds some sample activity when none of
// those assets had a device yet, and then runs every device as
// `./scripts/dev simulate-device` does (ADR-009) until it is stopped.
// Registration material and credentials exist only in this process's memory.
// It prints identifiers, never a secret or the body of an answer.

/** Written once every device has completed its first cycle. The health check waits for it. */
export const DEMO_READY_PATH = "/run/demo-devices/ready";
export const DEVICE_HEALTH_REQUEST_PATH = "/v1/device/health";
const ORIGIN_VARIABLE = "REMOTEOPS_DEVELOPMENT_ORIGIN";
const REQUEST_TIMEOUT_MILLISECONDS = 10_000;
// Lists such as the device presences grow with the development database.
const RESPONSE_MAXIMUM_BYTES = 4 * 1024 * 1024;
const MATERIAL_LIFETIME_MILLISECONDS = 10 * 60_000;
const HOUR_MILLISECONDS = 60 * 60_000;

/** The records of `database/development-seed.sql` and its runbooks that the demo uses. */
export const demoSeed = {
  acme: "5eed0000-0000-4000-8000-0000000000a1",
  borealis: "5eed0000-0000-4000-8000-0000000000b1",
  collectDiagnostics: "5eed0000-0000-4000-8000-00000000c001",
  restartService: "5eed0000-0000-4000-8000-00000000c002",
} as const;

export interface DemoUser {
  readonly id: string;
  readonly name: string;
}

export const demoUsers = {
  ana: { id: "5eed0000-0000-4000-8000-000000000101", name: "Ana Admin" },
  bea: { id: "5eed0000-0000-4000-8000-000000000104", name: "Bea Borealis" },
  morgan: { id: "5eed0000-0000-4000-8000-000000000103", name: "Morgan Mixed" },
  oscar: { id: "5eed0000-0000-4000-8000-000000000102", name: "Oscar Operator" },
} as const satisfies Readonly<Record<string, DemoUser>>;

export type HealthState = "degraded" | "healthy" | "unhealthy";

export interface DemoAsset {
  /** The administrator who issues the registration material of its device. */
  readonly administrator: DemoUser;
  /** The health that its device reports. */
  readonly health: HealthState;
  readonly id: string;
  readonly name: string;
  readonly organizationId: string;
}

export const demoAssets: readonly DemoAsset[] = Object.freeze([
  {
    administrator: demoUsers.ana,
    health: "healthy",
    id: "5eed0000-0000-4000-8000-00000000a301",
    name: "Boiler room controller",
    organizationId: demoSeed.acme,
  },
  {
    administrator: demoUsers.ana,
    health: "degraded",
    id: "5eed0000-0000-4000-8000-00000000a302",
    name: "Cold storage unit",
    organizationId: demoSeed.acme,
  },
  {
    administrator: demoUsers.bea,
    health: "healthy",
    id: "5eed0000-0000-4000-8000-00000000b301",
    name: "Pump station 3",
    organizationId: demoSeed.borealis,
  },
]);

export class DemoError extends Error {}

export interface DemoOptions {
  readonly client: DeviceClientOptions;
  /** The console's exact origin, which every unsafe operator request carries (ADR-008). */
  readonly origin: string;
}

export interface DemoDevice {
  readonly asset: DemoAsset;
  readonly device: EnrolledDevice;
}

export type DemoLog = (line: string) => void;

interface Answer {
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
  readonly statusCode: number;
}

function send(
  client: DeviceClientOptions,
  method: "GET" | "POST",
  path: string,
  headers: Readonly<Record<string, string>>,
  body?: string,
): Promise<Answer> {
  const requestOptions: RequestOptions = {
    agent: false,
    ca: client.caCertificate,
    headers,
    hostname: client.address ?? DEVICE_SIMULATOR_HOSTNAME,
    method,
    path,
    port: client.port ?? DEVICE_SIMULATOR_PORT,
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
        resolve({
          body: Buffer.concat(chunks).toString("utf8"),
          headers: response.headers,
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

async function sendOrFail(
  client: DeviceClientOptions,
  method: "GET" | "POST",
  path: string,
  headers: Readonly<Record<string, string>>,
  body?: string,
): Promise<Answer> {
  try {
    return await send(client, method, path, headers, body);
  } catch {
    throw new DemoError(`${method} ${path} could not reach the control plane`);
  }
}

/** The `name=value` of the one cookie that a development sign-in sets. */
export function sessionCookie(setCookie: readonly string[] | undefined): string {
  const cookie = setCookie?.length === 1 ? setCookie[0]?.split(";", 1)[0]?.trim() : undefined;
  if (cookie === undefined || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[^\s",;\\]+$/u.test(cookie)) {
    throw new DemoError("the development sign-in did not start a session");
  }
  return cookie;
}

/** A seed user signed in at the development sign-in, using the JSON routes. */
export interface OperatorSession {
  readonly user: DemoUser;
  /** A `GET` that must answer 200. Resolves to the answer's body. */
  read(path: string): Promise<string>;
  /** A JSON `POST` that must answer `status`. Resolves to the answer's body. */
  write(path: string, body: unknown, status: 200 | 201): Promise<string>;
  /** Ends the session. */
  signOut(): Promise<void>;
}

export async function signIn(options: DemoOptions, user: DemoUser): Promise<OperatorSession> {
  const form = new URLSearchParams({ userId: user.id }).toString();
  const answer = await sendOrFail(
    options.client,
    "POST",
    "/dev/login",
    {
      "Content-Length": String(Buffer.byteLength(form)),
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: options.origin,
    },
    form,
  );
  if (answer.statusCode !== 303) {
    throw new DemoError(`signing in as ${user.name} failed with HTTP ${answer.statusCode}`);
  }
  const cookie = sessionCookie(answer.headers["set-cookie"]);
  // Never the body in a message: an issuance answer holds registration material.
  const expect = (request: string, received: Answer, status: number): string => {
    if (received.statusCode !== status) {
      throw new DemoError(`${request} as ${user.name} failed with HTTP ${received.statusCode}`);
    }
    return received.body;
  };

  return {
    async read(path) {
      const received = await sendOrFail(options.client, "GET", path, { Cookie: cookie });
      return expect(`GET ${path}`, received, 200);
    },
    async write(path, body, status) {
      const text = JSON.stringify(body);
      const received = await sendOrFail(
        options.client,
        "POST",
        path,
        {
          "Content-Length": String(Buffer.byteLength(text)),
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: options.origin,
        },
        text,
      );
      return expect(`POST ${path}`, received, status);
    },
    async signOut() {
      const received = await sendOrFail(options.client, "POST", "/dev/logout", {
        "Content-Length": "0",
        Cookie: cookie,
        Origin: options.origin,
      });
      expect("POST /dev/logout", received, 303);
    },
    user,
  };
}

function parseAnswer<T>(schema: z.ZodType<T>, body: string, request: string): T {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    value = undefined;
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new DemoError(`${request} returned an unexpected answer`);
  }
  return parsed.data;
}

const presencesSchema = z.array(z.object({ assetId: z.string().uuid() }));
const createdSchema = z.object({ id: z.string().uuid() });

/** A device's health snapshot (ADR-004). Resolves to whether it was accepted. */
export async function sendHealthSnapshot(
  client: DeviceClientOptions,
  device: EnrolledDevice,
  state: HealthState,
): Promise<boolean> {
  const body = JSON.stringify({ service: { state }, version: 1 });
  try {
    const answer = await send(
      client,
      "POST",
      DEVICE_HEALTH_REQUEST_PATH,
      {
        Authorization: `Bearer ${device.credential}`,
        "Content-Length": String(Buffer.byteLength(body)),
        "Content-Type": "application/json",
      },
      body,
    );
    return answer.statusCode === 204;
  } catch {
    return false;
  }
}

interface DemoSessions {
  readonly administrators: ReadonlyMap<string, OperatorSession>;
  readonly bea: OperatorSession;
  readonly morgan: OperatorSession;
  readonly oscar: OperatorSession;
}

function deviceOn(devices: readonly DemoDevice[], name: string): DemoDevice {
  const found = devices.find(({ asset }) => asset.name === name);
  if (found === undefined) {
    throw new DemoError(`no demo device was enrolled on ${name}`);
  }
  return found;
}

/**
 * Two remote jobs and two incidents, so that the console has something to
 * show: a job waiting for approval, a job that its device runs at its first
 * check, an open incident and an acknowledged one.
 */
async function addSampleActivity(
  sessions: DemoSessions,
  devices: readonly DemoDevice[],
  log: DemoLog,
  now: () => number,
): Promise<void> {
  const boiler = deviceOn(devices, "Boiler room controller");
  const cold = deviceOn(devices, "Cold storage unit");
  const pump = deviceOn(devices, "Pump station 3");
  const expiry = (hours: number): string =>
    new Date(now() + hours * HOUR_MILLISECONDS).toISOString();
  const jobs = `/organizations/${demoSeed.acme}/remote-jobs`;

  await sessions.oscar.write(
    jobs,
    {
      assetId: boiler.asset.id,
      deviceId: boiler.device.deviceId,
      // The longest that a job may wait (ADR-005), to leave time to approve it.
      expiresAt: expiry(24),
      runbookId: demoSeed.restartService,
      runbookVersion: 1,
    },
    201,
  );
  log(
    "Oscar Operator requested Restart service (development) on Boiler room controller; it waits for the approval of Ana Admin or Morgan Mixed",
  );
  await sessions.oscar.write(
    jobs,
    {
      assetId: cold.asset.id,
      deviceId: cold.device.deviceId,
      expiresAt: expiry(1),
      runbookId: demoSeed.collectDiagnostics,
      runbookVersion: 1,
    },
    201,
  );
  log(
    "Oscar Operator requested Collect diagnostics (development) on Cold storage unit, which needs no approval",
  );
  await sessions.oscar.write(
    `/organizations/${demoSeed.acme}/incidents`,
    {
      assetId: cold.asset.id,
      deviceId: cold.device.deviceId,
      summary: "The temperature has been above its set point since this morning.",
    },
    201,
  );
  log("Oscar Operator recorded an incident on Cold storage unit");
  const borealisIncidents = `/organizations/${demoSeed.borealis}/incidents`;
  const incident = parseAnswer(
    createdSchema,
    await sessions.morgan.write(
      borealisIncidents,
      {
        assetId: pump.asset.id,
        deviceId: pump.device.deviceId,
        summary: "The pressure readings drop out every few minutes.",
      },
      201,
    ),
    `POST ${borealisIncidents}`,
  );
  await sessions.bea.write(
    `/incidents/${incident.id}/transitions`,
    { expectedState: "open", state: "acknowledged" },
    200,
  );
  log("Morgan Mixed recorded an incident on Pump station 3, and Bea Borealis acknowledged it");
}

/**
 * Signs in as the four seed users, enrolls one device on each seeded asset with
 * registration material that the asset's administrator issues, adds the sample
 * activity when none of these assets had a device yet, and signs out. The
 * devices' credentials stay in memory.
 */
export async function prepareDemo(
  options: DemoOptions,
  log: DemoLog,
  now: () => number = Date.now,
): Promise<readonly DemoDevice[]> {
  const signedIn: OperatorSession[] = [];
  const start = async (user: DemoUser): Promise<OperatorSession> => {
    const session = await signIn(options, user);
    signedIn.push(session);
    return session;
  };
  try {
    const ana = await start(demoUsers.ana);
    const bea = await start(demoUsers.bea);
    const morgan = await start(demoUsers.morgan);
    const oscar = await start(demoUsers.oscar);
    return await enrollDevices(
      options,
      {
        administrators: new Map([
          [ana.user.id, ana],
          [bea.user.id, bea],
        ]),
        bea,
        morgan,
        oscar,
      },
      log,
      now,
    );
  } finally {
    for (const session of signedIn) {
      try {
        await session.signOut();
      } catch {
        // The sessions are needed only here: ending them is tidy, not essential.
      }
    }
  }
}

async function enrollDevices(
  options: DemoOptions,
  sessions: DemoSessions,
  log: DemoLog,
  now: () => number,
): Promise<readonly DemoDevice[]> {
  // Morgan Mixed belongs to both organizations, so one read covers every seeded asset.
  const presences = parseAnswer(
    presencesSchema,
    await sessions.morgan.read("/device-presences"),
    "GET /device-presences",
  );
  const seededAssets = new Set(demoAssets.map(({ id }) => id));
  const isFirstRun = !presences.some(({ assetId }) => seededAssets.has(assetId));

  const devices: DemoDevice[] = [];
  for (const asset of demoAssets) {
    const administrator = sessions.administrators.get(asset.administrator.id);
    if (administrator === undefined) {
      throw new DemoError(`${asset.administrator.name} is not signed in`);
    }
    const material = parseRegistrationMaterial(
      await administrator.write(
        `/organizations/${asset.organizationId}/assets/${asset.id}/device-registration-material`,
        { expiresAt: new Date(now() + MATERIAL_LIFETIME_MILLISECONDS).toISOString() },
        201,
      ),
    );
    const device = await enrollDevice(options.client, material);
    log(
      `enrolled a device on ${asset.name}: device ${device.deviceId}, credential ${device.credentialId}`,
    );
    devices.push({ asset, device });
  }

  if (isFirstRun) {
    await addSampleActivity(sessions, devices, log, now);
  } else {
    log(
      "the seeded assets already had devices, so no sample activity was added; the earlier devices stay offline",
    );
  }
  return devices;
}

export interface DemoDeviceRun {
  /** Called once, after the device's first accepted heartbeat, health snapshot and job check. */
  readonly onFirstCycle: () => void;
  readonly signal: AbortSignal;
  /** Rejects when the signal aborts. */
  readonly wait?: ((milliseconds: number, signal: AbortSignal) => Promise<unknown>) | undefined;
  readonly firstDelay?: number | undefined;
}

/**
 * Runs one demo device as the development simulator runs (ADR-009): a random
 * first delay, then a heartbeat and a job check about every minute, with
 * backoff after failures. The device also reports its asset's health once. It
 * runs until it is stopped, or until its credential is rejected.
 */
export async function runDemoDevice(
  client: DeviceClientOptions,
  { asset, device }: DemoDevice,
  log: DemoLog,
  run: DemoDeviceRun,
): Promise<void> {
  const wait =
    run.wait ??
    ((milliseconds: number, signal: AbortSignal) => sleep(milliseconds, undefined, { signal }));
  const deviceLog = (line: string): void => log(`${asset.name}: ${line}`);
  const executor = createDeviceExecutor({
    adapters: [createDevelopmentAdapter(deviceLog)],
    client: createDeviceJobClient(client, device),
    journal: new MemoryExecutionJournal(),
    newAttemptId: () => randomBytes(16).toString("base64url"),
    onResult: (jobId, result, detail) => {
      deviceLog(`job ${jobId} ${result}${detail === undefined ? "" : ` (${detail})`}`);
    },
  });
  const backoff = new DeviceBackoff();
  let healthReported = false;
  let online = false;

  await wait(run.firstDelay ?? initialDelay(), run.signal);
  while (!run.signal.aborted) {
    const heartbeat = await sendHeartbeat(client, device);
    if (heartbeat.outcome === "rejected") {
      deviceLog("heartbeat rejected: the credential was revoked or replaced by recovery");
      return;
    }
    if (heartbeat.outcome === "accepted" && !healthReported) {
      healthReported = await sendHealthSnapshot(client, device, asset.health);
      if (!healthReported) {
        deviceLog("health snapshot not accepted; it is sent again at the next cycle");
      }
    }
    let cycleFailure: unknown;
    try {
      await executor.runCycle();
    } catch (error) {
      cycleFailure = error;
    }
    const isHealthy = heartbeat.outcome === "accepted" && cycleFailure === undefined;
    if (isHealthy && healthReported && !online) {
      online = true;
      deviceLog(`online, health ${asset.health}`);
      run.onFirstCycle();
    } else if (!isHealthy) {
      deviceLog(
        `heartbeat ${heartbeat.outcome}${cycleFailure === undefined ? "" : ", job check failed"}`,
      );
    }
    await wait(nextCycleDelay(backoff, heartbeat, cycleFailure), run.signal);
  }
}

/**
 * Prepares the demo, then runs every device until the signal aborts. Writes
 * the ready file once all of them are online. Resolves only if every device
 * stopped by itself; if one fails, the others stop too.
 */
export async function runDemo(
  options: DemoOptions,
  log: DemoLog,
  signal: AbortSignal,
  run: Pick<DemoDeviceRun, "firstDelay" | "wait"> & {
    readonly now?: () => number;
    readonly readyPath?: string;
  } = {},
): Promise<void> {
  const devices = await prepareDemo(options, log, run.now);
  const readyPath = run.readyPath ?? DEMO_READY_PATH;
  const failure = new AbortController();
  const devicesSignal = AbortSignal.any([signal, failure.signal]);
  let online = 0;
  await Promise.all(
    devices.map(async (demoDevice) => {
      try {
        await runDemoDevice(options.client, demoDevice, log, {
          onFirstCycle: () => {
            online += 1;
            if (online === devices.length) {
              writeFileSync(readyPath, "");
              log(`demo ready: ${online} devices online`);
            }
          },
          firstDelay: run.firstDelay,
          signal: devicesSignal,
          wait: run.wait,
        });
      } catch (error) {
        failure.abort();
        throw error;
      }
    }),
  );
}

/** The console's origin from the environment: `https://localhost:<port>`. */
export function readOrigin(environment: NodeJS.ProcessEnv): string {
  const origin = environment[ORIGIN_VARIABLE];
  if (origin === undefined || !/^https:\/\/localhost:[1-9][0-9]{0,4}$/u.test(origin)) {
    throw new DemoError(
      `${ORIGIN_VARIABLE} must be the console's origin, https://localhost:<port>`,
    );
  }
  return origin;
}

async function runAsMainModule(): Promise<void> {
  const write = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());

  try {
    const options = {
      client: { caCertificate: readCaCertificate() },
      origin: readOrigin(process.env),
    };
    await runDemo(options, write, stop.signal);
    process.stderr.write("demo devices failed: every device's credential was rejected\n");
    process.exitCode = 1;
    return;
  } catch (error) {
    if (!stop.signal.aborted) {
      process.stderr.write(
        error instanceof DemoError || error instanceof DeviceSimulatorError
          ? `demo devices failed: ${error.message}\n`
          : "demo devices failed\n",
      );
      process.exitCode = 1;
      return;
    }
  }
  write("demo devices stopped");
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  void runAsMainModule();
}
