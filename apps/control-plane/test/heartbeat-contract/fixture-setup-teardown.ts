export type FixtureSetupTeardownStep = Readonly<{
  readonly label: string;
  readonly operation: () => void | Promise<void>;
}>;

function asTeardownError(error: unknown, label: string): Error {
  return error instanceof Error ? error : new Error(`${label} teardown failed`);
}

export async function runFixtureSetupWithTeardown<Result>(
  operation: () => Promise<Result>,
  teardown: () => readonly FixtureSetupTeardownStep[],
  failureMessage: string,
): Promise<Result> {
  let result: Result | undefined;
  let primaryFailure: Error | undefined;

  try {
    result = await operation();
  } catch (error) {
    primaryFailure = error instanceof Error ? error : new Error(failureMessage);
  }

  const teardownFailures: Error[] = [];
  for (const step of teardown()) {
    try {
      await step.operation();
    } catch (error) {
      teardownFailures.push(asTeardownError(error, step.label));
    }
  }

  if (primaryFailure !== undefined) {
    if (teardownFailures.length > 0) {
      throw new AggregateError(
        [primaryFailure, ...teardownFailures],
        `${failureMessage}; teardown also failed`,
      );
    }
    throw primaryFailure;
  }

  if (teardownFailures.length === 1) {
    const [failure] = teardownFailures;
    if (failure !== undefined) {
      throw failure;
    }
  }
  if (teardownFailures.length > 1) {
    throw new AggregateError(teardownFailures, `${failureMessage} teardown failed`);
  }

  return result as Result;
}
