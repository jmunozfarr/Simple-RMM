import { describe, expect, it, vi } from "vitest";

import { recoverFixtureCleanupClient } from "../privileged-integration/fixture-client-recovery.js";

describe("privileged fixture cleanup client recovery", () => {
  it("forces disposal of the failed client and continues exact cleanup through a fresh connection", async () => {
    const failedClient = { release: vi.fn() };
    const replacementClient = { release: vi.fn() };
    const connect = vi.fn().mockResolvedValue(replacementClient);

    const recovery = await recoverFixtureCleanupClient(failedClient, { connect });

    expect(failedClient.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(connect).toHaveBeenCalledExactlyOnceWith();
    expect(recovery.client).toBe(replacementClient);
    expect(recovery.failures).toEqual([]);
  });

  it("records force-release failure without skipping the replacement connection", async () => {
    const releaseFailure = new Error("failed migration connection release");
    const failedClient = {
      release: vi.fn(() => {
        throw releaseFailure;
      }),
    };
    const replacementClient = { release: vi.fn() };
    const connect = vi.fn().mockResolvedValue(replacementClient);

    const recovery = await recoverFixtureCleanupClient(failedClient, { connect });

    expect(failedClient.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(connect).toHaveBeenCalledExactlyOnceWith();
    expect(recovery.client).toBe(replacementClient);
    expect(recovery.failures).toEqual([releaseFailure]);
  });
});
