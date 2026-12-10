// Simulated device job execution (ADR-005). The journal records each
// step around an unsafe effect, so that duplicate delivery, a lost response or a
// restart never runs a started job twice:
//
//   intent  -> retry the start with the same attempt (the effect never ran)
//   started -> report `ambiguous`; never run again (the effect may have run)
//   effect-recorded -> report the recorded outcome and its structured result
//
// The execution start answered by the control plane is the only permission to
// run. This promises no exactly-once effect: an interruption is reported as an
// explicit ambiguity instead.
//
// ADR-005: `succeeded` and `failed` carry the adapter's structured result. If
// the control plane refuses that result, the device reports `ambiguous`: the
// effect happened, but its evidence was not accepted.

export type ExecutionOutcome = "failed" | "succeeded";

export type JobResult = "ambiguous" | "declined" | "failed" | "rejected" | "succeeded";

export interface ResultContractReference {
  readonly key: string;
  readonly revision: number;
}

/** A result in the job's result contract, as the adapter produced it. */
export interface StructuredResult {
  readonly contract: ResultContractReference;
  readonly data: Readonly<Record<string, unknown>>;
}

/** What an adapter's run produced. */
export interface ExecutionEffect {
  readonly data: Readonly<Record<string, unknown>>;
  readonly outcome: ExecutionOutcome;
}

interface OperationReference {
  readonly operationKey: string;
  readonly operationRevision: number;
  readonly resultContract: ResultContractReference;
}

export type JournalEntry =
  | (OperationReference & {
      readonly attemptId: string;
      readonly jobId: string;
      readonly kind: "intent";
    })
  | { readonly attemptId: string; readonly jobId: string; readonly kind: "started" }
  | {
      readonly attemptId: string;
      readonly jobId: string;
      readonly kind: "effect-recorded";
      readonly outcome: ExecutionOutcome;
      readonly result: StructuredResult;
    }
  | { readonly jobId: string; readonly kind: "finished"; readonly result: JobResult };

/** The device's durable decision record. `record` must persist before it resolves. */
export interface ExecutionJournal {
  latest(jobId: string): JournalEntry | undefined;
  record(entry: JournalEntry): Promise<void>;
  unfinished(): readonly JournalEntry[];
}

/**
 * The journal `./scripts/dev simulate-device` uses. It lives as long as the
 * process, like the simulator's credential (ADR-011).
 */
export class MemoryExecutionJournal implements ExecutionJournal {
  private readonly entries = new Map<string, JournalEntry>();

  latest(jobId: string): JournalEntry | undefined {
    return this.entries.get(jobId);
  }

  record(entry: JournalEntry): Promise<void> {
    this.entries.set(entry.jobId, entry);
    return Promise.resolve();
  }

  unfinished(): readonly JournalEntry[] {
    return [...this.entries.values()].filter((entry) => entry.kind !== "finished");
  }
}

export interface DeliveredJob extends OperationReference {
  readonly jobId: string;
}

export type StartDecision =
  { readonly decision: "start" } | { readonly decision: "reject"; readonly reason: string };

export type OutcomeReport =
  | {
      readonly executionAttemptId: string;
      readonly outcome: ExecutionOutcome;
      readonly result: StructuredResult;
    }
  | { readonly executionAttemptId: string; readonly outcome: "ambiguous" }
  | { readonly outcome: "declined" };

/**
 * `final`: the control plane has this outcome, or already had a terminal one.
 * `result-refused`: it refused the structured result and recorded nothing.
 */
export type OutcomeAnswer = "final" | "result-refused";

export interface DeviceJobClient {
  poll(): Promise<readonly DeliveredJob[]>;
  reportOutcome(jobId: string, report: OutcomeReport): Promise<OutcomeAnswer>;
  start(jobId: string, executionAttemptId: string): Promise<StartDecision>;
}

/** A bounded, allowlisted operation the device knows how to run. */
export interface SimulatedAdapter extends OperationReference {
  run(jobId: string): Promise<ExecutionEffect>;
}

export interface DeviceExecutorDependencies {
  readonly adapters: readonly SimulatedAdapter[];
  readonly client: DeviceJobClient;
  readonly journal: ExecutionJournal;
  readonly newAttemptId: () => string;
  readonly onResult?: (jobId: string, result: JobResult, detail?: string) => void;
}

export interface DeviceExecutor {
  /** Resolves unfinished journal entries, then polls and runs new work once. */
  runCycle(): Promise<void>;
}

export function createDeviceExecutor(dependencies: DeviceExecutorDependencies): DeviceExecutor {
  const { adapters, client, journal } = dependencies;

  // An adapter must run the exact operation and produce the job's result contract.
  function adapterFor(operation: OperationReference): SimulatedAdapter | undefined {
    return adapters.find(
      (adapter) =>
        adapter.operationKey === operation.operationKey &&
        adapter.operationRevision === operation.operationRevision &&
        adapter.resultContract.key === operation.resultContract.key &&
        adapter.resultContract.revision === operation.resultContract.revision,
    );
  }

  async function finish(jobId: string, result: JobResult, detail?: string): Promise<void> {
    await journal.record({ jobId, kind: "finished", result });
    dependencies.onResult?.(jobId, result, detail);
  }

  async function reportFinal(jobId: string, report: OutcomeReport): Promise<void> {
    if ((await client.reportOutcome(jobId, report)) !== "final") {
      throw new Error("the control plane refused an outcome report without a result");
    }
  }

  async function reportAmbiguous(jobId: string, attemptId: string, detail?: string) {
    await reportFinal(jobId, { executionAttemptId: attemptId, outcome: "ambiguous" });
    await finish(jobId, "ambiguous", detail);
  }

  async function reportEffect(
    jobId: string,
    attemptId: string,
    outcome: ExecutionOutcome,
    result: StructuredResult,
  ): Promise<void> {
    const answer = await client.reportOutcome(jobId, {
      executionAttemptId: attemptId,
      outcome,
      result,
    });
    if (answer === "result-refused") {
      await reportAmbiguous(jobId, attemptId, "result refused");
      return;
    }
    await finish(jobId, outcome);
  }

  async function startAndRun(
    jobId: string,
    attemptId: string,
    adapter: SimulatedAdapter,
  ): Promise<void> {
    const decision = await client.start(jobId, attemptId);
    if (decision.decision === "reject") {
      await finish(jobId, "rejected", decision.reason);
      return;
    }

    await journal.record({ attemptId, jobId, kind: "started" });
    const effect = await adapter.run(jobId);
    const result = { contract: adapter.resultContract, data: effect.data };
    await journal.record({
      attemptId,
      jobId,
      kind: "effect-recorded",
      outcome: effect.outcome,
      result,
    });
    await reportEffect(jobId, attemptId, effect.outcome, result);
  }

  async function resume(entry: JournalEntry): Promise<void> {
    switch (entry.kind) {
      case "intent": {
        const adapter = adapterFor(entry);
        if (adapter === undefined) {
          throw new Error("a journal intent names an operation without an adapter");
        }
        await startAndRun(entry.jobId, entry.attemptId, adapter);
        return;
      }
      case "started":
        await reportAmbiguous(entry.jobId, entry.attemptId);
        return;
      case "effect-recorded":
        await reportEffect(entry.jobId, entry.attemptId, entry.outcome, entry.result);
        return;
      case "finished":
        return;
    }
  }

  return {
    async runCycle(): Promise<void> {
      for (const entry of journal.unfinished()) {
        await resume(entry);
      }

      for (const job of await client.poll()) {
        if (journal.latest(job.jobId) !== undefined) {
          continue;
        }
        const adapter = adapterFor(job);
        if (adapter === undefined) {
          await reportFinal(job.jobId, { outcome: "declined" });
          await finish(job.jobId, "declined", "unsupported operation");
          continue;
        }

        const attemptId = dependencies.newAttemptId();
        await journal.record({
          attemptId,
          jobId: job.jobId,
          kind: "intent",
          operationKey: job.operationKey,
          operationRevision: job.operationRevision,
          resultContract: job.resultContract,
        });
        await startAndRun(job.jobId, attemptId, adapter);
      }
    },
  };
}
