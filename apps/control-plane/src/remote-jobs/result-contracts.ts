import { z } from "zod";

// ADR-005: structured results are validated by a closed registry in code,
// keyed by result contract (key, revision). The validator is chosen from the
// job's runbook version, never from the request, and an unknown contract fails
// closed. Validators accept only known keys, closed enums and bounded numbers:
// a result cannot carry free text, logs, paths or secrets.

export const RESULT_PAYLOAD_MAXIMUM_BYTES = 512;

export type CompletedOutcome = "failed" | "succeeded";

export interface ResultContractReference {
  readonly key: string;
  readonly revision: number;
}

export interface ReportedResult {
  readonly contract: ResultContractReference;
  readonly data: unknown;
}

type ResultValidator = (
  outcome: CompletedOutcome,
  data: unknown,
) => Readonly<Record<string, unknown>> | undefined;

const developmentSimulatedResultV1 = z
  .object({
    durationMilliseconds: z.number().int().min(0).max(86_400_000),
    simulatedEffect: z.enum(["recorded", "not-recorded"]),
  })
  .strict();

// The development contract ships in production code because the heartbeat
// contract runs the production build against the seeded runbooks. It is inert
// in production: only the development seed registers this contract, so no
// production runbook version can reference it.
const validators: ReadonlyMap<string, ResultValidator> = new Map([
  [
    "development-simulated-result@1",
    (outcome, data) => {
      const parsed = developmentSimulatedResultV1.safeParse(data);
      if (!parsed.success) {
        return undefined;
      }
      const expectedEffect = outcome === "succeeded" ? "recorded" : "not-recorded";
      return parsed.data.simulatedEffect === expectedEffect ? parsed.data : undefined;
    },
  ],
]);

/**
 * Returns the validated result data, or undefined when the reported contract is
 * not the job's, the job's contract has no validator, or the data does not fit
 * the contract, the outcome or the size bound.
 */
export function validateReportedResult(
  jobContract: ResultContractReference,
  outcome: CompletedOutcome,
  reported: ReportedResult,
): Readonly<Record<string, unknown>> | undefined {
  if (
    reported.contract.key !== jobContract.key ||
    reported.contract.revision !== jobContract.revision
  ) {
    return undefined;
  }
  const validator = validators.get(`${jobContract.key}@${String(jobContract.revision)}`);
  const data = validator?.(outcome, reported.data);
  if (
    data === undefined ||
    Buffer.byteLength(JSON.stringify(data), "utf8") > RESULT_PAYLOAD_MAXIMUM_BYTES
  ) {
    return undefined;
  }
  return data;
}
