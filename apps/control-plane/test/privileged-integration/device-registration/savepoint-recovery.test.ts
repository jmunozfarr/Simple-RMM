import type { PoolClient } from "pg";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { HighEntropySecret } from "../../../src/device-registration/validation.js";
import * as support from "./support.js";
import {
  beginRollbackTestTransaction,
  createRedirectingDeviceBindingLockTransactionRunner,
  createSavepointTransactionRunner,
} from "./support.js";

type SavepointRunnerFactory = (client: PoolClient) => {
  run<Result>(operation: () => Promise<Result>): Promise<Result>;
};

function captureFailure<T>(operation: () => Promise<T>): Promise<unknown> {
  return operation().then(
    () => {
      throw new Error("expected the operation to fail");
    },
    (error: unknown) => error,
  );
}

type DisposeTrackedSensitiveValues = (
  trackedHighEntropySecrets: Set<HighEntropySecret>,
  trackedBuffers: Set<Buffer>,
  disposeSecret?: (secret: HighEntropySecret) => void,
) => void;

function disposeTrackedSensitiveValues(): DisposeTrackedSensitiveValues | undefined {
  return (
    support as unknown as {
      readonly disposeTrackedSensitiveValues?: DisposeTrackedSensitiveValues;
    }
  ).disposeTrackedSensitiveValues;
}

describe("device-registration sensitive teardown", () => {
  it("runs every material-issuance scenario through the aggregate-preserving fixture lifecycle", () => {
    const source = readFileSync(
      new URL("./device-registration-material-issuance.test.ts", import.meta.url),
      "utf8",
    );
    const scenarios: readonly {
      readonly requiredFragments: readonly string[];
      readonly title: string;
    }[] = [
      {
        requiredFragments: [
          "await runDeviceRegistrationTest(",
          "app,",
          "fixtureCleanup:",
          "sensitiveValueCleanup:",
          "transaction,",
          "operation: () => expectFixtureAbsent(authorizedFixture)",
          "operation: () => expectFixtureAbsent(crossTenantFixture)",
        ],
        title:
          "issues one active-asset-bound registration material with lifecycle audit evidence and denies a cross-tenant target",
      },
      {
        requiredFragments: [
          "await runDeviceRegistrationTest(",
          "app,",
          "fixtureCleanup:",
          "transaction,",
          "operation: () => expectFixtureAbsent(fixture)",
        ],
        title:
          "reports a past registration-material expiration as an authorized lifecycle conflict without creating state",
      },
      {
        requiredFragments: [
          "await runDeviceRegistrationTest(",
          "app,",
          "fixtureCleanup:",
          "transaction,",
          "additionalAssetIds: [inactiveAssetId, nonexistentAssetId]",
          "operation: () => expectFixtureAbsent(crossTenantFixture)",
        ],
        title:
          "supplemental real-runtime injected status-oracle coverage keeps stale-expiry denials non-disclosing for unavailable targets",
      },
      {
        requiredFragments: [
          "await runDeviceRegistrationTest(",
          "app,",
          "fixtureCleanup:",
          "transaction,",
          "operation: () => expectFixtureAbsent(fixture)",
        ],
        title: "does not issue registration material for an inactive same-organization asset",
      },
      {
        requiredFragments: [
          "await runDeviceRegistrationTest(",
          "app,",
          "fixtureCleanup:",
          "transaction,",
          "operation: () => expectFixtureAbsent(fixture)",
        ],
        title:
          "supplemental acceptance coverage denies a nonexistent real-runtime registration-material target without lifecycle rows",
      },
      {
        requiredFragments: [
          "await runDeviceRegistrationTest(",
          "app,",
          "fixtureCleanup:",
          "sensitiveValueCleanup:",
          "transaction,",
          "existingRegistrationSecretBytes.fill(0);",
          "issuedMaterialSecretBytes.fill(0);",
          "operation: () => expectFixtureAbsent(fixture)",
        ],
        title:
          "supplemental acceptance coverage rolls registration-material creation back when its final audit insert collides",
      },
    ];
    const scenarioStarts = scenarios.map(({ title }) => source.indexOf(`  it("${title}",`));

    for (const [index, scenario] of scenarios.entries()) {
      const scenarioStart = scenarioStarts[index];
      const scenarioEnd = scenarioStarts[index + 1] ?? source.lastIndexOf("\n});");
      if (scenarioStart === undefined || scenarioStart < 0 || scenarioEnd < 0) {
        throw new Error(
          `the ${scenario.title} registration-material scenario boundary is unavailable`,
        );
      }

      const scenarioSource = source.slice(scenarioStart, scenarioEnd);
      for (const fragment of scenario.requiredFragments) {
        expect(scenarioSource).toContain(fragment);
      }
    }
  });

  it("preserves the primary failure while attempting every fixture lifecycle cleanup step", async () => {
    const primaryFailure = new Error("behavior failure");
    const sensitiveValueFailure = new Error("sensitive value disposal failure");
    const applicationCloseFailure = new Error("application shutdown failure");
    const rollbackFailure = new Error("transaction rollback failure");
    const fixtureCleanupFailure = new Error("first fixture cleanup failure");
    const calls: string[] = [];
    const runner = (
      support as unknown as {
        readonly runDeviceRegistrationTest?: (
          operation: () => Promise<void>,
          teardown: () => {
            readonly app?: { close(): Promise<void> };
            readonly fixtureCleanup?: readonly {
              readonly label: string;
              readonly operation: () => Promise<void>;
            }[];
            readonly sensitiveValueCleanup?: readonly {
              readonly label: string;
              readonly operation: () => void | Promise<void>;
            }[];
            readonly transaction?: { rollbackAndRelease(): Promise<void> };
          },
          message: string,
        ) => Promise<void>;
      }
    ).runDeviceRegistrationTest;

    expect(runner).toBeTypeOf("function");
    if (runner === undefined) {
      return;
    }

    const failure = await captureFailure(() =>
      runner(
        async () => {
          throw primaryFailure;
        },
        () => ({
          app: {
            async close(): Promise<void> {
              calls.push("app");
              throw applicationCloseFailure;
            },
          },
          fixtureCleanup: [
            {
              label: "first exact fixture cleanup",
              async operation(): Promise<void> {
                calls.push("first fixture");
                throw fixtureCleanupFailure;
              },
            },
            {
              label: "second exact fixture absence verification",
              async operation(): Promise<void> {
                calls.push("second fixture absence");
              },
            },
          ],
          sensitiveValueCleanup: [
            {
              label: "sensitive value cleanup",
              operation(): void {
                calls.push("sensitive");
                throw sensitiveValueFailure;
              },
            },
          ],
          transaction: {
            async rollbackAndRelease(): Promise<void> {
              calls.push("rollback");
              throw rollbackFailure;
            },
          },
        }),
        "device-registration fixture lifecycle",
      ),
    );

    expect(calls).toEqual([
      "sensitive",
      "app",
      "rollback",
      "first fixture",
      "second fixture absence",
    ]);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([
      primaryFailure,
      sensitiveValueFailure,
      applicationCloseFailure,
      rollbackFailure,
      fixtureCleanupFailure,
    ]);
  });

  it("preserves every secret and buffer disposal failure while clearing both registries", () => {
    const secretFailure = new Error("secret disposal failure");
    const bufferFailure = new Error("buffer fill failure");
    const firstSecret = {} as HighEntropySecret;
    const secondSecret = {} as HighEntropySecret;
    const successfullyFilledBuffer = Buffer.from([91]);
    const failingBuffer = Buffer.from([92]);
    const trackedHighEntropySecrets = new Set([firstSecret, secondSecret]);
    const trackedBuffers = new Set([successfullyFilledBuffer, failingBuffer]);
    const disposedSecrets: HighEntropySecret[] = [];
    Object.defineProperty(failingBuffer, "fill", {
      configurable: true,
      value: () => {
        throw bufferFailure;
      },
    });

    const cleanup = disposeTrackedSensitiveValues();
    expect(cleanup).toBeTypeOf("function");
    if (cleanup === undefined) {
      return;
    }

    let failure: unknown;
    try {
      cleanup(trackedHighEntropySecrets, trackedBuffers, (secret) => {
        disposedSecrets.push(secret);
        if (secret === firstSecret) {
          throw secretFailure;
        }
      });
    } catch (error) {
      failure = error;
    }

    expect(disposedSecrets).toEqual([firstSecret, secondSecret]);
    expect(successfullyFilledBuffer).toEqual(Buffer.alloc(1));
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([secretFailure, bufferFailure]);
    expect(trackedHighEntropySecrets.size).toBe(0);
    expect(trackedBuffers.size).toBe(0);
  });

  it("rethrows one disposal failure after clearing both registries", () => {
    const secretFailure = new Error("only secret disposal failure");
    const trackedHighEntropySecrets = new Set([{} as HighEntropySecret]);
    const trackedBuffers = new Set([Buffer.from([93])]);
    const cleanup = disposeTrackedSensitiveValues();
    expect(cleanup).toBeTypeOf("function");
    if (cleanup === undefined) {
      return;
    }

    let failure: unknown;
    try {
      cleanup(trackedHighEntropySecrets, trackedBuffers, () => {
        throw secretFailure;
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBe(secretFailure);
    expect(trackedHighEntropySecrets.size).toBe(0);
    expect(trackedBuffers.size).toBe(0);
  });
});

describe("device-registration savepoint transaction runners", () => {
  it("preserves a behavior failure with rollback and release failures while attempting both recovery steps", async () => {
    const behaviorFailure = new Error("behavior failure");
    const rollbackFailure = new Error("rollback failure");
    const releaseFailure = new Error("release failure");
    const factories: readonly SavepointRunnerFactory[] = [
      (client) => createSavepointTransactionRunner(client),
      (client) => createRedirectingDeviceBindingLockTransactionRunner(client, "unavailable-device"),
    ];

    for (const factory of factories) {
      const commands: string[] = [];
      const client = {
        async query(sqlText: string): Promise<unknown> {
          commands.push(sqlText);
          if (sqlText.startsWith("ROLLBACK TO SAVEPOINT")) {
            throw rollbackFailure;
          }
          if (sqlText.startsWith("RELEASE SAVEPOINT")) {
            throw releaseFailure;
          }
          return { rows: [] };
        },
      } as unknown as PoolClient;

      const failure = await captureFailure(() =>
        factory(client).run(async () => {
          throw behaviorFailure;
        }),
      );

      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toEqual([
        behaviorFailure,
        rollbackFailure,
        releaseFailure,
      ]);
      expect(commands).toHaveLength(3);
      expect(commands[0]).toMatch(/^SAVEPOINT /u);
      expect(commands[1]).toMatch(/^ROLLBACK TO SAVEPOINT /u);
      expect(commands[2]).toMatch(/^RELEASE SAVEPOINT /u);
    }
  });

  it("preserves rollback and release failures while still releasing the outer transaction connection", async () => {
    const rollbackFailure = new Error("outer rollback failure");
    const releaseFailure = new Error("outer release failure");
    const commands: string[] = [];
    const client = {
      release(): void {
        throw releaseFailure;
      },
      async query(sqlText: string): Promise<unknown> {
        commands.push(sqlText);
        if (sqlText === "ROLLBACK") {
          throw rollbackFailure;
        }
        return { rows: [] };
      },
    } as unknown as PoolClient;
    const pool = {
      async connect(): Promise<PoolClient> {
        return client;
      },
    };

    const transaction = await beginRollbackTestTransaction(pool as never);
    const failure = await captureFailure(() => transaction.rollbackAndRelease());

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([rollbackFailure, releaseFailure]);
    expect(commands).toEqual(["BEGIN", "ROLLBACK"]);
  });
});
