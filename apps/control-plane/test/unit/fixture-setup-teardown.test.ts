import { describe, expect, it } from "vitest";

import {
  runFixtureSetupWithTeardown,
  type FixtureSetupTeardownStep,
} from "../heartbeat-contract/fixture-setup-teardown.js";

function captureFailure<T>(operation: () => Promise<T>): Promise<unknown> {
  return operation().then(
    () => {
      throw new Error("expected fixture setup to fail");
    },
    (error: unknown) => error,
  );
}

describe("heartbeat fixture setup teardown", () => {
  it("preserves a primary setup failure while attempting every secret disposal and pool shutdown", async () => {
    const primaryFailure = new Error("fixture setup failed");
    const registrationSecretFailure = new Error("registration secret disposal failed");
    const migratorPoolFailure = new Error("migrator pool shutdown failed");
    const runtimePoolFailure = new Error("runtime pool shutdown failed");
    const calls: string[] = [];
    const teardown: readonly FixtureSetupTeardownStep[] = [
      {
        label: "enrollment-attempt bytes",
        operation: () => {
          calls.push("enrollment-attempt bytes");
        },
      },
      {
        label: "registration secret",
        operation: () => {
          calls.push("registration secret");
          throw registrationSecretFailure;
        },
      },
      {
        label: "device credential secret",
        operation: () => {
          calls.push("device credential secret");
        },
      },
      {
        label: "migrator pool",
        operation: async () => {
          calls.push("migrator pool");
          throw migratorPoolFailure;
        },
      },
      {
        label: "runtime pool",
        operation: async () => {
          calls.push("runtime pool");
          throw runtimePoolFailure;
        },
      },
    ];

    const failure = await captureFailure(() =>
      runFixtureSetupWithTeardown(
        async () => {
          calls.push("setup");
          throw primaryFailure;
        },
        () => teardown,
        "heartbeat contract fixture setup",
      ),
    );

    expect(calls).toEqual([
      "setup",
      "enrollment-attempt bytes",
      "registration secret",
      "device credential secret",
      "migrator pool",
      "runtime pool",
    ]);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([
      primaryFailure,
      registrationSecretFailure,
      migratorPoolFailure,
      runtimePoolFailure,
    ]);
  });
});
