import { EventEmitter } from "node:events";
import { inspect } from "node:util";

import { describe, expect, it, vi } from "vitest";

import {
  DEVICE_SIMULATOR_CA_CERTIFICATE_PATH,
  DEVICE_SIMULATOR_CREDENTIAL_PATH,
  DEVICE_SIMULATOR_HOSTNAME,
  DEVICE_SIMULATOR_PORT,
  deviceHeartbeatSimulatorSuccessMessage,
  runDeviceHeartbeatSimulator,
} from "../../src/device-heartbeat/simulator.js";

import { asRecord } from "./support.js";

const credentialId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const safeFailureMessage = "device heartbeat simulator failed";
const maximumSyntheticFileSize = 16 * 1024 * 1024;

type FileMetadata = Readonly<{
  readonly ctimeMs: number;
  readonly dev: number;
  readonly gid: number;
  readonly ino: number;
  readonly mode: number;
  readonly mtimeMs: number;
  readonly nlink: number;
  readonly size: number;
  readonly uid: number;
  readonly isFile: () => boolean;
  readonly isSymbolicLink: () => boolean;
}>;

type SimulatorOverrides = Readonly<{
  readonly httpsRequest?: (
    options: Readonly<Record<string, unknown>>,
    onResponse: (response: SimulatedResponse) => void,
  ) => SimulatedRequest;
  readonly lstat?: (path: string) => FileMetadata;
  readonly readFile?: (path: string) => Buffer;
}>;

type SimulatorRunner = (overrides?: SimulatorOverrides) => Promise<void>;

type FileMetadataChanges = Readonly<{
  readonly ctimeMs?: number;
  readonly dev?: number;
  readonly gid?: number;
  readonly ino?: number;
  readonly isFile?: () => boolean;
  readonly isSymbolicLink?: () => boolean;
  readonly mode?: number;
  readonly mtimeMs?: number;
  readonly nlink?: number;
  readonly size?: number;
  readonly uid?: number;
}>;

type MetadataSnapshots = Readonly<{
  readonly caFinal: FileMetadata;
  readonly caInitial: FileMetadata;
  readonly credentialFinal: FileMetadata;
  readonly credentialInitial: FileMetadata;
}>;

type InputFailureCase = Readonly<{
  readonly caFactory?: () => Buffer;
  readonly caReadFailure?: boolean;
  readonly credentialFactory?: () => Buffer;
  readonly marker: string;
  readonly metadata?: (credentialSize: number, caSize: number) => MetadataSnapshots;
  readonly name: string;
}>;

type NetworkFailureKind =
  | "request-error"
  | "response-body"
  | "response-error"
  | "status"
  | "synchronous-throw"
  | "timeout"
  | "tls-error";

class SimulatedResponse extends EventEmitter {
  resumeCalls = 0;

  constructor(readonly statusCode: number) {
    super();
  }

  resume(): this {
    this.resumeCalls += 1;
    return this;
  }
}

class SimulatedRequest extends EventEmitter {
  readonly destroyErrors: unknown[] = [];
  readonly endArguments: unknown[][] = [];
  readonly timeoutValues: number[] = [];
  readonly writeArguments: unknown[][] = [];
  private readonly timeoutCallbacks: Array<() => void> = [];

  destroy(error?: Error): this {
    this.destroyErrors.push(error);
    return this;
  }

  end(...arguments_: unknown[]): this {
    this.endArguments.push(arguments_);
    return this;
  }

  setTimeout(timeout: number, callback?: () => void): this {
    this.timeoutValues.push(timeout);
    if (callback !== undefined) {
      this.timeoutCallbacks.push(callback);
    }
    return this;
  }

  triggerTimeout(): void {
    for (const callback of this.timeoutCallbacks) {
      callback();
    }
    this.emit("timeout");
  }

  write(...arguments_: unknown[]): boolean {
    this.writeArguments.push(arguments_);
    return true;
  }
}

function expectedProcessIdentity(): Readonly<{ gid: number; uid: number }> {
  const uid = process.getuid?.();
  const gid = process.getgid?.();

  if (uid === undefined || gid === undefined) {
    throw new Error("simulator tests require a POSIX process identity");
  }

  return { gid, uid };
}

function createFileMetadata(
  size: number,
  mode: number,
  changes: FileMetadataChanges = {},
): FileMetadata {
  const { gid, uid } = expectedProcessIdentity();

  return {
    ctimeMs: changes.ctimeMs ?? 1_700_000_000_000,
    dev: changes.dev ?? 71,
    gid: changes.gid ?? gid,
    ino: changes.ino ?? 91,
    isFile: changes.isFile ?? (() => true),
    isSymbolicLink: changes.isSymbolicLink ?? (() => false),
    mode: changes.mode ?? mode,
    mtimeMs: changes.mtimeMs ?? 1_700_000_000_000,
    nlink: changes.nlink ?? 1,
    size: changes.size ?? size,
    uid: changes.uid ?? uid,
  };
}

function changeMetadata(metadata: FileMetadata, changes: FileMetadataChanges): FileMetadata {
  return createFileMetadata(metadata.size, metadata.mode, {
    ctimeMs: metadata.ctimeMs,
    dev: metadata.dev,
    gid: metadata.gid,
    ino: metadata.ino,
    isFile: metadata.isFile,
    isSymbolicLink: metadata.isSymbolicLink,
    mode: metadata.mode,
    mtimeMs: metadata.mtimeMs,
    nlink: metadata.nlink,
    size: metadata.size,
    uid: metadata.uid,
    ...changes,
  });
}

function stableMetadata(credentialSize: number, caSize: number): MetadataSnapshots {
  const credential = createFileMetadata(credentialSize, 0o100600, { ino: 101 });
  const ca = createFileMetadata(caSize, 0o100644, { ino: 102 });

  return {
    caFinal: ca,
    caInitial: ca,
    credentialFinal: credential,
    credentialInitial: credential,
  };
}

function createCanonicalRecord(): string {
  const secret = Buffer.alloc(32, 41);

  try {
    return `${credentialId}.${secret.toString("base64url")}`;
  } finally {
    secret.fill(0);
  }
}

function expectSafeFailure(error: unknown, markers: readonly string[]): void {
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) {
    throw new Error("simulator failure was not an Error");
  }

  expect(error.name).toBe("Error");
  expect(error.message).toBe(safeFailureMessage);
  expect(Object.hasOwn(error, "cause")).toBe(false);

  const encoded = JSON.stringify(error) ?? "";
  const printed = inspect(error);
  for (const marker of markers) {
    expect(encoded).not.toContain(marker);
    expect(printed).not.toContain(marker);
    expect(error.message).not.toContain(marker);
  }
}

async function captureFailure(operation: () => Promise<void>): Promise<unknown> {
  try {
    await operation();
  } catch (error) {
    return error;
  }

  throw new Error("simulator operation unexpectedly succeeded");
}

function expectExactHttpsOptions(options: unknown, credentialRecord: string, ca: Buffer): void {
  const requestOptions = asRecord(options, "HTTPS request options");
  const headers = asRecord(requestOptions.headers, "HTTPS request headers");

  expect(Object.keys(requestOptions).sort()).toEqual([
    "agent",
    "ca",
    "headers",
    "hostname",
    "method",
    "path",
    "port",
    "rejectUnauthorized",
    "servername",
    "timeout",
  ]);
  expect(Object.keys(headers).sort()).toEqual(["Authorization", "Content-Length"]);
  expect(requestOptions.hostname).toBe(DEVICE_SIMULATOR_HOSTNAME);
  expect(requestOptions.servername).toBe(DEVICE_SIMULATOR_HOSTNAME);
  expect(requestOptions.port).toBe(DEVICE_SIMULATOR_PORT);
  expect(requestOptions.method).toBe("POST");
  expect(requestOptions.path).toBe("/v1/device/heartbeat");
  expect(requestOptions.agent).toBe(false);
  expect(requestOptions.ca).toBe(ca);
  expect(requestOptions.rejectUnauthorized).toBe(true);
  expect(typeof requestOptions.timeout).toBe("number");
  expect(requestOptions.timeout).toBeGreaterThan(0);
  expect(requestOptions.timeout).toBeLessThanOrEqual(10_000);
  expect(headers).toEqual({
    Authorization: `Bearer ${credentialRecord}`,
    "Content-Length": "0",
  });

  for (const forbiddenOption of [
    "auth",
    "checkServerIdentity",
    "cookie",
    "form",
    "host",
    "pathQuery",
    "protocol",
    "query",
    "rejectUnauthorized",
  ]) {
    if (forbiddenOption === "rejectUnauthorized") {
      expect(requestOptions.rejectUnauthorized).not.toBe(false);
    } else {
      expect(requestOptions).not.toHaveProperty(forbiddenOption);
    }
  }
}

const runSimulator = runDeviceHeartbeatSimulator as unknown as SimulatorRunner;

describe("one-shot validated device heartbeat simulator", () => {
  it("formats only a canonical contract device ID and never echoes hostile environment text", () => {
    const canonicalDeviceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    expect(deviceHeartbeatSimulatorSuccessMessage(undefined)).toBe("device heartbeat accepted\n");
    expect(deviceHeartbeatSimulatorSuccessMessage("")).toBe("device heartbeat accepted\n");
    expect(deviceHeartbeatSimulatorSuccessMessage(canonicalDeviceId)).toBe(
      `heartbeat accepted for ${canonicalDeviceId}\n`,
    );
    for (const hostileValue of [
      "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
      "not-a-device-id",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb\nsecret-marker",
    ]) {
      expect(() => deviceHeartbeatSimulatorSuccessMessage(hostileValue)).toThrow(
        safeFailureMessage,
      );
    }
  });

  it("validates stable mounted files, posts exactly one empty trusted request, and clears the credential buffer", async () => {
    const credentialRecord = createCanonicalRecord();
    const credential = Buffer.from(credentialRecord, "ascii");
    const ca = Buffer.from("synthetic-control-plane-ca-certificate", "ascii");
    const snapshots = stableMetadata(credential.byteLength, ca.byteLength);
    const lstatPaths: string[] = [];
    const readPaths: string[] = [];
    const request = new SimulatedRequest();
    const response = new SimulatedResponse(204);
    let requestCalls = 0;
    let capturedOptions: unknown;
    const stdoutWrite = vi.spyOn(process.stdout, "write");
    const stderrWrite = vi.spyOn(process.stderr, "write");

    try {
      await expect(
        runSimulator({
          httpsRequest: (options, onResponse): SimulatedRequest => {
            requestCalls += 1;
            capturedOptions = options;
            queueMicrotask(() => {
              onResponse(response);
              queueMicrotask(() => response.emit("end"));
            });
            return request;
          },
          lstat: (path: string): FileMetadata => {
            lstatPaths.push(path);
            const pathCalls = lstatPaths.filter((candidate) => candidate === path).length;
            if (path === DEVICE_SIMULATOR_CREDENTIAL_PATH) {
              return pathCalls === 1 ? snapshots.credentialInitial : snapshots.credentialFinal;
            }
            if (path === DEVICE_SIMULATOR_CA_CERTIFICATE_PATH) {
              return pathCalls === 1 ? snapshots.caInitial : snapshots.caFinal;
            }
            throw new Error("simulator-lstat-unexpected-path-marker");
          },
          readFile: (path: string): Buffer => {
            readPaths.push(path);
            if (path === DEVICE_SIMULATOR_CREDENTIAL_PATH) {
              return credential;
            }
            if (path === DEVICE_SIMULATOR_CA_CERTIFICATE_PATH) {
              return ca;
            }
            throw new Error("simulator-read-unexpected-path-marker");
          },
        }),
      ).resolves.toBeUndefined();

      expect(DEVICE_SIMULATOR_CREDENTIAL_PATH).toBe("/run/secrets/device-credential");
      expect(DEVICE_SIMULATOR_CA_CERTIFICATE_PATH).toBe(
        "/run/secrets/heartbeat-tls-ca/certificate",
      );
      expect(DEVICE_SIMULATOR_HOSTNAME).toBe("control-plane");
      expect(DEVICE_SIMULATOR_PORT).toBe(8443);
      expect(lstatPaths).toEqual([
        DEVICE_SIMULATOR_CREDENTIAL_PATH,
        DEVICE_SIMULATOR_CA_CERTIFICATE_PATH,
        DEVICE_SIMULATOR_CREDENTIAL_PATH,
        DEVICE_SIMULATOR_CA_CERTIFICATE_PATH,
      ]);
      expect(readPaths).toHaveLength(2);
      expect([...readPaths].sort()).toEqual(
        [DEVICE_SIMULATOR_CREDENTIAL_PATH, DEVICE_SIMULATOR_CA_CERTIFICATE_PATH].sort(),
      );
      expect(requestCalls).toBe(1);
      expectExactHttpsOptions(capturedOptions, credentialRecord, ca);
      expect(request.endArguments).toEqual([[]]);
      expect(request.writeArguments).toEqual([]);
      expect(request.destroyErrors).toEqual([]);
      expect(response.resumeCalls).toBe(1);
      expect(credential.every((byte) => byte === 0)).toBe(true);
      expect(stdoutWrite).not.toHaveBeenCalled();
      expect(stderrWrite).not.toHaveBeenCalled();
    } finally {
      stdoutWrite.mockRestore();
      stderrWrite.mockRestore();
      credential.fill(0);
      ca.fill(0);
    }
  });

  it("fails closed before networking for unsafe file state and invalid mounted input", async () => {
    const validRecord = createCanonicalRecord();
    const inputCases: readonly InputFailureCase[] = [
      {
        marker: "simulator-symlink-metadata-marker",
        metadata: (credentialSize, caSize): MetadataSnapshots => {
          const snapshots = stableMetadata(credentialSize, caSize);
          return {
            ...snapshots,
            credentialInitial: changeMetadata(snapshots.credentialInitial, {
              isSymbolicLink: () => true,
            }),
          };
        },
        name: "a symbolic-link credential file",
      },
      {
        marker: "simulator-non-regular-metadata-marker",
        metadata: (credentialSize, caSize): MetadataSnapshots => {
          const snapshots = stableMetadata(credentialSize, caSize);
          return {
            ...snapshots,
            caInitial: changeMetadata(snapshots.caInitial, { isFile: () => false }),
          };
        },
        name: "a non-regular CA certificate file",
      },
      {
        marker: "simulator-credential-mode-marker",
        metadata: (credentialSize, caSize): MetadataSnapshots => {
          const snapshots = stableMetadata(credentialSize, caSize);
          return {
            ...snapshots,
            credentialInitial: changeMetadata(snapshots.credentialInitial, { mode: 0o100640 }),
          };
        },
        name: "an incorrectly permissive credential mode",
      },
      {
        marker: "simulator-ca-mode-marker",
        metadata: (credentialSize, caSize): MetadataSnapshots => {
          const snapshots = stableMetadata(credentialSize, caSize);
          return {
            ...snapshots,
            caInitial: changeMetadata(snapshots.caInitial, { mode: 0o100600 }),
          };
        },
        name: "an incorrectly restrictive CA certificate mode",
      },
      {
        marker: "simulator-uid-marker",
        metadata: (credentialSize, caSize): MetadataSnapshots => {
          const snapshots = stableMetadata(credentialSize, caSize);
          return {
            ...snapshots,
            credentialInitial: changeMetadata(snapshots.credentialInitial, {
              uid: snapshots.credentialInitial.uid + 1,
            }),
          };
        },
        name: "a credential owned by a different UID",
      },
      {
        marker: "simulator-gid-marker",
        metadata: (credentialSize, caSize): MetadataSnapshots => {
          const snapshots = stableMetadata(credentialSize, caSize);
          return {
            ...snapshots,
            caInitial: changeMetadata(snapshots.caInitial, { gid: snapshots.caInitial.gid + 1 }),
          };
        },
        name: "a CA certificate owned by a different GID",
      },
      {
        marker: "simulator-link-count-marker",
        metadata: (credentialSize, caSize): MetadataSnapshots => {
          const snapshots = stableMetadata(credentialSize, caSize);
          return {
            ...snapshots,
            credentialInitial: changeMetadata(snapshots.credentialInitial, { nlink: 2 }),
          };
        },
        name: "a multiply linked credential file",
      },
      {
        marker: "simulator-device-change-marker",
        metadata: (credentialSize, caSize): MetadataSnapshots => {
          const snapshots = stableMetadata(credentialSize, caSize);
          return {
            ...snapshots,
            credentialFinal: changeMetadata(snapshots.credentialInitial, {
              dev: snapshots.credentialInitial.dev + 1,
            }),
          };
        },
        name: "a credential device change after reading",
      },
      {
        marker: "simulator-inode-change-marker",
        metadata: (credentialSize, caSize): MetadataSnapshots => {
          const snapshots = stableMetadata(credentialSize, caSize);
          return {
            ...snapshots,
            caFinal: changeMetadata(snapshots.caInitial, { ino: snapshots.caInitial.ino + 1 }),
          };
        },
        name: "a CA certificate inode change after reading",
      },
      {
        marker: "simulator-size-change-marker",
        metadata: (credentialSize, caSize): MetadataSnapshots => {
          const snapshots = stableMetadata(credentialSize, caSize);
          return {
            ...snapshots,
            credentialFinal: changeMetadata(snapshots.credentialInitial, {
              size: snapshots.credentialInitial.size + 1,
            }),
          };
        },
        name: "a credential size change after reading",
      },
      {
        credentialFactory: (): Buffer => Buffer.alloc(0),
        marker: "simulator-empty-credential-marker",
        name: "an empty credential file",
      },
      {
        caFactory: (): Buffer => Buffer.alloc(0),
        marker: "simulator-empty-ca-marker",
        name: "an empty CA certificate file",
      },
      {
        credentialFactory: (): Buffer => Buffer.alloc(maximumSyntheticFileSize, 0x41),
        marker: "simulator-oversized-credential-marker",
        name: "an oversized credential file",
      },
      {
        caFactory: (): Buffer => Buffer.alloc(maximumSyntheticFileSize, 0x41),
        marker: "simulator-oversized-ca-marker",
        name: "an oversized CA certificate file",
      },
      {
        credentialFactory: (): Buffer => Buffer.from(`${validRecord}é`, "utf8"),
        marker: "simulator-non-ascii-credential-marker",
        name: "a non-ASCII credential record",
      },
      {
        credentialFactory: (): Buffer => Buffer.from(`${validRecord}\n`, "ascii"),
        marker: "simulator-newline-credential-marker",
        name: "a credential record with a newline",
      },
      {
        credentialFactory: (): Buffer =>
          Buffer.from("simulator-malformed-credential-marker", "ascii"),
        marker: "simulator-malformed-credential-marker",
        name: "a malformed credential record",
      },
      {
        credentialFactory: (): Buffer =>
          Buffer.from(validRecord.replace(credentialId, credentialId.toUpperCase()), "ascii"),
        marker: "simulator-noncanonical-credential-marker",
        name: "a noncanonical uppercase credential identifier",
      },
      {
        credentialFactory: (): Buffer => Buffer.from(`${validRecord}=`, "ascii"),
        marker: "simulator-padded-credential-marker",
        name: "a padded credential secret",
      },
      {
        credentialFactory: (): Buffer => {
          const tooShortSecret = Buffer.alloc(31, 13);
          try {
            return Buffer.from(`${credentialId}.${tooShortSecret.toString("base64url")}`, "ascii");
          } finally {
            tooShortSecret.fill(0);
          }
        },
        marker: "simulator-short-credential-marker",
        name: "a too-short credential secret",
      },
      {
        caReadFailure: true,
        marker: "simulator-ca-reader-marker",
        name: "a CA certificate read failure",
      },
    ];

    for (const inputCase of inputCases) {
      const credential = inputCase.credentialFactory?.() ?? Buffer.from(validRecord, "ascii");
      const ca = inputCase.caFactory?.() ?? Buffer.from("synthetic-control-plane-ca", "ascii");
      const snapshots =
        inputCase.metadata?.(credential.byteLength, ca.byteLength) ??
        stableMetadata(credential.byteLength, ca.byteLength);
      const lstatCalls = new Map<string, number>();
      const readPaths: string[] = [];
      let credentialRead = false;
      let requestCalls = 0;

      try {
        const failure = await captureFailure(() =>
          runSimulator({
            httpsRequest: (): SimulatedRequest => {
              requestCalls += 1;
              throw new Error("simulator-request-must-not-run-marker");
            },
            lstat: (path: string): FileMetadata => {
              const calls = lstatCalls.get(path) ?? 0;
              lstatCalls.set(path, calls + 1);
              if (path === DEVICE_SIMULATOR_CREDENTIAL_PATH) {
                return calls === 0 ? snapshots.credentialInitial : snapshots.credentialFinal;
              }
              if (path === DEVICE_SIMULATOR_CA_CERTIFICATE_PATH) {
                return calls === 0 ? snapshots.caInitial : snapshots.caFinal;
              }
              throw new Error(inputCase.marker);
            },
            readFile: (path: string): Buffer => {
              readPaths.push(path);
              if (path === DEVICE_SIMULATOR_CREDENTIAL_PATH) {
                credentialRead = true;
                return credential;
              }
              if (path === DEVICE_SIMULATOR_CA_CERTIFICATE_PATH) {
                if (inputCase.caReadFailure) {
                  throw new Error(inputCase.marker);
                }
                return ca;
              }
              throw new Error(inputCase.marker);
            },
          }),
        );

        expectSafeFailure(failure, [
          inputCase.marker,
          validRecord,
          DEVICE_SIMULATOR_CREDENTIAL_PATH,
          DEVICE_SIMULATOR_CA_CERTIFICATE_PATH,
        ]);
        expect(requestCalls, inputCase.name).toBe(0);
        if (credentialRead) {
          expect(
            credential.every((byte) => byte === 0),
            inputCase.name,
          ).toBe(true);
        }
      } finally {
        credential.fill(0);
        ca.fill(0);
      }
    }
  });

  it("normalizes every request, timeout, TLS, and response denial without leaking raw failures", async () => {
    const networkCases: readonly Readonly<{
      readonly kind: NetworkFailureKind;
      readonly marker: string;
      readonly name: string;
    }>[] = [
      {
        kind: "synchronous-throw",
        marker: "simulator-synchronous-request-marker",
        name: "a synchronous HTTPS request throw",
      },
      {
        kind: "request-error",
        marker: "simulator-request-error-marker",
        name: "a request error",
      },
      {
        kind: "timeout",
        marker: "simulator-timeout-marker",
        name: "a request timeout",
      },
      {
        kind: "tls-error",
        marker: "simulator-tls-error-marker",
        name: "a TLS validation error",
      },
      {
        kind: "status",
        marker: "simulator-status-marker",
        name: "a non-204 response status",
      },
      {
        kind: "response-body",
        marker: "simulator-response-body-marker",
        name: "a nonempty response body",
      },
      {
        kind: "response-error",
        marker: "simulator-response-error-marker",
        name: "a response error",
      },
    ];

    for (const networkCase of networkCases) {
      const credential = Buffer.from(createCanonicalRecord(), "ascii");
      const ca = Buffer.from("synthetic-control-plane-ca", "ascii");
      const snapshots = stableMetadata(credential.byteLength, ca.byteLength);
      const request = new SimulatedRequest();
      const response = new SimulatedResponse(networkCase.kind === "status" ? 500 : 204);
      const lstatCalls = new Map<string, number>();
      let requestCalls = 0;

      try {
        const failure = await captureFailure(() =>
          runSimulator({
            httpsRequest: (_options, onResponse): SimulatedRequest => {
              requestCalls += 1;
              if (networkCase.kind === "synchronous-throw") {
                throw new Error(networkCase.marker);
              }

              queueMicrotask(() => {
                if (networkCase.kind === "request-error") {
                  request.emit("error", new Error(networkCase.marker));
                  return;
                }
                if (networkCase.kind === "timeout") {
                  request.triggerTimeout();
                  return;
                }
                if (networkCase.kind === "tls-error") {
                  const tlsError = Object.assign(new Error(networkCase.marker), {
                    code: "DEPTH_ZERO_SELF_SIGNED_CERT",
                  });
                  request.emit("error", tlsError);
                  return;
                }

                onResponse(response);
                queueMicrotask(() => {
                  if (networkCase.kind === "response-body") {
                    response.emit("data", Buffer.from(networkCase.marker, "ascii"));
                    response.emit("end");
                    return;
                  }
                  if (networkCase.kind === "response-error") {
                    response.emit("error", new Error(networkCase.marker));
                    return;
                  }
                  response.emit("end");
                });
              });
              return request;
            },
            lstat: (path: string): FileMetadata => {
              const calls = lstatCalls.get(path) ?? 0;
              lstatCalls.set(path, calls + 1);
              if (path === DEVICE_SIMULATOR_CREDENTIAL_PATH) {
                return calls === 0 ? snapshots.credentialInitial : snapshots.credentialFinal;
              }
              if (path === DEVICE_SIMULATOR_CA_CERTIFICATE_PATH) {
                return calls === 0 ? snapshots.caInitial : snapshots.caFinal;
              }
              throw new Error("simulator-network-lstat-marker");
            },
            readFile: (path: string): Buffer => {
              if (path === DEVICE_SIMULATOR_CREDENTIAL_PATH) {
                return credential;
              }
              if (path === DEVICE_SIMULATOR_CA_CERTIFICATE_PATH) {
                return ca;
              }
              throw new Error("simulator-network-read-marker");
            },
          }),
        );

        expectSafeFailure(failure, [
          networkCase.marker,
          DEVICE_SIMULATOR_CREDENTIAL_PATH,
          DEVICE_SIMULATOR_CA_CERTIFICATE_PATH,
        ]);
        expect(requestCalls, networkCase.name).toBe(1);
        if (networkCase.kind === "synchronous-throw") {
          expect(request.endArguments, networkCase.name).toEqual([]);
        } else {
          expect(request.endArguments, networkCase.name).toEqual([[]]);
          expect(request.writeArguments, networkCase.name).toEqual([]);
          expect(request.destroyErrors.length, networkCase.name).toBeLessThanOrEqual(1);
        }
        expect(
          credential.every((byte) => byte === 0),
          networkCase.name,
        ).toBe(true);
      } finally {
        credential.fill(0);
        ca.fill(0);
      }
    }
  });
});
