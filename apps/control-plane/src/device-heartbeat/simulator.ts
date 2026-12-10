import { lstatSync, readFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { RequestOptions } from "node:https";
import { fileURLToPath } from "node:url";

import { parseDeviceHeartbeatAuthorization } from "./authorization.js";
import { disposeHighEntropySecret, parseCanonicalUuid } from "../device-registration/validation.js";

export const DEVICE_SIMULATOR_CREDENTIAL_PATH = "/run/secrets/device-credential";
// ADR-011: a read-only directory mount of the public CA volume.
export const DEVICE_SIMULATOR_CA_CERTIFICATE_PATH = "/run/secrets/heartbeat-tls-ca/certificate";
export const DEVICE_SIMULATOR_HOSTNAME = "control-plane";
export const DEVICE_SIMULATOR_PORT = 8443;

const CA_CERTIFICATE_MAXIMUM_BYTES = 1024 * 1024;
const CREDENTIAL_MAXIMUM_BYTES = 208;
const REQUEST_TIMEOUT_MS = 10_000;
const SIMULATOR_FAILURE_MESSAGE = "device heartbeat simulator failed";

type MountedFileMetadata = Readonly<{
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

type MountedFileLstat = (path: string) => MountedFileMetadata;
type MountedFileReader = (path: string) => Buffer;
type HttpsRequester = (
  options: RequestOptions,
  onResponse: (response: IncomingMessage) => void,
) => ClientRequest;

export interface DeviceHeartbeatSimulatorOverrides {
  readonly httpsRequest?: HttpsRequester;
  readonly lstat?: MountedFileLstat;
  readonly readFile?: MountedFileReader;
}

type MountedFileSnapshot = Readonly<{
  readonly ctimeMs: number;
  readonly dev: number;
  readonly gid: number;
  readonly ino: number;
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
  readonly mtimeMs: number;
  readonly nlink: number;
  readonly size: number;
  readonly uid: number;
}>;

type ProcessIdentity = Readonly<{
  readonly gid: number;
  readonly uid: number;
}>;

function simulatorFailure(): Error {
  return new Error(SIMULATOR_FAILURE_MESSAGE);
}

function currentProcessIdentity(): ProcessIdentity {
  const uid = process.getuid?.();
  const gid = process.getgid?.();

  if (
    typeof uid !== "number" ||
    typeof gid !== "number" ||
    !Number.isSafeInteger(uid) ||
    !Number.isSafeInteger(gid) ||
    uid < 0 ||
    gid < 0
  ) {
    throw simulatorFailure();
  }

  return { gid, uid };
}

function captureMountedFileSnapshot(metadata: MountedFileMetadata): MountedFileSnapshot {
  return {
    ctimeMs: metadata.ctimeMs,
    dev: metadata.dev,
    gid: metadata.gid,
    ino: metadata.ino,
    isFile: metadata.isFile(),
    isSymbolicLink: metadata.isSymbolicLink(),
    mode: metadata.mode,
    mtimeMs: metadata.mtimeMs,
    nlink: metadata.nlink,
    size: metadata.size,
    uid: metadata.uid,
  };
}

function hasSafeMetadataNumbers(snapshot: MountedFileSnapshot): boolean {
  return (
    Number.isSafeInteger(snapshot.dev) &&
    Number.isSafeInteger(snapshot.gid) &&
    Number.isSafeInteger(snapshot.ino) &&
    Number.isSafeInteger(snapshot.mode) &&
    Number.isSafeInteger(snapshot.nlink) &&
    Number.isSafeInteger(snapshot.size) &&
    Number.isSafeInteger(snapshot.uid) &&
    Number.isFinite(snapshot.ctimeMs) &&
    Number.isFinite(snapshot.mtimeMs)
  );
}

function hasExactPermissions(mode: number, permissions: number): boolean {
  return (mode & 0o7777) === permissions;
}

function validateMountedFile(
  snapshot: MountedFileSnapshot,
  identity: ProcessIdentity,
  permissions: number,
  maximumSize: number,
): void {
  if (
    !hasSafeMetadataNumbers(snapshot) ||
    !snapshot.isFile ||
    snapshot.isSymbolicLink ||
    snapshot.nlink !== 1 ||
    snapshot.uid !== identity.uid ||
    snapshot.gid !== identity.gid ||
    !hasExactPermissions(snapshot.mode, permissions) ||
    snapshot.size < 1 ||
    snapshot.size > maximumSize
  ) {
    throw simulatorFailure();
  }
}

function mountedFilesAreStable(initial: MountedFileSnapshot, final: MountedFileSnapshot): boolean {
  return (
    initial.ctimeMs === final.ctimeMs &&
    initial.dev === final.dev &&
    initial.gid === final.gid &&
    initial.ino === final.ino &&
    initial.isFile === final.isFile &&
    initial.isSymbolicLink === final.isSymbolicLink &&
    initial.mode === final.mode &&
    initial.mtimeMs === final.mtimeMs &&
    initial.nlink === final.nlink &&
    initial.size === final.size &&
    initial.uid === final.uid
  );
}

function readMountedBuffer(
  readFile: MountedFileReader,
  path: string,
  expectedSize: number,
  maximumSize: number,
): Buffer {
  const value = readFile(path);
  if (
    !Buffer.isBuffer(value) ||
    value.byteLength !== expectedSize ||
    value.byteLength < 1 ||
    value.byteLength > maximumSize
  ) {
    throw simulatorFailure();
  }

  return value;
}

function containsOnlyAscii(value: Buffer): boolean {
  for (const byte of value) {
    if (byte > 0x7f) {
      return false;
    }
  }

  return true;
}

function hasNonEmptyResponseData(chunk: unknown): boolean {
  if (typeof chunk === "string") {
    return chunk.length > 0;
  }

  if (chunk instanceof Uint8Array) {
    return chunk.byteLength > 0;
  }

  return true;
}

function defaultLstat(path: string): MountedFileMetadata {
  return lstatSync(path);
}

function defaultReadFile(path: string): Buffer {
  return readFileSync(path);
}

function defaultHttpsRequest(
  options: RequestOptions,
  onResponse: (response: IncomingMessage) => void,
): ClientRequest {
  return httpsRequest(options, onResponse);
}

function sendHeartbeat(
  httpsRequester: HttpsRequester,
  caCertificate: Buffer,
  record: string,
): Promise<void> {
  const options: RequestOptions = {
    agent: false,
    ca: caCertificate,
    headers: {
      Authorization: `Bearer ${record}`,
      "Content-Length": "0",
    },
    hostname: DEVICE_SIMULATOR_HOSTNAME,
    method: "POST",
    path: "/v1/device/heartbeat",
    port: DEVICE_SIMULATOR_PORT,
    rejectUnauthorized: true,
    servername: DEVICE_SIMULATOR_HOSTNAME,
    timeout: REQUEST_TIMEOUT_MS,
  };

  return new Promise<void>((resolve, reject) => {
    let absoluteDeadline: NodeJS.Timeout | undefined;
    let request: ClientRequest | undefined;
    let responseReceived = false;
    let settled = false;
    let destroyedRequest = false;

    const clearAbsoluteDeadline = (): void => {
      if (absoluteDeadline !== undefined) {
        clearTimeout(absoluteDeadline);
        absoluteDeadline = undefined;
      }
    };

    const fail = (): void => {
      if (settled) {
        return;
      }

      settled = true;
      clearAbsoluteDeadline();
      reject(simulatorFailure());
    };
    const succeed = (): void => {
      if (settled) {
        return;
      }

      settled = true;
      clearAbsoluteDeadline();
      resolve();
    };
    const destroyAndFail = (): void => {
      if (settled) {
        return;
      }

      if (!destroyedRequest) {
        destroyedRequest = true;
        try {
          request?.destroy(simulatorFailure());
        } catch {
          // The public result remains the fixed simulator failure.
        }
      }

      fail();
    };
    const onTimeout = (): void => {
      destroyAndFail();
    };
    const onResponse = (response: IncomingMessage): void => {
      if (settled || responseReceived) {
        return;
      }

      responseReceived = true;
      let receivedResponseData = false;
      const statusCode = response.statusCode;

      try {
        response.on("data", (chunk: unknown): void => {
          if (!settled && hasNonEmptyResponseData(chunk)) {
            receivedResponseData = true;
            destroyAndFail();
          }
        });
        response.on("error", destroyAndFail);
        response.on("end", (): void => {
          if (settled) {
            return;
          }

          if (statusCode !== 204 || receivedResponseData) {
            fail();
            return;
          }

          succeed();
        });
        response.resume();
      } catch {
        fail();
      }
    };

    try {
      request = httpsRequester(options, onResponse);
      absoluteDeadline = setTimeout(onTimeout, REQUEST_TIMEOUT_MS);
      absoluteDeadline.unref();
      request.on("error", fail);
      request.on("timeout", onTimeout);
      request.setTimeout(REQUEST_TIMEOUT_MS, onTimeout);
      request.end();
    } catch {
      fail();
    }
  });
}

export async function runDeviceHeartbeatSimulator(
  overrides: DeviceHeartbeatSimulatorOverrides = {},
): Promise<void> {
  const lstat = overrides.lstat ?? defaultLstat;
  const readFile = overrides.readFile ?? defaultReadFile;
  const httpsRequester = overrides.httpsRequest ?? defaultHttpsRequest;
  let credential: Buffer | undefined;
  let caCertificate: Buffer | undefined;

  try {
    const identity = currentProcessIdentity();
    const initialCredentialMetadata = captureMountedFileSnapshot(
      lstat(DEVICE_SIMULATOR_CREDENTIAL_PATH),
    );
    const initialCaCertificateMetadata = captureMountedFileSnapshot(
      lstat(DEVICE_SIMULATOR_CA_CERTIFICATE_PATH),
    );

    validateMountedFile(initialCredentialMetadata, identity, 0o600, CREDENTIAL_MAXIMUM_BYTES);
    validateMountedFile(
      initialCaCertificateMetadata,
      identity,
      0o644,
      CA_CERTIFICATE_MAXIMUM_BYTES,
    );

    credential = readMountedBuffer(
      readFile,
      DEVICE_SIMULATOR_CREDENTIAL_PATH,
      initialCredentialMetadata.size,
      CREDENTIAL_MAXIMUM_BYTES,
    );
    caCertificate = readMountedBuffer(
      readFile,
      DEVICE_SIMULATOR_CA_CERTIFICATE_PATH,
      initialCaCertificateMetadata.size,
      CA_CERTIFICATE_MAXIMUM_BYTES,
    );

    const finalCredentialMetadata = captureMountedFileSnapshot(
      lstat(DEVICE_SIMULATOR_CREDENTIAL_PATH),
    );
    const finalCaCertificateMetadata = captureMountedFileSnapshot(
      lstat(DEVICE_SIMULATOR_CA_CERTIFICATE_PATH),
    );

    validateMountedFile(finalCredentialMetadata, identity, 0o600, CREDENTIAL_MAXIMUM_BYTES);
    validateMountedFile(finalCaCertificateMetadata, identity, 0o644, CA_CERTIFICATE_MAXIMUM_BYTES);
    if (
      !mountedFilesAreStable(initialCredentialMetadata, finalCredentialMetadata) ||
      !mountedFilesAreStable(initialCaCertificateMetadata, finalCaCertificateMetadata)
    ) {
      throw simulatorFailure();
    }

    if (!containsOnlyAscii(credential)) {
      throw simulatorFailure();
    }

    const record = credential.toString("ascii");
    const authorization = parseDeviceHeartbeatAuthorization([`Bearer ${record}`]);
    if (authorization === undefined) {
      throw simulatorFailure();
    }

    try {
      // Parsing validates the opaque credential; the simulator does not use its decoded secret.
    } finally {
      disposeHighEntropySecret(authorization.secret);
    }

    await sendHeartbeat(httpsRequester, caCertificate, record);
  } catch {
    throw simulatorFailure();
  } finally {
    try {
      credential?.fill(0);
    } catch {
      // Cleanup must not disclose or replace the fixed public failure.
    }
    try {
      caCertificate?.fill(0);
    } catch {
      // Cleanup must not disclose or replace the fixed public failure.
    }
  }
}

export function deviceHeartbeatSimulatorSuccessMessage(
  contractDeviceId: string | undefined,
): string {
  if (contractDeviceId === undefined || contractDeviceId.length === 0) {
    return "device heartbeat accepted\n";
  }

  try {
    const parsedDeviceId = parseCanonicalUuid(contractDeviceId);
    if (parsedDeviceId !== contractDeviceId) {
      throw simulatorFailure();
    }
    return `heartbeat accepted for ${parsedDeviceId}\n`;
  } catch {
    throw simulatorFailure();
  }
}

async function runAsMainModule(): Promise<void> {
  try {
    await runDeviceHeartbeatSimulator();
    process.stdout.write(
      deviceHeartbeatSimulatorSuccessMessage(process.env.REMOTEOPS_HEARTBEAT_CONTRACT_DEVICE_ID),
    );
  } catch {
    process.stderr.write("device heartbeat failed\n");
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  void runAsMainModule();
}
