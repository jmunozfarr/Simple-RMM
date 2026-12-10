import { asError } from "./support.js";

export interface ForceReleasableFixtureClient {
  release(force?: boolean): void;
}

export interface FixtureClientPool<TClient> {
  connect(): Promise<TClient>;
}

export interface FixtureClientRecovery<TClient> {
  readonly client: TClient | undefined;
  readonly failures: readonly Error[];
}

export async function recoverFixtureCleanupClient<TClient extends ForceReleasableFixtureClient>(
  failedClient: TClient,
  pool: FixtureClientPool<TClient>,
): Promise<FixtureClientRecovery<TClient>> {
  const failures: Error[] = [];
  try {
    failedClient.release(true);
  } catch (error) {
    failures.push(asError(error, "fixture cleanup could not force-release the failed client"));
  }

  try {
    return { client: await pool.connect(), failures };
  } catch (error) {
    failures.push(asError(error, "fixture cleanup could not acquire a replacement client"));
    return { client: undefined, failures };
  }
}
