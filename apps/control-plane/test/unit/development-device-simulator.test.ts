import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  DEVICE_ENROLLMENT_REQUEST_PATH,
  DEVICE_HEARTBEAT_REQUEST_PATH,
  DeviceRequestFailure,
  DeviceSimulatorError,
  enrollDevice,
  parseRegistrationMaterial,
  readRegistrationMaterialInput,
  sendHeartbeat,
  type DeviceClientOptions,
} from "../../dev/simulate-device.js";
import { createDeviceJobClient, DEVICE_JOB_POLL_REQUEST_PATH } from "../../dev/simulate-device.js";
import { DeviceBackoff } from "../../dev/device-retry.js";
import { DEVICE_ENROLLMENT_PATH } from "../../src/device-registration/enrollment-routes.js";
import { DEVICE_JOB_POLL_PATH } from "../../src/remote-jobs/device-routes.js";

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const material = {
  materialSecret: "A".repeat(43),
  materialSelector: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
};
const enrolled = {
  credentialId: "1b4e28ba-2fa1-41d2-883f-0016d3cca427",
  deviceId: "6fa459ea-ee8a-4ca4-894e-db77e160355e",
};

interface TlsBundle {
  readonly ca: Buffer;
  readonly certificate: Buffer;
  readonly key: Buffer;
}

interface RecordedRequest {
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
  readonly method: string | undefined;
  readonly url: string | undefined;
}

interface Reply {
  readonly body?: string;
  readonly retryAfter?: string;
  readonly status: number;
}

const bundleDirectories: string[] = [];
let trusted: TlsBundle;
let untrusted: TlsBundle;

function generateBundle(): TlsBundle {
  const directory = mkdtempSync(join(tmpdir(), "remoteops-simulator-tls-"));
  bundleDirectories.push(directory);
  const generated = spawnSync(
    "bash",
    [resolve(repositoryRoot, "tools/heartbeat-certificates/generate.sh")],
    { cwd: directory, encoding: "utf8", timeout: 20_000 },
  );
  if (generated.status !== 0) {
    throw new Error("the TLS fixture could not be generated");
  }
  return {
    ca: readFileSync(join(directory, "ca-certificate")),
    certificate: readFileSync(join(directory, "server-certificate")),
    key: readFileSync(join(directory, "server-private-key")),
  };
}

beforeAll(() => {
  trusted = generateBundle();
  untrusted = generateBundle();
});

afterAll(() => {
  for (const directory of bundleDirectories) {
    rmSync(directory, { force: true, recursive: true });
  }
});

async function withControlPlane(
  replies: readonly Reply[],
  test: (options: DeviceClientOptions, requests: readonly RecordedRequest[]) => Promise<void>,
  caCertificate: Buffer = trusted.ca,
): Promise<void> {
  const requests: RecordedRequest[] = [];
  const server = createServer(
    { cert: trusted.certificate, key: trusted.key },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        requests.push({
          body: Buffer.concat(chunks).toString("utf8"),
          headers: request.headers,
          method: request.method,
          url: request.url,
        });
        const reply = replies[requests.length - 1] ?? { status: 500 };
        response.writeHead(reply.status, {
          ...(reply.body === undefined ? {} : { "content-type": "application/json" }),
          ...(reply.retryAfter === undefined ? {} : { "retry-after": reply.retryAfter }),
        });
        response.end(reply.body);
      });
    },
  );
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  try {
    const { port } = server.address() as AddressInfo;
    await test({ address: "127.0.0.1", caCertificate, port }, requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((closed) => server.close(() => closed()));
  }
}

describe("development device simulator input", () => {
  it("accepts only the issuance response JSON as registration material", () => {
    expect(parseRegistrationMaterial(JSON.stringify(material))).toEqual(material);
    for (const input of [
      "",
      "not json",
      "[]",
      JSON.stringify({ ...material, assetId: enrolled.deviceId }),
      JSON.stringify({ materialSecret: material.materialSecret }),
      JSON.stringify({ ...material, materialSecret: "A".repeat(42) }),
      JSON.stringify({ ...material, materialSecret: `${"A".repeat(42)}+` }),
      JSON.stringify({ ...material, materialSelector: "not-a-uuid" }),
    ]) {
      expect(() => parseRegistrationMaterial(input), input).toThrow(DeviceSimulatorError);
    }
  });

  it("reads the first line of standard input, or all of it before end of input", async () => {
    const line = new PassThrough();
    const firstLine = readRegistrationMaterialInput(line);
    line.write('{"a":1}\nignored');
    await expect(firstLine).resolves.toBe('{"a":1}');

    const piped = new PassThrough();
    const wholeInput = readRegistrationMaterialInput(piped);
    piped.end('{"a":1}');
    await expect(wholeInput).resolves.toBe('{"a":1}');

    const oversized = new PassThrough();
    const tooLarge = readRegistrationMaterialInput(oversized);
    oversized.write("A".repeat(1025));
    await expect(tooLarge).rejects.toThrow(DeviceSimulatorError);
  });
});

describe("development device simulator enrollment", () => {
  it("enrolls over verified HTTPS with a device-generated credential secret", async () => {
    expect(DEVICE_ENROLLMENT_REQUEST_PATH).toBe(DEVICE_ENROLLMENT_PATH);
    await withControlPlane(
      [{ body: JSON.stringify(enrolled), status: 201 }],
      async (options, requests) => {
        const device = await enrollDevice(options, material);

        expect(requests).toHaveLength(1);
        const [request] = requests;
        expect(request?.method).toBe("POST");
        expect(request?.url).toBe("/v1/device/enrollment");
        expect(request?.headers.authorization).toBe(
          `Bearer ${material.materialSelector}.${material.materialSecret}`,
        );
        expect(request?.headers["content-type"]).toBe("application/json");
        expect(request?.headers["content-length"]).toBe(
          String(Buffer.byteLength(request?.body ?? "")),
        );
        expect(request?.headers["transfer-encoding"]).toBeUndefined();

        const body = JSON.parse(request?.body ?? "{}") as Record<string, string>;
        expect(Object.keys(body).sort()).toEqual(["deviceCredentialSecret", "enrollmentAttemptId"]);
        expect(body.enrollmentAttemptId).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect(body.deviceCredentialSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(device).toEqual({
          credential: `${enrolled.credentialId}.${body.deviceCredentialSecret}`,
          ...enrolled,
        });
      },
    );
  });

  it("retries an unavailable control plane with the same attempt and secret", async () => {
    const waits: number[] = [];
    await withControlPlane(
      [{ status: 503 }, { body: JSON.stringify(enrolled), status: 200 }],
      async (options, requests) => {
        const device = await enrollDevice(
          options,
          material,
          (milliseconds) => {
            waits.push(milliseconds);
            return Promise.resolve();
          },
          new DeviceBackoff(() => 0.5),
        );

        expect(device.deviceId).toBe(enrolled.deviceId);
        expect(waits).toEqual([1_000]);
        expect(requests).toHaveLength(2);
        expect(requests[1]?.body).toBe(requests[0]?.body);
        expect(requests[1]?.headers.authorization).toBe(requests[0]?.headers.authorization);
      },
    );
  });

  it("retries a busy control plane with backoff, honouring a longer Retry-After", async () => {
    const waits: number[] = [];
    await withControlPlane(
      [
        { retryAfter: "7", status: 429 },
        { status: 503 },
        { body: JSON.stringify(enrolled), status: 201 },
      ],
      async (options, requests) => {
        const device = await enrollDevice(
          options,
          material,
          (milliseconds) => {
            waits.push(milliseconds);
            return Promise.resolve();
          },
          new DeviceBackoff(() => 0.5),
        );

        expect(device.deviceId).toBe(enrolled.deviceId);
        expect(waits).toEqual([7_000, 2_000]);
        expect(new Set(requests.map((request) => request.body)).size).toBe(1);
      },
    );
  });

  it("gives up after six attempts against an unavailable control plane", async () => {
    const waits: number[] = [];
    await withControlPlane(
      Array.from({ length: 6 }, () => ({ status: 503 })),
      async (options, requests) => {
        await expect(
          enrollDevice(
            options,
            material,
            (milliseconds) => {
              waits.push(milliseconds);
              return Promise.resolve();
            },
            new DeviceBackoff(() => 0.999),
          ),
        ).rejects.toThrow("unreachable, unavailable or not trusted");
        expect(requests).toHaveLength(6);
        expect(waits).toEqual([1_998, 3_996, 7_992, 15_984, 31_968]);
      },
    );
  });

  it("stops without retrying when the control plane rejects the request", async () => {
    for (const [reply, message] of [
      [{ status: 401 }, "rejected the registration material"],
      [{ status: 400 }, "enrollment failed with HTTP 400"],
      [{ body: '{"credentialId":"x"}', status: 201 }, "unexpected enrollment response"],
    ] as const) {
      await withControlPlane([reply], async (options, requests) => {
        await expect(enrollDevice(options, material, () => Promise.resolve())).rejects.toThrow(
          message,
        );
        expect(requests).toHaveLength(1);
      });
    }
  });

  it("refuses a control plane whose certificate the development CA did not sign", async () => {
    await withControlPlane(
      [{ body: JSON.stringify(enrolled), status: 201 }],
      async (options, requests) => {
        await expect(enrollDevice(options, material, () => Promise.resolve())).rejects.toThrow(
          "unreachable, unavailable or not trusted",
        );
        expect(requests).toHaveLength(0);
      },
      untrusted.ca,
    );
  });
});

describe("development device simulator heartbeats", () => {
  it("tells retryable failures, with Retry-After, from refusals", async () => {
    const device = { ...enrolled, credential: `${enrolled.credentialId}.${"B".repeat(43)}` };
    await withControlPlane(
      [{ status: 400 }, { retryAfter: "9", status: 503 }, { status: 429 }, { status: 409 }],
      async (options) => {
        expect(await sendHeartbeat(options, device)).toEqual({ outcome: "refused" });
        expect(await sendHeartbeat(options, device)).toEqual({
          outcome: "failed",
          retryAfterMilliseconds: 9_000,
        });
        expect(await sendHeartbeat(options, device)).toEqual({ outcome: "failed" });
        expect(await sendHeartbeat(options, device)).toEqual({ outcome: "refused" });
      },
    );
  });

  it("sends heartbeats with the in-memory credential and reports rejection", async () => {
    expect(DEVICE_HEARTBEAT_REQUEST_PATH).toBe("/v1/device/heartbeat");
    const device = { ...enrolled, credential: `${enrolled.credentialId}.${"B".repeat(43)}` };
    await withControlPlane(
      [{ status: 204 }, { status: 401 }, { status: 500 }],
      async (options, requests) => {
        expect(await sendHeartbeat(options, device)).toEqual({ outcome: "accepted" });
        expect(await sendHeartbeat(options, device)).toEqual({ outcome: "rejected" });
        expect(await sendHeartbeat(options, device)).toEqual({ outcome: "failed" });

        expect(requests[0]?.method).toBe("POST");
        expect(requests[0]?.url).toBe("/v1/device/heartbeat");
        expect(requests[0]?.headers.authorization).toBe(`Bearer ${device.credential}`);
        expect(requests[0]?.headers["content-length"]).toBe("0");
        expect(requests[0]?.body).toBe("");
      },
    );
  });
});

describe("development device job client", () => {
  const device = { ...enrolled, credential: `${enrolled.credentialId}.${"B".repeat(43)}` };
  const jobId = "9b2a6e4c-1c1f-4a9e-8d63-0f2a5b7c8d9e";

  it("polls, starts and reports with the device credential and exact framing", async () => {
    expect(DEVICE_JOB_POLL_REQUEST_PATH).toBe(DEVICE_JOB_POLL_PATH);
    const delivered = {
      expiresAt: "2026-11-29T13:00:00.000Z",
      jobId,
      operationKey: "development-simulated-operation",
      operationRevision: 1,
      resultContract: { key: "development-simulated-result", revision: 1 },
      runbookId: "5eed0000-0000-4000-8000-00000000c001",
      runbookVersion: 1,
    };
    const result = {
      contract: delivered.resultContract,
      data: { durationMilliseconds: 0, simulatedEffect: "recorded" },
    };
    await withControlPlane(
      [
        { body: JSON.stringify({ jobs: [delivered] }), status: 200 },
        { body: JSON.stringify({ decision: "reject", reason: "revoked" }), status: 200 },
        { body: JSON.stringify({ error: "conflict" }), status: 409 },
        { body: JSON.stringify({ error: "invalid request" }), status: 400 },
      ],
      async (options, requests) => {
        const client = createDeviceJobClient(options, device);
        await expect(client.poll()).resolves.toEqual([
          {
            jobId,
            operationKey: "development-simulated-operation",
            operationRevision: 1,
            resultContract: delivered.resultContract,
          },
        ]);
        await expect(client.start(jobId, "C".repeat(22))).resolves.toEqual({
          decision: "reject",
          reason: "revoked",
        });
        const report = {
          executionAttemptId: "C".repeat(22),
          outcome: "succeeded",
          result,
        } as const;
        await expect(client.reportOutcome(jobId, report)).resolves.toBe("final");
        // A refused result is not final: the device then reports `ambiguous`.
        await expect(client.reportOutcome(jobId, report)).resolves.toBe("result-refused");

        expect(requests.map((request) => [request.method, request.url])).toEqual([
          ["POST", "/v1/device/jobs/poll"],
          ["POST", `/v1/device/jobs/${jobId}/start`],
          ["POST", `/v1/device/jobs/${jobId}/outcome`],
          ["POST", `/v1/device/jobs/${jobId}/outcome`],
        ]);
        for (const request of requests) {
          expect(request.headers.authorization).toBe(`Bearer ${device.credential}`);
        }
        expect(requests[0]?.headers["content-length"]).toBe("0");
        expect(requests[0]?.headers["content-type"]).toBeUndefined();
        expect(JSON.parse(requests[1]?.body ?? "{}")).toEqual({
          executionAttemptId: "C".repeat(22),
        });
        expect(requests[2]?.headers["content-type"]).toBe("application/json");
        expect(JSON.parse(requests[2]?.body ?? "{}")).toEqual(report);
      },
    );
  });

  it("fails on unexpected responses so the cycle retries later", async () => {
    await withControlPlane(
      [
        { body: JSON.stringify({ jobs: [{ jobId: "not-a-uuid" }] }), status: 200 },
        { body: JSON.stringify({ error: "unauthenticated" }), status: 401 },
        { status: 500 },
        { body: JSON.stringify({ error: "invalid request" }), status: 400 },
      ],
      async (options) => {
        const client = createDeviceJobClient(options, device);
        await expect(client.poll()).rejects.toThrow("job poll failed");
        await expect(client.start(jobId, "C".repeat(22))).rejects.toThrow(
          "job start failed with HTTP 401",
        );
        await expect(client.reportOutcome(jobId, { outcome: "declined" })).rejects.toThrow(
          "job outcome report failed with HTTP 500",
        );
        // A 400 without a result is a protocol failure, not a refused result.
        await expect(
          client.reportOutcome(jobId, { executionAttemptId: "C".repeat(22), outcome: "ambiguous" }),
        ).rejects.toThrow("job outcome report failed with HTTP 400");
      },
    );
  });

  it("marks busy or unavailable answers and network errors retryable, and refusals not", async () => {
    await withControlPlane(
      [
        { retryAfter: "5", status: 503 },
        { status: 429 },
        { body: JSON.stringify({ error: "conflict" }), status: 400 },
        { body: JSON.stringify({ jobs: [] }), status: 200 },
      ],
      async (options) => {
        const client = createDeviceJobClient(options, device);
        await expect(client.poll()).rejects.toMatchObject({
          retryAfterMilliseconds: 5_000,
          retryable: true,
        });
        await expect(client.start(jobId, "C".repeat(22))).rejects.toMatchObject({
          retryable: true,
        });
        await expect(
          client.reportOutcome(jobId, { executionAttemptId: "C".repeat(22), outcome: "ambiguous" }),
        ).rejects.toMatchObject({ retryable: false });
        await expect(client.poll()).resolves.toEqual([]);
      },
    );

    const unreachable = createDeviceJobClient(
      { address: "127.0.0.1", caCertificate: trusted.ca, port: 1 },
      device,
    );
    await expect(unreachable.poll()).rejects.toBeInstanceOf(DeviceRequestFailure);
    await expect(unreachable.poll()).rejects.toMatchObject({ retryable: true });
  });
});
