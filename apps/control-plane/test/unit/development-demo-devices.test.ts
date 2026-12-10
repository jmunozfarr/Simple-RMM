import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  DEVICE_HEALTH_REQUEST_PATH,
  DemoError,
  demoAssets,
  demoSeed,
  demoUsers,
  prepareDemo,
  readOrigin,
  runDemo,
  runDemoDevice,
  sendHealthSnapshot,
  sessionCookie,
  type DemoAsset,
  type DemoDevice,
  type DemoOptions,
} from "../../dev/demo-devices.js";
import { expectMarkersAbsent } from "./support.js";

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const origin = "https://localhost:34443";
const now = Date.parse("2026-12-10T09:00:00.000Z");
const cookieName = "__Host-remoteops-development-session";
const directories: string[] = [];

function seededAsset(name: string): DemoAsset {
  const asset = demoAssets.find((candidate) => candidate.name === name);
  if (asset === undefined) {
    throw new Error(`no demo asset is named ${name}`);
  }
  return asset;
}

const boiler = seededAsset("Boiler room controller");
const cold = seededAsset("Cold storage unit");
const pump = seededAsset("Pump station 3");

interface TlsBundle {
  readonly ca: Buffer;
  readonly certificate: Buffer;
  readonly key: Buffer;
}

interface RecordedRequest {
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
  readonly method: string;
  readonly path: string;
}

interface Reply {
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly status: number;
}

interface Enrolled {
  readonly credentialId: string;
  readonly deviceId: string;
  /** The credential secret that the device generated and sent. */
  readonly secret: string;
}

let bundle: TlsBundle;

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "remoteops-demo-"));
  directories.push(directory);
  return directory;
}

beforeAll(() => {
  const directory = temporaryDirectory();
  const generated = spawnSync(
    "bash",
    [resolve(repositoryRoot, "tools/heartbeat-certificates/generate.sh")],
    { cwd: directory, encoding: "utf8", timeout: 20_000 },
  );
  if (generated.status !== 0) {
    throw new Error("the TLS fixture could not be generated");
  }
  bundle = {
    ca: readFileSync(join(directory, "ca-certificate")),
    certificate: readFileSync(join(directory, "server-certificate")),
    key: readFileSync(join(directory, "server-private-key")),
  };
});

afterAll(() => {
  for (const directory of directories) {
    rmSync(directory, { force: true, recursive: true });
  }
});

/**
 * The control plane's routes as the demo uses them, with the seed users'
 * sessions as `session-<user id>` and every secret random.
 */
class FakeControlPlane {
  readonly enrolled: Enrolled[] = [];
  readonly incidents: string[] = [];
  readonly issued: { readonly materialSecret: string; readonly materialSelector: string }[] = [];
  readonly job = randomUUID();
  jobState: "eligible" | "started" | "succeeded" = "eligible";

  constructor(
    private readonly presences: readonly unknown[] = [],
    private readonly refuse: (request: RecordedRequest) => Reply | undefined = () => undefined,
  ) {}

  readonly route = (request: RecordedRequest): Reply => {
    const refused = this.refuse(request);
    if (refused !== undefined) {
      return refused;
    }
    const { method, path } = request;
    if (method === "POST" && path === "/dev/login") {
      const userId = new URLSearchParams(request.body).get("userId") ?? "";
      return {
        headers: {
          location: "/dashboard",
          "set-cookie": `${cookieName}=session-${userId}; Max-Age=28800; Path=/; HttpOnly; Secure; SameSite=Strict`,
        },
        status: 303,
      };
    }
    if (method === "POST" && path === "/dev/logout") {
      return { headers: { location: "/dev/login" }, status: 303 };
    }
    if (method === "GET" && path === "/device-presences") {
      return { body: this.presences, status: 200 };
    }
    if (
      method === "POST" &&
      /^\/organizations\/[^/]+\/assets\/[^/]+\/device-registration-material$/u.test(path)
    ) {
      const material = {
        materialSecret: randomBytes(32).toString("base64url"),
        materialSelector: randomUUID(),
      };
      this.issued.push(material);
      return { body: material, status: 201 };
    }
    if (method === "POST" && path === "/v1/device/enrollment") {
      const { deviceCredentialSecret } = JSON.parse(request.body) as {
        deviceCredentialSecret: string;
      };
      const enrolled = {
        credentialId: randomUUID(),
        deviceId: randomUUID(),
        secret: deviceCredentialSecret,
      };
      this.enrolled.push(enrolled);
      return {
        body: { credentialId: enrolled.credentialId, deviceId: enrolled.deviceId },
        status: 201,
      };
    }
    if (method === "POST" && /^\/organizations\/[^/]+\/remote-jobs$/u.test(path)) {
      return { body: { id: randomUUID(), state: "pending_approval" }, status: 201 };
    }
    if (method === "POST" && /^\/organizations\/[^/]+\/incidents$/u.test(path)) {
      const id = randomUUID();
      this.incidents.push(id);
      return { body: { id, state: "open" }, status: 201 };
    }
    if (method === "POST" && /^\/incidents\/[^/]+\/transitions$/u.test(path)) {
      return { body: { state: "acknowledged" }, status: 200 };
    }
    if (
      method === "POST" &&
      (path === "/v1/device/heartbeat" || path === DEVICE_HEALTH_REQUEST_PATH)
    ) {
      return { status: 204 };
    }
    // The job that the second device, on Cold storage unit, runs.
    const isColdDevice = request.headers.authorization === authorization(this.enrolled[1]);
    if (method === "POST" && path === "/v1/device/jobs/poll") {
      const jobs =
        isColdDevice && this.jobState === "eligible"
          ? [
              {
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                jobId: this.job,
                operationKey: "development-simulated-operation",
                operationRevision: 1,
                resultContract: { key: "development-simulated-result", revision: 1 },
                runbookId: demoSeed.collectDiagnostics,
                runbookVersion: 1,
              },
            ]
          : [];
      return { body: { jobs }, status: 200 };
    }
    if (method === "POST" && isColdDevice && path === `/v1/device/jobs/${this.job}/start`) {
      this.jobState = "started";
      return { body: { decision: "start" }, status: 200 };
    }
    if (method === "POST" && isColdDevice && path === `/v1/device/jobs/${this.job}/outcome`) {
      this.jobState = "succeeded";
      return { body: {}, status: 200 };
    }
    return { body: { error: "not found" }, status: 404 };
  };

  /** Every secret that the demo must never print. */
  secrets(requests: readonly RecordedRequest[]): string[] {
    return [
      ...this.issued.map(({ materialSecret }) => materialSecret),
      ...this.enrolled.map(({ secret }) => secret),
      ...requests.flatMap(({ headers }) => (headers.cookie === undefined ? [] : [headers.cookie])),
    ];
  }
}

function authorization(enrolled: Enrolled | undefined): string | undefined {
  return enrolled === undefined ? undefined : `Bearer ${enrolled.credentialId}.${enrolled.secret}`;
}

async function withControlPlane(
  route: (request: RecordedRequest) => Reply,
  test: (options: DemoOptions, requests: readonly RecordedRequest[]) => Promise<void>,
): Promise<void> {
  const requests: RecordedRequest[] = [];
  const server = createServer(
    { cert: bundle.certificate, key: bundle.key },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const recorded = {
          body: Buffer.concat(chunks).toString("utf8"),
          headers: request.headers,
          method: request.method ?? "",
          path: request.url ?? "",
        };
        requests.push(recorded);
        const reply = route(recorded);
        response.writeHead(reply.status, {
          ...(reply.body === undefined ? {} : { "content-type": "application/json" }),
          ...reply.headers,
        });
        response.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
      });
    },
  );
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  try {
    const { port } = server.address() as AddressInfo;
    await test(
      { client: { address: "127.0.0.1", caCertificate: bundle.ca, port }, origin },
      requests,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((closed) => server.close(() => closed()));
  }
}

const userNames = new Map<string, string>(
  Object.values(demoUsers).map(({ id, name }) => [id, name]),
);

/** `METHOD path as <user>`, or `as nobody` without a session cookie. */
function describeRequest({ body, headers, method, path }: RecordedRequest): string {
  const userId =
    path === "/dev/login"
      ? new URLSearchParams(body).get("userId")
      : headers.cookie?.replace(`${cookieName}=session-`, "");
  return `${method} ${path} as ${userNames.get(userId ?? "") ?? "nobody"}`;
}

function jsonBody(request: RecordedRequest | undefined): unknown {
  return JSON.parse(request?.body ?? "null");
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
  });
}

describe("development demo seed", () => {
  it("uses the assets, users and runbooks of the development seed, with the roles it needs", () => {
    const seed = readFileSync(resolve(repositoryRoot, "database/development-seed.sql"), "utf8");
    const runbooks = readFileSync(
      resolve(repositoryRoot, "database/development-runbooks.sql"),
      "utf8",
    );
    const block = (table: string): string => {
      const start = seed.indexOf(`INSERT INTO remoteops.${table} `);
      return seed.slice(start, seed.indexOf("ON CONFLICT", start));
    };
    const assets = [
      ...block("assets").matchAll(
        /\('([0-9a-f-]{36})', '([0-9a-f-]{36})',\s+'[0-9a-f-]{36}', '([^']+)'\)/gu,
      ),
    ].map((match) => ({ id: match[1], name: match[3], organizationId: match[2] }));
    const users = [...block("users").matchAll(/\('([0-9a-f-]{36})', '([^']+)'\)/gu)].map(
      (match) => ({ id: match[1], name: match[2] }),
    );
    const roles = new Map(
      [
        ...block("organization_memberships").matchAll(
          /\('([0-9a-f-]{36})', '([0-9a-f-]{36})', '([a-z]+)'\)/gu,
        ),
      ].map((match) => [`${match[1]} ${match[2]}`, match[3]]),
    );
    const role = (organizationId: string, userId: string): string | undefined =>
      roles.get(`${organizationId} ${userId}`);
    const runbook = (id: string): readonly string[] =>
      new RegExp(`'${id}'::uuid,\\s*'([^']+)',\\s*'[^']*',\\s*(true|false)`, "u")
        .exec(runbooks)
        ?.slice(1) ?? [];

    expect(
      demoAssets.map(({ id, name, organizationId }) => ({ id, name, organizationId })),
    ).toEqual(assets);
    expect(users).toEqual(expect.arrayContaining(Object.values(demoUsers)));
    for (const asset of demoAssets) {
      expect(role(asset.organizationId, asset.administrator.id)).toBe("administrator");
    }
    // Oscar requests the jobs and records an incident in Acme; Morgan reads both
    // organizations and records an incident in Borealis, which Bea acknowledges.
    expect(role(demoSeed.acme, demoUsers.oscar.id)).toBe("operator");
    expect(role(demoSeed.acme, demoUsers.morgan.id)).toBeDefined();
    expect(role(demoSeed.borealis, demoUsers.morgan.id)).toBeDefined();
    expect(role(demoSeed.borealis, demoUsers.bea.id)).toBeDefined();
    expect(runbook(demoSeed.collectDiagnostics)).toEqual([
      "Collect diagnostics (development)",
      "false",
    ]);
    expect(runbook(demoSeed.restartService)).toEqual(["Restart service (development)", "true"]);
  });
});

describe("development demo inputs", () => {
  it("takes the one session cookie that the development sign-in sets", () => {
    expect(
      sessionCookie([`${cookieName}=abc_DEF-123; Max-Age=28800; Path=/; HttpOnly; Secure`]),
    ).toBe(`${cookieName}=abc_DEF-123`);
    for (const setCookie of [
      undefined,
      [],
      [`${cookieName}=; Max-Age=0`],
      [`${cookieName}=one`, `${cookieName}=two`],
      ["no value"],
      [`${cookieName}=two words`],
    ]) {
      expect(() => sessionCookie(setCookie)).toThrow(DemoError);
    }
  });

  it("takes the console's origin on localhost from the environment", () => {
    expect(readOrigin({ REMOTEOPS_DEVELOPMENT_ORIGIN: origin })).toBe(origin);
    for (const value of [
      undefined,
      "http://localhost:34443",
      "https://127.0.0.1:34443",
      "https://localhost:34443/",
      "https://localhost",
    ]) {
      expect(() => readOrigin({ REMOTEOPS_DEVELOPMENT_ORIGIN: value })).toThrow(DemoError);
    }
  });
});

describe("development demo preparation", () => {
  it("enrolls a device on each seeded asset, adds the sample activity and signs out", async () => {
    const plane = new FakeControlPlane();
    await withControlPlane(plane.route, async (options, requests) => {
      const lines: string[] = [];
      const devices = await prepareDemo(
        options,
        (line) => lines.push(line),
        () => now,
      );

      const material = (asset: DemoAsset): string =>
        `/organizations/${asset.organizationId}/assets/${asset.id}/device-registration-material`;
      expect(requests.map(describeRequest)).toEqual([
        "POST /dev/login as Ana Admin",
        "POST /dev/login as Bea Borealis",
        "POST /dev/login as Morgan Mixed",
        "POST /dev/login as Oscar Operator",
        "GET /device-presences as Morgan Mixed",
        `POST ${material(boiler)} as Ana Admin`,
        "POST /v1/device/enrollment as nobody",
        `POST ${material(cold)} as Ana Admin`,
        "POST /v1/device/enrollment as nobody",
        `POST ${material(pump)} as Bea Borealis`,
        "POST /v1/device/enrollment as nobody",
        `POST /organizations/${demoSeed.acme}/remote-jobs as Oscar Operator`,
        `POST /organizations/${demoSeed.acme}/remote-jobs as Oscar Operator`,
        `POST /organizations/${demoSeed.acme}/incidents as Oscar Operator`,
        `POST /organizations/${demoSeed.borealis}/incidents as Morgan Mixed`,
        `POST /incidents/${plane.incidents[1]}/transitions as Bea Borealis`,
        "POST /dev/logout as Ana Admin",
        "POST /dev/logout as Bea Borealis",
        "POST /dev/logout as Morgan Mixed",
        "POST /dev/logout as Oscar Operator",
      ]);

      // Every unsafe operator request carries the console's exact origin; the
      // device's own requests carry neither an origin nor a session.
      for (const request of requests) {
        const isDevice = request.path.startsWith("/v1/device/");
        expect(request.headers.origin).toBe(
          isDevice || request.method === "GET" ? undefined : origin,
        );
        if (isDevice) {
          expect(request.headers.cookie).toBeUndefined();
        }
      }
      const enrollments = requests.filter(({ path }) => path === "/v1/device/enrollment");
      expect(enrollments.map(({ headers }) => headers.authorization)).toEqual(
        plane.issued.map(
          ({ materialSecret, materialSelector }) => `Bearer ${materialSelector}.${materialSecret}`,
        ),
      );
      // Material that expires in 10 minutes.
      expect(
        requests.filter(({ path }) => path.endsWith("/device-registration-material")).map(jsonBody),
      ).toEqual(Array(3).fill({ expiresAt: "2026-12-10T09:10:00.000Z" }));

      // The devices keep the credentials that they generated and enrolled with.
      expect(devices.map(({ asset, device }) => [asset.name, device])).toEqual(
        plane.enrolled.map(({ credentialId, deviceId, secret }, index) => [
          demoAssets[index]?.name,
          { credential: `${credentialId}.${secret}`, credentialId, deviceId },
        ]),
      );
      const [boilerDevice, coldDevice, pumpDevice] = plane.enrolled;
      const jobs = requests.filter(({ path }) => path.endsWith("/remote-jobs"));
      expect(jobs.map(jsonBody)).toEqual([
        {
          assetId: boiler.id,
          deviceId: boilerDevice?.deviceId,
          expiresAt: "2026-12-11T09:00:00.000Z",
          runbookId: demoSeed.restartService,
          runbookVersion: 1,
        },
        {
          assetId: cold.id,
          deviceId: coldDevice?.deviceId,
          expiresAt: "2026-12-10T10:00:00.000Z",
          runbookId: demoSeed.collectDiagnostics,
          runbookVersion: 1,
        },
      ]);
      const incidents = requests.filter(({ path }) => path.endsWith("/incidents"));
      expect(incidents.map(jsonBody)).toEqual([
        {
          assetId: cold.id,
          deviceId: coldDevice?.deviceId,
          summary: "The temperature has been above its set point since this morning.",
        },
        {
          assetId: pump.id,
          deviceId: pumpDevice?.deviceId,
          summary: "The pressure readings drop out every few minutes.",
        },
      ]);
      expect(jsonBody(requests.find(({ path }) => path.endsWith("/transitions")))).toEqual({
        expectedState: "open",
        state: "acknowledged",
      });

      // The log names the devices and their credentials by identifier only.
      for (const enrolled of plane.enrolled) {
        expect(lines.join("\n")).toContain(
          `device ${enrolled.deviceId}, credential ${enrolled.credentialId}`,
        );
      }
      expectMarkersAbsent(lines, plane.secrets(requests));
    });
  });

  it("adds no sample activity once the seeded assets have devices", async () => {
    const plane = new FakeControlPlane([{ assetId: boiler.id, deviceId: randomUUID() }]);
    await withControlPlane(plane.route, async (options, requests) => {
      const lines: string[] = [];
      const devices = await prepareDemo(
        options,
        (line) => lines.push(line),
        () => now,
      );

      expect(devices).toHaveLength(3);
      expect(
        requests.filter(({ path }) => /remote-jobs|incidents/u.test(path)).map(describeRequest),
      ).toEqual([]);
      expect(lines).toContain(
        "the seeded assets already had devices, so no sample activity was added; the earlier devices stay offline",
      );
    });
  });

  it("stops at a refused request without printing its answer, and still signs out", async () => {
    const planted = `planted-${randomBytes(16).toString("hex")}`;
    const plane = new FakeControlPlane([], ({ path }) =>
      path.endsWith("/device-registration-material")
        ? { body: { materialSecret: planted }, status: 500 }
        : undefined,
    );
    await withControlPlane(plane.route, async (options, requests) => {
      const failure = prepareDemo(
        options,
        () => undefined,
        () => now,
      );

      await expect(failure).rejects.toThrow(
        new DemoError(
          `POST /organizations/${demoSeed.acme}/assets/${boiler.id}/device-registration-material as Ana Admin failed with HTTP 500`,
        ),
      );
      expect(requests.slice(-4).map(describeRequest)).toEqual([
        "POST /dev/logout as Ana Admin",
        "POST /dev/logout as Bea Borealis",
        "POST /dev/logout as Morgan Mixed",
        "POST /dev/logout as Oscar Operator",
      ]);
    });
  });

  it("stops when the development sign-in refuses a user", async () => {
    const plane = new FakeControlPlane([], ({ path }) =>
      path === "/dev/login" ? { status: 403 } : undefined,
    );
    await withControlPlane(plane.route, async (options, requests) => {
      await expect(
        prepareDemo(
          options,
          () => undefined,
          () => now,
        ),
      ).rejects.toThrow(new DemoError("signing in as Ana Admin failed with HTTP 403"));
      expect(requests.map(describeRequest)).toEqual(["POST /dev/login as Ana Admin"]);
    });
  });
});

describe("development demo devices", () => {
  const demoDevice = (): DemoDevice => ({
    asset: cold,
    device: {
      credential: `${randomUUID()}.${randomBytes(32).toString("base64url")}`,
      credentialId: randomUUID(),
      deviceId: randomUUID(),
    },
  });

  it("sends the health snapshot with the device credential and exact framing", async () => {
    const statuses = [204, 400];
    await withControlPlane(
      () => ({ status: statuses.shift() ?? 500 }),
      async (options, requests) => {
        const { device } = demoDevice();

        await expect(sendHealthSnapshot(options.client, device, "degraded")).resolves.toBe(true);
        await expect(sendHealthSnapshot(options.client, device, "degraded")).resolves.toBe(false);

        expect(requests[0]?.path).toBe("/v1/device/health");
        expect(requests[0]?.headers.authorization).toBe(`Bearer ${device.credential}`);
        expect(requests[0]?.headers["content-type"]).toBe("application/json");
        expect(requests[0]?.body).toBe('{"service":{"state":"degraded"},"version":1}');
      },
    );
    await expect(
      sendHealthSnapshot(
        { address: "127.0.0.1", caCertificate: bundle.ca, port: 1 },
        demoDevice().device,
        "healthy",
      ),
    ).resolves.toBe(false);
  });

  it("reports in, reports its health once, checks for jobs, and is online after its first cycle", async () => {
    const health = [500, 204];
    await withControlPlane(
      ({ path }) =>
        path === "/v1/device/heartbeat"
          ? { status: 204 }
          : path === "/v1/device/health"
            ? { status: health.shift() ?? 500 }
            : { body: { jobs: [] }, status: 200 },
      async (options, requests) => {
        const lines: string[] = [];
        const stop = new AbortController();
        const waits: number[] = [];
        let online = 0;

        await runDemoDevice(options.client, demoDevice(), (line) => lines.push(line), {
          firstDelay: 7,
          onFirstCycle: () => {
            online += 1;
          },
          signal: stop.signal,
          wait: (milliseconds) => {
            waits.push(milliseconds);
            if (waits.length === 4) {
              stop.abort();
            }
            return Promise.resolve();
          },
        });

        expect(requests.map(({ path }) => path)).toEqual([
          "/v1/device/heartbeat",
          "/v1/device/health",
          "/v1/device/jobs/poll",
          "/v1/device/heartbeat",
          "/v1/device/health",
          "/v1/device/jobs/poll",
          "/v1/device/heartbeat",
          "/v1/device/jobs/poll",
        ]);
        expect(online).toBe(1);
        expect(waits[0]).toBe(7);
        // About every minute after a successful cycle (ADR-009).
        for (const wait of waits.slice(1)) {
          expect(wait).toBeGreaterThanOrEqual(50_000);
          expect(wait).toBeLessThanOrEqual(70_000);
        }
        expect(lines).toEqual([
          "Cold storage unit: health snapshot not accepted; it is sent again at the next cycle",
          "Cold storage unit: online, health degraded",
        ]);
      },
    );
  });

  it("stops when its credential is rejected", async () => {
    await withControlPlane(
      () => ({ status: 401 }),
      async (options, requests) => {
        const lines: string[] = [];
        let online = false;

        await runDemoDevice(options.client, demoDevice(), (line) => lines.push(line), {
          firstDelay: 0,
          onFirstCycle: () => {
            online = true;
          },
          signal: new AbortController().signal,
          wait: () => Promise.resolve(),
        });

        expect(requests.map(({ path }) => path)).toEqual(["/v1/device/heartbeat"]);
        expect(online).toBe(false);
        expect(lines).toEqual([
          "Cold storage unit: heartbeat rejected: the credential was revoked or replaced by recovery",
        ]);
      },
    );
  });
});

describe("development demo", () => {
  it("is ready once every device is online, and runs the job that needs no approval", async () => {
    const plane = new FakeControlPlane();
    const readyPath = join(temporaryDirectory(), "ready");
    await withControlPlane(plane.route, async (options, requests) => {
      const lines: string[] = [];
      const stop = new AbortController();
      const running = runDemo(options, (line) => lines.push(line), stop.signal, {
        firstDelay: 0,
        now: () => Date.now(),
        readyPath,
        // The first delay passes at once; then every device waits until stopped.
        wait: (milliseconds, signal) =>
          milliseconds === 0 ? Promise.resolve() : untilAborted(signal),
      });

      for (
        let attempt = 0;
        attempt < 500 && !lines.some((line) => line.startsWith("demo ready"));
        attempt += 1
      ) {
        await new Promise((tick) => setTimeout(tick, 10));
      }
      expect(existsSync(readyPath)).toBe(true);
      expect(lines.filter((line) => line.startsWith("demo ready"))).toEqual([
        "demo ready: 3 devices online",
      ]);
      expect(lines).toContain(`Cold storage unit: job ${plane.job} succeeded`);
      expect(plane.jobState).toBe("succeeded");
      expectMarkersAbsent(lines, plane.secrets(requests));

      stop.abort();
      await expect(running).rejects.toThrow("stopped");
    });
  });
});
