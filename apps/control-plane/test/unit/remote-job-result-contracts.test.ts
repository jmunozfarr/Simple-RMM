import { describe, expect, it } from "vitest";

import { createDevelopmentAdapter } from "../../dev/simulate-device.js";
import {
  RESULT_PAYLOAD_MAXIMUM_BYTES,
  validateReportedResult,
} from "../../src/remote-jobs/result-contracts.js";

const contract = { key: "development-simulated-result", revision: 1 };
const recorded = { durationMilliseconds: 12, simulatedEffect: "recorded" };
const notRecorded = { durationMilliseconds: 12, simulatedEffect: "not-recorded" };

describe("remote job result contracts (ADR-005)", () => {
  it("accepts the development result only with its matching outcome", () => {
    expect(validateReportedResult(contract, "succeeded", { contract, data: recorded })).toEqual(
      recorded,
    );
    expect(validateReportedResult(contract, "failed", { contract, data: notRecorded })).toEqual(
      notRecorded,
    );
    expect(
      validateReportedResult(contract, "failed", { contract, data: recorded }),
    ).toBeUndefined();
    expect(
      validateReportedResult(contract, "succeeded", { contract, data: notRecorded }),
    ).toBeUndefined();
  });

  it("fails closed for a contract that is not the job's or has no validator", () => {
    expect(
      validateReportedResult(contract, "succeeded", {
        contract: { ...contract, revision: 2 },
        data: recorded,
      }),
    ).toBeUndefined();
    expect(
      validateReportedResult(contract, "succeeded", {
        contract: { ...contract, key: "other-result" },
        data: recorded,
      }),
    ).toBeUndefined();
    const unknown = { key: "unknown-result", revision: 1 };
    expect(
      validateReportedResult(unknown, "succeeded", { contract: unknown, data: recorded }),
    ).toBeUndefined();
  });

  it("rejects extra keys, free text, wrong types and out-of-range values", () => {
    for (const data of [
      undefined,
      null,
      [],
      "recorded",
      { ...recorded, logs: "free text" },
      { simulatedEffect: "recorded" },
      { durationMilliseconds: -1, simulatedEffect: "recorded" },
      { durationMilliseconds: 86_400_001, simulatedEffect: "recorded" },
      { durationMilliseconds: 1.5, simulatedEffect: "recorded" },
      { durationMilliseconds: "12", simulatedEffect: "recorded" },
      { durationMilliseconds: 12, simulatedEffect: "partially-recorded" },
    ]) {
      expect(
        validateReportedResult(contract, "succeeded", { contract, data }),
        String(JSON.stringify(data)),
      ).toBeUndefined();
    }
  });

  it("keeps the largest development result within the size bound", () => {
    const largest = { durationMilliseconds: 86_400_000, simulatedEffect: "not-recorded" };
    expect(validateReportedResult(contract, "failed", { contract, data: largest })).toEqual(
      largest,
    );
    expect(Buffer.byteLength(JSON.stringify(largest))).toBeLessThanOrEqual(
      RESULT_PAYLOAD_MAXIMUM_BYTES,
    );
  });

  it("accepts what the development simulator's adapter reports", async () => {
    const adapter = createDevelopmentAdapter(() => undefined);
    const effect = await adapter.run("job-1");
    expect(adapter.resultContract).toEqual(contract);
    expect(
      validateReportedResult(contract, effect.outcome, {
        contract: adapter.resultContract,
        data: effect.data,
      }),
    ).toEqual(effect.data);
  });
});
