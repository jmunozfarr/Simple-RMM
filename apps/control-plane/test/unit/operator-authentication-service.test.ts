import { describe, expect, it } from "vitest";

import type { OperatorAuthenticationRepository } from "../../src/operator-authentication/repository.js";
import type { OperatorOidcClient } from "../../src/operator-authentication/oidc-client.js";
import { OperatorAuthenticationService } from "../../src/operator-authentication/service.js";

function unusedOidcMethods(): Pick<OperatorOidcClient, "completeAuthorization"> {
  return {
    async completeAuthorization() {
      throw new Error("unexpected OIDC completion");
    },
  };
}

describe("operator authentication service", () => {
  it("starts login with digest-only transaction persistence and a fixed transaction cookie", async () => {
    const storedTransactions: unknown[] = [];
    const repository = {
      async storeTransaction(transaction: unknown) {
        const value = transaction as {
          nonce: string;
          pkceVerifier: string;
          stateDigest: Buffer;
        };
        storedTransactions.push({
          nonce: value.nonce,
          pkceVerifier: value.pkceVerifier,
          stateDigest: Buffer.from(value.stateDigest),
        });
      },
    } as unknown as OperatorAuthenticationRepository;
    const observedStates: string[] = [];
    const oidcClient: OperatorOidcClient = {
      ...unusedOidcMethods(),
      async beginAuthorization(state) {
        observedStates.push(state);
        return {
          authorizationUrl: new URL("https://identity.example.test/authorize?opaque=1"),
          nonce: "B".repeat(43),
          pkceVerifier: "A".repeat(43),
        };
      },
    };
    const source = Buffer.alloc(32, 0xab);
    const service = new OperatorAuthenticationService(
      repository,
      oidcClient,
      "https://ops.example.test",
      () => source,
    );

    await expect(service.beginLogin()).resolves.toEqual({
      authorizationUrl: new URL("https://identity.example.test/authorize?opaque=1"),
      transactionCookie: {
        name: "__Host-remoteops-oidc-transaction",
        options: {
          httpOnly: true,
          maxAge: 600,
          path: "/",
          sameSite: "lax",
          secure: true,
        },
        value: "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s",
      },
    });

    expect(observedStates).toEqual(["q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s"]);
    expect(storedTransactions).toEqual([
      {
        nonce: "B".repeat(43),
        pkceVerifier: "A".repeat(43),
        stateDigest: Buffer.from(
          "9a2db2e23f1504cd056606553ac049c5e718e8f9ce9233876df1a7a1821af885",
          "hex",
        ),
      },
    ]);
    expect(source.equals(Buffer.alloc(32))).toBe(true);
  });

  it("consumes one matching callback transaction and creates one mapped opaque session", async () => {
    const consumedDigests: Buffer[] = [];
    const createdSessions: unknown[] = [];
    const repository = {
      async consumeTransaction(stateDigest: Buffer) {
        consumedDigests.push(Buffer.from(stateDigest));
        return {
          nonce: "B".repeat(43),
          pkceVerifier: "A".repeat(43),
        };
      },
      async createSession(session: unknown) {
        const value = session as {
          authenticatedAt: Date;
          issuer: string;
          subject: string;
          tokenDigest: Buffer;
        };
        createdSessions.push({
          ...value,
          tokenDigest: Buffer.from(value.tokenDigest),
        });
        return true;
      },
      async storeTransaction() {
        throw new Error("unexpected transaction storage");
      },
    } as unknown as OperatorAuthenticationRepository;
    const completions: unknown[] = [];
    const callbackUrl = new URL(
      `https://ops.example.test/auth/callback?code=opaque-code&state=${"q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s"}`,
    );
    const oidcClient: OperatorOidcClient = {
      async beginAuthorization() {
        throw new Error("unexpected OIDC initiation");
      },
      async completeAuthorization(completion) {
        completions.push(completion);
        return {
          authenticatedAt: new Date("2026-08-05T13:00:00.000Z"),
          issuer: "https://identity.example.test/tenant",
          subject: "operator-subject",
        };
      },
    };
    const source = Buffer.alloc(32, 0xcd);
    const service = new OperatorAuthenticationService(
      repository,
      oidcClient,
      "https://ops.example.test",
      () => source,
    );

    await expect(
      service.completeLogin({
        callbackUrl,
        rawHeaders: [
          "host",
          "ops.example.test",
          "Cookie",
          "__Host-remoteops-oidc-transaction=q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s",
        ],
      }),
    ).resolves.toEqual({
      sessionCookie: {
        name: "__Host-remoteops-session",
        options: {
          httpOnly: true,
          maxAge: 28_800,
          path: "/",
          sameSite: "strict",
          secure: true,
        },
        value: "zc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc0",
      },
    });

    expect(consumedDigests.map((value) => value.toString("hex"))).toEqual([
      "9a2db2e23f1504cd056606553ac049c5e718e8f9ce9233876df1a7a1821af885",
    ]);
    expect(completions).toEqual([
      {
        callbackUrl,
        nonce: "B".repeat(43),
        pkceVerifier: "A".repeat(43),
        state: "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s",
      },
    ]);
    expect(createdSessions).toEqual([
      {
        authenticatedAt: new Date("2026-08-05T13:00:00.000Z"),
        issuer: "https://identity.example.test/tenant",
        subject: "operator-subject",
        tokenDigest: Buffer.from(
          "7969ec0fcb8b648dfde24b1d0ae24568d398dcc3a83b80a850f973238cdfd3d9",
          "hex",
        ),
      },
    ]);
    expect(source.equals(Buffer.alloc(32))).toBe(true);
  });

  it("normalizes mismatched, unmapped, and replayed callbacks without repeating provider work", async () => {
    let consumed = 0;
    let completed = 0;
    let created = 0;
    const repository = {
      async consumeTransaction() {
        consumed += 1;
        return consumed === 1 ? { nonce: "B".repeat(43), pkceVerifier: "A".repeat(43) } : undefined;
      },
      async createSession() {
        created += 1;
        return false;
      },
      async resolveSession() {
        throw new Error("unexpected session resolution");
      },
      async revokeSession() {
        throw new Error("unexpected session revocation");
      },
      async storeTransaction() {
        throw new Error("unexpected transaction storage");
      },
    } as unknown as OperatorAuthenticationRepository;
    const oidcClient: OperatorOidcClient = {
      async beginAuthorization() {
        throw new Error("unexpected OIDC initiation");
      },
      async completeAuthorization() {
        completed += 1;
        return {
          authenticatedAt: new Date("2026-08-05T13:00:00.000Z"),
          issuer: "https://identity.example.test/tenant",
          subject: "unmapped-operator",
        };
      },
    };
    const service = new OperatorAuthenticationService(
      repository,
      oidcClient,
      "https://ops.example.test",
    );
    const validState = "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s";
    const differentState = "zc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc0";
    const rawHeaders = ["Cookie", `__Host-remoteops-oidc-transaction=${validState}`];
    const validCallback = new URL(
      `https://ops.example.test/auth/callback?code=opaque&state=${validState}`,
    );

    await expect(
      service.completeLogin({
        callbackUrl: new URL(
          `https://ops.example.test/auth/callback?code=opaque&state=${differentState}`,
        ),
        rawHeaders,
      }),
    ).rejects.toThrowError("operator authentication failed");
    expect([consumed, completed, created]).toEqual([0, 0, 0]);

    await expect(
      service.completeLogin({ callbackUrl: validCallback, rawHeaders }),
    ).rejects.toThrowError("operator authentication failed");
    expect([consumed, completed, created]).toEqual([1, 1, 1]);

    await expect(
      service.completeLogin({ callbackUrl: validCallback, rawHeaders }),
    ).rejects.toThrowError("operator authentication failed");
    expect([consumed, completed, created]).toEqual([2, 1, 1]);
  });

  it("resolves and revokes only a canonical session, enforcing exact origin before unsafe lookup", async () => {
    const resolvedDigests: string[] = [];
    const revokedDigests: string[] = [];
    const repository = {
      async consumeTransaction() {
        throw new Error("unexpected transaction consumption");
      },
      async createSession() {
        throw new Error("unexpected session creation");
      },
      async resolveSession(tokenDigest: Buffer) {
        resolvedDigests.push(Buffer.from(tokenDigest).toString("hex"));
        return "11111111-1111-4111-8111-111111111111";
      },
      async revokeSession(tokenDigest: Buffer) {
        revokedDigests.push(Buffer.from(tokenDigest).toString("hex"));
      },
      async storeTransaction() {
        throw new Error("unexpected transaction storage");
      },
    } as unknown as OperatorAuthenticationRepository;
    const oidcClient: OperatorOidcClient = {
      async beginAuthorization() {
        throw new Error("unexpected OIDC initiation");
      },
      async completeAuthorization() {
        throw new Error("unexpected OIDC completion");
      },
    };
    const service = new OperatorAuthenticationService(
      repository,
      oidcClient,
      "https://ops.example.test",
    );
    const rawHeaders = [
      "Cookie",
      "__Host-remoteops-session=zc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc0",
    ];

    await expect(
      service.resolvePrincipal({ method: "GET", origin: undefined, rawHeaders }),
    ).resolves.toBe("11111111-1111-4111-8111-111111111111");
    await expect(
      service.resolvePrincipal({
        method: "POST",
        origin: "https://attacker.example.test",
        rawHeaders,
      }),
    ).resolves.toBeUndefined();
    await expect(
      service.resolvePrincipal({
        method: "POST",
        origin: "https://ops.example.test",
        rawHeaders: ["Origin", "https://ops.example.test", ...rawHeaders],
      }),
    ).resolves.toBe("11111111-1111-4111-8111-111111111111");
    await expect(
      service.logout({
        origin: "https://ops.example.test",
        rawHeaders: ["Origin", "https://ops.example.test", ...rawHeaders],
      }),
    ).resolves.toBeUndefined();

    expect(resolvedDigests).toEqual([
      "7969ec0fcb8b648dfde24b1d0ae24568d398dcc3a83b80a850f973238cdfd3d9",
      "7969ec0fcb8b648dfde24b1d0ae24568d398dcc3a83b80a850f973238cdfd3d9",
    ]);
    expect(revokedDigests).toEqual([
      "7969ec0fcb8b648dfde24b1d0ae24568d398dcc3a83b80a850f973238cdfd3d9",
    ]);
  });

  it("rejects a duplicated Origin field before unsafe session lookup", async () => {
    let resolveCalls = 0;
    const repository = {
      async consumeTransaction() {
        throw new Error("unexpected transaction consumption");
      },
      async createSession() {
        throw new Error("unexpected session creation");
      },
      async resolveSession() {
        resolveCalls += 1;
        return "11111111-1111-4111-8111-111111111111";
      },
      async revokeSession() {
        throw new Error("unexpected session revocation");
      },
      async storeTransaction() {
        throw new Error("unexpected transaction storage");
      },
    } as unknown as OperatorAuthenticationRepository;
    const oidcClient: OperatorOidcClient = {
      async beginAuthorization() {
        throw new Error("unexpected OIDC initiation");
      },
      async completeAuthorization() {
        throw new Error("unexpected OIDC completion");
      },
    };
    const service = new OperatorAuthenticationService(
      repository,
      oidcClient,
      "https://ops.example.test",
    );

    await expect(
      service.resolvePrincipal({
        method: "POST",
        origin: "https://ops.example.test",
        rawHeaders: [
          "Origin",
          "https://ops.example.test",
          "origin",
          "https://ops.example.test",
          "Cookie",
          "__Host-remoteops-session=zc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc0",
        ],
      }),
    ).resolves.toBeUndefined();
    expect(resolveCalls).toBe(0);
  });
});
