import { describe, expect, it } from "vitest";

import {
  createDeviceExecutor,
  MemoryExecutionJournal,
  type DeliveredJob,
  type DeviceJobClient,
  type ExecutionJournal,
  type JobResult,
  type JournalEntry,
  type OutcomeAnswer,
  type OutcomeReport,
  type SimulatedAdapter,
  type StartDecision,
  type StructuredResult,
} from "../../dev/device-executor.js";

const operation = {
  operationKey: "development-simulated-operation",
  operationRevision: 1,
  resultContract: { key: "development-simulated-result", revision: 1 },
};
const effectData = { durationMilliseconds: 3, simulatedEffect: "recorded" };
const expectedResult: StructuredResult = { contract: operation.resultContract, data: effectData };

class Crash extends Error {}

interface ServerJob {
  attempt?: string;
  readonly operation: typeof operation;
  result?: StructuredResult;
  state: string;
}

/** An in-memory control plane with the device rules and results of ADR-005. */
class FakeControlPlane implements DeviceJobClient {
  readonly jobs = new Map<string, ServerJob>();
  beforeStart?: (jobId: string) => void;
  duplicateDeliveries = false;
  loseNext: "reportOutcome" | "start" | undefined = undefined;
  refuseResults = false;

  add(jobId: string, jobOperation = operation): void {
    this.jobs.set(jobId, { operation: jobOperation, state: "eligible" });
  }

  poll(): Promise<readonly DeliveredJob[]> {
    const delivered: DeliveredJob[] = [];
    for (const [jobId, job] of this.jobs) {
      if (job.state === "eligible" || job.state === "claimed") {
        job.state = "claimed";
        delivered.push({ jobId, ...job.operation });
      }
    }
    return Promise.resolve(this.duplicateDeliveries ? [...delivered, ...delivered] : delivered);
  }

  start(jobId: string, executionAttemptId: string): Promise<StartDecision> {
    this.beforeStart?.(jobId);
    const job = this.jobs.get(jobId);
    let decision: StartDecision;
    if (job === undefined) {
      decision = { decision: "reject", reason: "not-deliverable" };
    } else if (job.state === "eligible" || job.state === "claimed") {
      job.state = "execution_started";
      job.attempt = executionAttemptId;
      decision = { decision: "start" };
    } else if (job.state === "execution_started") {
      decision =
        job.attempt === executionAttemptId
          ? { decision: "start" }
          : { decision: "reject", reason: "started-by-another-attempt" };
    } else {
      decision = { decision: "reject", reason: job.state === "revoked" ? "revoked" : "completed" };
    }
    return this.respond("start", decision);
  }

  reportOutcome(jobId: string, report: OutcomeReport): Promise<OutcomeAnswer> {
    if (this.refuseResults && "result" in report) {
      return this.respond("reportOutcome", "result-refused");
    }
    const job = this.jobs.get(jobId);
    if (job !== undefined) {
      if (report.outcome === "declined" && job.state === "claimed") {
        job.state = "declined";
      } else if (
        report.outcome !== "declined" &&
        job.state === "execution_started" &&
        job.attempt === report.executionAttemptId
      ) {
        job.state = report.outcome;
        if ("result" in report) {
          job.result = report.result;
        }
      }
    }
    return this.respond("reportOutcome", "final");
  }

  private respond<Result>(method: "reportOutcome" | "start", result: Result): Promise<Result> {
    if (this.loseNext === method) {
      this.loseNext = undefined;
      return Promise.reject(new Crash(`the ${method} response was lost`));
    }
    return Promise.resolve(result);
  }
}

/** Crashes the device once, before or after recording one kind of entry. */
class CrashingJournal implements ExecutionJournal {
  constructor(
    private readonly inner: MemoryExecutionJournal,
    private crashOn?: { readonly kind: JournalEntry["kind"]; readonly when: "after" | "before" },
  ) {}

  latest(jobId: string): JournalEntry | undefined {
    return this.inner.latest(jobId);
  }

  unfinished(): readonly JournalEntry[] {
    return this.inner.unfinished();
  }

  async record(entry: JournalEntry): Promise<void> {
    const crash = this.crashOn?.kind === entry.kind ? this.crashOn.when : undefined;
    if (crash === "before") {
      this.crashOn = undefined;
      throw new Crash(`crashed before recording ${entry.kind}`);
    }
    await this.inner.record(entry);
    if (crash === "after") {
      this.crashOn = undefined;
      throw new Crash(`crashed after recording ${entry.kind}`);
    }
  }
}

function device(options: { crashInEffect?: boolean } = {}) {
  const effects = new Map<string, number>();
  const results: {
    readonly detail?: string;
    readonly jobId: string;
    readonly result: JobResult;
  }[] = [];
  let crashInEffect = options.crashInEffect ?? false;
  let attempts = 0;
  const adapter: SimulatedAdapter = {
    ...operation,
    run: (jobId) => {
      effects.set(jobId, (effects.get(jobId) ?? 0) + 1);
      if (crashInEffect) {
        crashInEffect = false;
        return Promise.reject(new Crash("crashed during the effect"));
      }
      return Promise.resolve({ data: effectData, outcome: "succeeded" });
    },
  };
  const executor = (journal: ExecutionJournal, client: DeviceJobClient) =>
    createDeviceExecutor({
      adapters: [adapter],
      client,
      journal,
      newAttemptId: () => `attempt-${String((attempts += 1)).padStart(22, "0")}`,
      onResult: (jobId, result, detail) => {
        results.push({ ...(detail === undefined ? {} : { detail }), jobId, result });
      },
    });
  return { effects, executor, results };
}

describe("simulated device execution journal", () => {
  it("runs a delivered job once and reports its outcome", async () => {
    const server = new FakeControlPlane();
    server.add("job-1");
    const { effects, executor, results } = device();
    const run = executor(new MemoryExecutionJournal(), server);

    await run.runCycle();
    await run.runCycle();

    expect(effects.get("job-1")).toBe(1);
    expect(server.jobs.get("job-1")).toEqual(
      expect.objectContaining({ result: expectedResult, state: "succeeded" }),
    );
    expect(results).toEqual([{ jobId: "job-1", result: "succeeded" }]);
  });

  it("reports ambiguous when the control plane refuses the result", async () => {
    const server = new FakeControlPlane();
    server.add("job-1");
    server.refuseResults = true;
    const { effects, executor, results } = device();
    const run = executor(new MemoryExecutionJournal(), server);

    await run.runCycle();
    await run.runCycle();

    expect(effects.get("job-1")).toBe(1);
    expect(server.jobs.get("job-1")?.state).toBe("ambiguous");
    expect(results).toEqual([{ detail: "result refused", jobId: "job-1", result: "ambiguous" }]);
  });

  it("never runs a duplicated delivery twice", async () => {
    const server = new FakeControlPlane();
    server.add("job-1");
    server.duplicateDeliveries = true;
    const { effects, executor } = device();

    await executor(new MemoryExecutionJournal(), server).runCycle();
    expect(effects.get("job-1")).toBe(1);
  });

  for (const scenario of [
    {
      crash: { kind: "intent", when: "after" },
      effects: 1,
      name: "after recording the intent",
      result: "succeeded",
    },
    {
      crash: { kind: "started", when: "before" },
      effects: 1,
      name: "after the start was granted but before recording it",
      result: "succeeded",
    },
    {
      crash: { kind: "started", when: "after" },
      effects: 0,
      name: "after recording the start, before the effect",
      result: "ambiguous",
    },
    {
      crash: { kind: "effect-recorded", when: "after" },
      effects: 1,
      name: "after recording the effect, before reporting it",
      result: "succeeded",
    },
    {
      crash: { kind: "finished", when: "before" },
      effects: 1,
      name: "after reporting, before recording the report",
      result: "succeeded",
    },
  ] as const) {
    it(`survives a crash ${scenario.name} without repeating the effect`, async () => {
      const server = new FakeControlPlane();
      server.add("job-1");
      const journal = new MemoryExecutionJournal();
      const { effects, executor } = device();

      await expect(
        executor(new CrashingJournal(journal, scenario.crash), server).runCycle(),
      ).rejects.toThrow(Crash);
      await executor(journal, server).runCycle();
      await executor(journal, server).runCycle();

      expect(effects.get("job-1") ?? 0).toBe(scenario.effects);
      expect(server.jobs.get("job-1")?.state).toBe(scenario.result);
      expect(server.jobs.get("job-1")?.result).toEqual(
        scenario.result === "succeeded" ? expectedResult : undefined,
      );
      expect(journal.latest("job-1")).toEqual({
        jobId: "job-1",
        kind: "finished",
        result: scenario.result,
      });
    });
  }

  it("reports a crash during the effect as ambiguous and never runs it again", async () => {
    const server = new FakeControlPlane();
    server.add("job-1");
    const journal = new MemoryExecutionJournal();
    const { effects, executor } = device({ crashInEffect: true });

    await expect(executor(journal, server).runCycle()).rejects.toThrow("crashed during the effect");
    await executor(journal, server).runCycle();

    expect(effects.get("job-1")).toBe(1);
    expect(server.jobs.get("job-1")?.state).toBe("ambiguous");
  });

  for (const lost of ["start", "reportOutcome"] as const) {
    it(`retries safely when the ${lost} response is lost`, async () => {
      const server = new FakeControlPlane();
      server.add("job-1");
      server.loseNext = lost;
      const journal = new MemoryExecutionJournal();
      const { effects, executor } = device();

      await expect(executor(journal, server).runCycle()).rejects.toThrow("response was lost");
      const startedAttempt = server.jobs.get("job-1")?.attempt;
      await executor(journal, server).runCycle();

      expect(effects.get("job-1")).toBe(1);
      expect(server.jobs.get("job-1")).toEqual(
        expect.objectContaining({ attempt: startedAttempt, state: "succeeded" }),
      );
    });
  }

  it("does not run work that was revoked after delivery", async () => {
    const server = new FakeControlPlane();
    server.add("job-1");
    server.beforeStart = (jobId) => {
      const job = server.jobs.get(jobId);
      if (job !== undefined) {
        job.state = "revoked";
      }
    };
    const { effects, executor, results } = device();

    await executor(new MemoryExecutionJournal(), server).runCycle();
    expect(effects.get("job-1") ?? 0).toBe(0);
    expect(results).toEqual([{ detail: "revoked", jobId: "job-1", result: "rejected" }]);
  });

  it("declines operations or result contracts it has no adapter for", async () => {
    const server = new FakeControlPlane();
    server.add("job-1", { ...operation, operationKey: "unknown-operation" });
    server.add("job-2", {
      ...operation,
      resultContract: { ...operation.resultContract, revision: 2 },
    });
    const { effects, executor } = device();

    await executor(new MemoryExecutionJournal(), server).runCycle();
    expect(effects.size).toBe(0);
    expect(server.jobs.get("job-1")?.state).toBe("declined");
    expect(server.jobs.get("job-2")?.state).toBe("declined");
  });
});
