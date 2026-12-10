import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";

import {
  expectDatabaseFailureWithinSavepoint,
  expectRejectedWithinSavepoint,
  throwFailures,
} from "../privileged-integration/support.js";

import { expectMarkersAbsent, shellFunction } from "./support.js";

// The shared helpers that check something. If one of them stopped failing, the
// tests that rely on it would pass without checking anything.

describe("shared test helpers", () => {
  it("throws the failure of a test and those of its teardown, and hides none", () => {
    const test = new Error("test");
    const first = new Error("first teardown step");
    const second = new Error("second teardown step");
    const thrown = (primary: Error | undefined, teardown: readonly Error[]): unknown => {
      try {
        throwFailures(primary, teardown, "example");
      } catch (error) {
        return error;
      }
      return undefined;
    };

    expect(thrown(undefined, [])).toBeUndefined();
    expect(thrown(test, [])).toBe(test);
    expect(thrown(undefined, [first])).toBe(first);
    expect(thrown(undefined, [first, second])).toMatchObject({ errors: [first, second] });
    expect(thrown(test, [first, second])).toMatchObject({ errors: [test, first, second] });
  });

  it("fails unless the database refuses the statement as expected", async () => {
    const client = { query: () => Promise.resolve() } as unknown as PoolClient;
    const refusal = Object.assign(new Error("refused"), { code: "23505", constraint: "a_key" });
    const refused = () => Promise.reject(refusal);
    const accepted = () => Promise.resolve();
    const check = (statement: () => Promise<unknown>, code: string, constraint?: string) =>
      expectDatabaseFailureWithinSavepoint(client, "example", code, statement, constraint);

    await check(refused, "23505");
    await check(refused, "23505", "a_key");
    await expect(check(refused, "23503")).rejects.toThrow();
    await expect(check(refused, "23505", "b_key")).rejects.toThrow();
    await expect(check(accepted, "23505")).rejects.toThrow();

    await expectRejectedWithinSavepoint(client, refused);
    await expect(expectRejectedWithinSavepoint(client, accepted)).rejects.toThrow();
  });

  it("finds a marker that only the JSON or only the printed value shows", () => {
    // Printing stops at the third level, and the JSON of an Error is empty.
    const deep = { a: { b: { c: { d: "marker" } } } };

    expectMarkersAbsent([deep, new Error("marker")], ["other"]);
    expect(() => expectMarkersAbsent(deep, ["other", "marker"])).toThrow();
    expect(() => expectMarkersAbsent(new Error("marker"), ["other", "marker"])).toThrow();
  });

  it("never takes more of a script than the function asked for", () => {
    const script = "first() {\n  true\n}\n\nsecond() {\n  false\n}\n";

    expect(shellFunction(script, "first", "second() {")).toBe("first() {\n  true\n}\n");
    expect(() => shellFunction(script, "first", "third() {")).toThrow();
    expect(() => shellFunction(script, "third", "second() {")).toThrow();
  });
});
