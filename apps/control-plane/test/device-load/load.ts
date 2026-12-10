/**
 * ADR-009: the device load harness, run by
 * `./scripts/control-plane device-load` with the heartbeat contract's
 * disposable database, fixture pepper and containers.
 *
 * - `setup <count>` runs in the fixture-setup container. It enrols <count>
 *   synthetic devices through the registration services and writes their
 *   credentials to the contract's private output directory, one record per
 *   line, like the contract's single fixture credential.
 * - `run <count>` runs in the device-simulator container. It drives those
 *   devices over TLS, opening a new connection per request as the simulator
 *   does, and prints a report of counts and timings that ends with the
 *   acceptance verdict.
 * - `summaries` runs in the device-simulator container, without credentials,
 *   once the control plane has stopped. It reads the control plane's
 *   `device-ingress-summary` log events on standard input and prints their
 *   figures.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import type { Pool } from "pg";

import { createRuntimePool } from "../../src/database/runtime-pool.js";
import {
  DEVICE_SIMULATOR_CA_CERTIFICATE_PATH,
  DEVICE_SIMULATOR_CREDENTIAL_PATH,
  DEVICE_SIMULATOR_HOSTNAME,
  DEVICE_SIMULATOR_PORT,
} from "../../src/device-heartbeat/simulator.js";
import {
  createInitialDeviceEnrollmentService,
  createInitialRegistrationMaterialIssuanceService,
  createPgTransactionRunner,
} from "../../src/device-registration/service.js";
import {
  disposeHighEntropySecret,
  parseCanonicalUuid,
  parseEnrollmentAttemptId,
  parseHighEntropySecret,
  type CanonicalUuid,
  type HighEntropySecret,
} from "../../src/device-registration/validation.js";
import { loadDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";
import {
  createFixtureMigratorPool,
  FIXTURE_CREDENTIAL_OUTPUT_DIRECTORY,
  FIXTURE_CREDENTIAL_OUTPUT_PATH,
  futureRegistrationExpiry,
  requireProcessIdentity,
  syncDirectory,
  validateEmptyCredentialOutputDirectory,
} from "../heartbeat-contract/contract.js";
import { runFixtureSetupWithTeardown } from "../heartbeat-contract/fixture-setup-teardown.js";
import {
  DEVICE_LOAD_REQUEST_DEADLINE_MILLISECONDS,
  DEVICE_LOAD_ROUTE_PATHS,
  DEVICE_LOAD_STEADY_MILLISECONDS,
  failedExchangeResult,
  firstCycleDelay,
  evaluateDeviceLoadAcceptance,
  formatDeviceLoadAcceptance,
  formatDeviceLoadHeader,
  formatDeviceLoadSummary,
  formatHeartbeatTotals,
  nextCycleInterval,
  openFileLimits,
  parseDeviceLoadCount,
  parseDeviceLoadCredentials,
  summarizeDeviceLoad,
  type DeviceLoadOutcome,
  type DeviceLoadRoute,
} from "./measurements.js";
import { formatServerSummaries, parseServerSummaries } from "./server-summaries.js";

const LOAD_FAILURE_MESSAGE = "device load failed";
const SETUP_ACTION = "setup";
const RUN_ACTION = "run";
const SUMMARIES_ACTION = "summaries";
/** Summary events are a few hundred bytes each; the harness passes only those lines. */
const MAXIMUM_SUMMARY_INPUT_BYTES = 1024 * 1024;
/** Enrolments in flight during setup, well inside the runtime pool. */
const SETUP_CONCURRENCY = 4;
const MAXIMUM_RESPONSE_BYTES = 64 * 1024;

function loadFailure(): Error {
  return new Error(LOAD_FAILURE_MESSAGE);
}

async function createLoadFixture(count: number): Promise<string> {
  const runtimePool = createRuntimePool();
  let migratorPool: Pool | undefined;
  const secretBytes: Buffer[] = [];
  const secrets: HighEntropySecret[] = [];

  return runFixtureSetupWithTeardown(
    async () => {
      migratorPool = createFixtureMigratorPool();
      const verifier = loadDeviceRegistrationVerifier();
      const runtimeTransactionRunner = createPgTransactionRunner(runtimePool);
      const organizationId = parseCanonicalUuid(randomUUID());
      const userId = parseCanonicalUuid(randomUUID());
      const assetIds = Array.from({ length: count }, () => parseCanonicalUuid(randomUUID()));

      await createPgTransactionRunner(migratorPool).run(async (database) => {
        await database.query(
          `INSERT INTO remoteops.organizations (id, display_name)
           VALUES ($1, 'Device load organization')`,
          [organizationId],
        );
        await database.query(
          `INSERT INTO remoteops.users (id, display_name)
           VALUES ($1, 'Device load user')`,
          [userId],
        );
        await database.query(
          `INSERT INTO remoteops.organization_memberships (organization_id, user_id, role)
           VALUES ($1, $2, 'administrator')`,
          [organizationId, userId],
        );
        await database.query(
          `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
           SELECT asset.id, $1, 'Device load asset ' || asset.ordinal, true
           FROM unnest($2::uuid[]) WITH ORDINALITY AS asset(id, ordinal)`,
          [organizationId, assetIds],
        );
      });

      const scope = await createMembershipAuthorizationPolicy(runtimePool).authorize(
        { kind: "operator", userId },
        "device-registration:issue",
      );
      if (scope === undefined) {
        throw loadFailure();
      }
      const issuanceService = createInitialRegistrationMaterialIssuanceService({
        transactionRunner: runtimeTransactionRunner,
        uuidFactory: randomUUID,
        verifier,
      });
      const enrollmentService = createInitialDeviceEnrollmentService({
        transactionRunner: runtimeTransactionRunner,
        uuidFactory: randomUUID,
        verifier,
      });

      const enrolDevice = async (assetId: CanonicalUuid): Promise<Buffer> => {
        const material = await issuanceService.issue(scope, {
          assetId,
          expiresAt: futureRegistrationExpiry(),
          organizationId,
        });
        if (material === undefined) {
          throw loadFailure();
        }
        const registrationSecretBytes = Buffer.from(material.materialSecret, "base64url");
        secretBytes.push(registrationSecretBytes);
        if (registrationSecretBytes.byteLength !== 32) {
          throw loadFailure();
        }
        const registrationSecret = parseHighEntropySecret(registrationSecretBytes);
        secrets.push(registrationSecret);
        const credentialSecretBytes = randomBytes(32);
        secretBytes.push(credentialSecretBytes);
        const credentialSecret = parseHighEntropySecret(credentialSecretBytes);
        secrets.push(credentialSecret);
        const enrollmentAttemptBytes = randomBytes(32);
        secretBytes.push(enrollmentAttemptBytes);

        const enrollment = await enrollmentService.complete({
          assetIdHint: assetId,
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId: parseEnrollmentAttemptId(
            enrollmentAttemptBytes.toString("base64url"),
          ),
          materialSelector: parseCanonicalUuid(material.materialSelector),
          registrationSecret,
        });
        const record = Buffer.from(
          `${parseCanonicalUuid(enrollment.credentialId)}.${credentialSecretBytes.toString("base64url")}\n`,
          "ascii",
        );
        secretBytes.push(record);
        return record;
      };

      const records: Buffer[] = [];
      let nextIndex = 0;
      await Promise.all(
        Array.from({ length: SETUP_CONCURRENCY }, async () => {
          while (nextIndex < assetIds.length) {
            const index = nextIndex;
            nextIndex += 1;
            const assetId = assetIds[index];
            if (assetId === undefined) {
              throw loadFailure();
            }
            records[index] = await enrolDevice(assetId);
          }
        }),
      );

      validateEmptyCredentialOutputDirectory();
      const content = Buffer.concat(records);
      secretBytes.push(content);
      writeFileSync(FIXTURE_CREDENTIAL_OUTPUT_PATH, content, {
        flag: "wx",
        flush: true,
        mode: 0o600,
      });
      const metadata = lstatSync(FIXTURE_CREDENTIAL_OUTPUT_PATH);
      const identity = requireProcessIdentity();
      if (
        !metadata.isFile() ||
        metadata.isSymbolicLink() ||
        metadata.uid !== identity.uid ||
        metadata.gid !== identity.gid ||
        metadata.nlink !== 1 ||
        (metadata.mode & 0o7777) !== 0o600 ||
        metadata.size !== content.byteLength
      ) {
        throw loadFailure();
      }
      syncDirectory(FIXTURE_CREDENTIAL_OUTPUT_DIRECTORY);
      return organizationId;
    },
    () => [
      {
        label: "secret bytes",
        operation: () => {
          for (const bytes of secretBytes) {
            bytes.fill(0);
          }
        },
      },
      {
        label: "secrets",
        operation: () => {
          for (const secret of secrets) {
            disposeHighEntropySecret(secret);
          }
        },
      },
      {
        label: "migrator pool",
        operation: () => (migratorPool === undefined ? undefined : migratorPool.end()),
      },
      {
        label: "runtime pool",
        operation: () => runtimePool.end(),
      },
    ],
    LOAD_FAILURE_MESSAGE,
  );
}

/**
 * The control plane's address, resolved once: real devices resolve it on
 * their own hosts, and thousands of lookups from this one process would queue
 * in its resolver threads. TLS still verifies the server name.
 */
type LoadTarget = Readonly<{
  readonly address: string;
  readonly caCertificate: Buffer;
}>;

/** One request on its own TLS connection, measured until the response ends. */
function sendMeasuredRequest(
  target: LoadTarget,
  route: DeviceLoadRoute,
  authorization: string,
): Promise<DeviceLoadOutcome> {
  const startedAt = performance.now();

  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      resolve({ latencyMilliseconds: performance.now() - startedAt, result, route });
    };

    const request = httpsRequest(
      {
        agent: false,
        ca: target.caCertificate,
        headers: { Authorization: authorization, "Content-Length": "0" },
        hostname: target.address,
        method: "POST",
        path: DEVICE_LOAD_ROUTE_PATHS[route],
        port: DEVICE_SIMULATOR_PORT,
        rejectUnauthorized: true,
        servername: DEVICE_SIMULATOR_HOSTNAME,
      },
      (response) => {
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > MAXIMUM_RESPONSE_BYTES) {
            request.destroy();
          }
        });
        response.once("error", (error) => settle(failedExchangeResult(error, false)));
        response.once("end", () => settle(String(response.statusCode ?? 0)));
      },
    );
    const deadline = setTimeout(() => {
      settle(failedExchangeResult(undefined, true));
      request.destroy();
    }, DEVICE_LOAD_REQUEST_DEADLINE_MILLISECONDS);
    request.once("error", (error) => settle(failedExchangeResult(error, false)));
    request.end();
  });
}

async function runSteadyDevice(
  target: LoadTarget,
  authorization: string,
  endsAt: number,
  outcomes: DeviceLoadOutcome[],
): Promise<void> {
  await sleep(firstCycleDelay(Math.random));
  let cycleStartedAt = performance.now();
  while (cycleStartedAt < endsAt) {
    outcomes.push(await sendMeasuredRequest(target, "heartbeat", authorization));
    outcomes.push(await sendMeasuredRequest(target, "poll", authorization));
    const nextCycleAt = cycleStartedAt + nextCycleInterval(Math.random);
    if (nextCycleAt >= endsAt) {
      return;
    }
    await sleep(Math.max(0, nextCycleAt - performance.now()));
    cycleStartedAt = performance.now();
  }
}

function readOpenFileLimits(): string {
  try {
    return openFileLimits(readFileSync("/proc/self/limits", "utf8"));
  } catch {
    return openFileLimits(undefined);
  }
}

async function runLoad(count: number): Promise<readonly string[]> {
  const target: LoadTarget = {
    address: (await lookup(DEVICE_SIMULATOR_HOSTNAME)).address,
    caCertificate: readFileSync(DEVICE_SIMULATOR_CA_CERTIFICATE_PATH),
  };
  const records = parseDeviceLoadCredentials(
    readFileSync(DEVICE_SIMULATOR_CREDENTIAL_PATH, "ascii"),
    count,
  );
  if (records === undefined) {
    throw loadFailure();
  }
  const authorizations = records.map((record) => `Bearer ${record}`);

  // Steady: every device on the pilot envelope's cadence (ADR-009).
  const steadyOutcomes: DeviceLoadOutcome[] = [];
  const steadyStartedAt = performance.now();
  await Promise.all(
    authorizations.map((authorization) =>
      runSteadyDevice(
        target,
        authorization,
        steadyStartedAt + DEVICE_LOAD_STEADY_MILLISECONDS,
        steadyOutcomes,
      ),
    ),
  );
  const steadyElapsed = performance.now() - steadyStartedAt;

  // Burst: every device sends a heartbeat at once, as after an outage.
  const burstStartedAt = performance.now();
  const burstOutcomes = await Promise.all(
    authorizations.map((authorization) => sendMeasuredRequest(target, "heartbeat", authorization)),
  );
  const burstElapsed = performance.now() - burstStartedAt;

  const allOutcomes = [...steadyOutcomes, ...burstOutcomes];
  const report = [
    formatDeviceLoadHeader(count, readOpenFileLimits()),
    formatDeviceLoadSummary(
      "steady",
      "heartbeat",
      summarizeDeviceLoad(steadyOutcomes, "heartbeat"),
      steadyElapsed,
    ),
    formatDeviceLoadSummary(
      "steady",
      "poll",
      summarizeDeviceLoad(steadyOutcomes, "poll"),
      steadyElapsed,
    ),
    formatDeviceLoadSummary(
      "burst",
      "heartbeat",
      summarizeDeviceLoad(burstOutcomes, "heartbeat"),
      burstElapsed,
    ),
    formatHeartbeatTotals(allOutcomes),
    formatDeviceLoadAcceptance(evaluateDeviceLoadAcceptance(steadyOutcomes, burstOutcomes)),
  ];
  return report;
}

async function readSummaryInput(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.byteLength;
    if (size > MAXIMUM_SUMMARY_INPUT_BYTES) {
      throw loadFailure();
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function runMain(): Promise<void> {
  const action = process.argv[2];
  if (action === SUMMARIES_ACTION && process.argv.length === 3) {
    const events = parseServerSummaries(await readSummaryInput());
    if (events === undefined) {
      throw loadFailure();
    }
    process.stdout.write(`${formatServerSummaries(events).join("\n")}\n`);
    return;
  }
  const count = parseDeviceLoadCount(process.argv[3]);
  if (process.argv.length !== 4 || count === undefined) {
    throw loadFailure();
  }

  if (action === SETUP_ACTION) {
    const organizationId = await createLoadFixture(count);
    process.stdout.write(
      `device load fixture devices=${String(count)} organization_id=${organizationId}\n`,
    );
    return;
  }
  if (action === RUN_ACTION) {
    process.stdout.write(`${(await runLoad(count)).join("\n")}\n`);
    return;
  }

  throw loadFailure();
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  void runMain().catch(() => {
    process.stderr.write(`${LOAD_FAILURE_MESSAGE}\n`);
    process.exitCode = 1;
  });
}
