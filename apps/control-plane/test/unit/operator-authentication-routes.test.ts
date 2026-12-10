import Fastify from "fastify";
import { describe, expect, it } from "vitest";

import {
  createOpaqueAuthenticationBearer,
  digestOpaqueAuthenticationBearer,
  disposeOpaqueAuthenticationBearer,
  encodeOpaqueAuthenticationBearer,
} from "../../src/operator-authentication/boundary.js";
import type { OperatorOidcClient } from "../../src/operator-authentication/oidc-client.js";
import type { OperatorAuthenticationRepository } from "../../src/operator-authentication/repository.js";
import {
  registerOperatorAuthenticationRoutes,
  type OperatorAuthenticationRouteService,
} from "../../src/operator-authentication/routes.js";
import { OperatorAuthenticationService } from "../../src/operator-authentication/service.js";

import { sendRawRequest } from "./support.js";

function setCookies(value: string | string[] | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

describe("operator authentication routes", () => {
  it("rejects raw logout body framing before a body parser or authentication side effect", async () => {
    const calls: string[] = [];
    let parserCalls = 0;
    let preParsingCalls = 0;
    const service: OperatorAuthenticationRouteService = {
      async beginLogin() {
        calls.push("begin");
        throw new Error("unexpected login initiation");
      },
      async completeLogin() {
        calls.push("complete");
        throw new Error("unexpected callback completion");
      },
      async logout() {
        calls.push("logout");
      },
    };
    const app = Fastify();
    app.addHook("preParsing", (_request, _reply, payload, done) => {
      preParsingCalls += 1;
      done(null, payload);
    });
    app.addContentTypeParser("text/plain", (_request, _payload, done) => {
      parserCalls += 1;
      done(null, {});
    });
    registerOperatorAuthenticationRoutes(app, {
      externalOrigin: "https://ops.example.test",
      service,
    });

    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (address === null || typeof address === "string") {
        throw new Error("operator authentication test listener address is invalid");
      }

      const responses = await Promise.all([
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Type: text/plain\r\n" +
            "Content-Length: 1\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            "x",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Type: text/plain\r\n" +
            "Transfer-Encoding: chunked\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            "0\r\n\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Length: 0\r\n" +
            "Content-Length: 0\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Length: 0\r\n" +
            "Transfer-Encoding: chunked\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            "0\r\n\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Length: 00\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Length: 0, 0\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Length: +0\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Length: -0\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Length: 0\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            `Cookie: __Host-remoteops-session=${"q".repeat(43)}\r\n` +
            "Cookie: unrelated=1\r\n" +
            "Content-Length: 0\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout?returnTo=%2Fsites HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Type: text/plain\r\n" +
            "Content-Length: 1\r\n" +
            "Connection: close\r\n" +
            "\r\n" +
            "x",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout?returnTo=%2Fsites HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Type: text/plain\r\n" +
            "Content-Length: 0\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            "Content-Type: text/plain\r\n" +
            "Content-Length: 0\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            "Origin: https://ops.example.test\r\n" +
            `Cookie: __Host-remoteops-session=${"q".repeat(43)}\r\n` +
            "Cookie: unrelated=1\r\n" +
            "Content-Type: text/plain\r\n" +
            "Content-Length: 0\r\n" +
            "Connection: close\r\n" +
            "\r\n",
        ),
      ]);

      for (const response of responses) {
        expect(response).toMatch(/^HTTP\/1\.1 (400|403) /);
        expect(response).not.toContain("provider token and database details");
        expect(response.toLowerCase()).not.toContain("set-cookie");
      }
      const malformedQueryResponse = responses.at(-4);
      const queryAmbiguityResponse = responses.at(-3);
      const duplicateOriginResponse = responses.at(-2);
      const duplicateCookieResponse = responses.at(-1);
      for (const response of [
        malformedQueryResponse,
        queryAmbiguityResponse,
        duplicateOriginResponse,
        duplicateCookieResponse,
      ]) {
        expect(response).toMatch(/^HTTP\/1\.1 400 /);
        expect(response).toContain('{"error":"invalid request"}');
        expect(response?.toLowerCase()).toContain("cache-control: no-store");
        expect(response?.toLowerCase()).not.toContain("set-cookie");
      }
      expect(parserCalls).toBe(0);
      expect(preParsingCalls).toBe(0);
      expect(calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("revokes exactly the canonical raw TCP logout session bearer after exact Origin validation", async () => {
    const sessionBearer = createOpaqueAuthenticationBearer(() => new Uint8Array(32).fill(29));
    const expectedSessionDigest = digestOpaqueAuthenticationBearer(sessionBearer);
    const revokedSessionDigests: Buffer[] = [];
    const repository: Pick<
      OperatorAuthenticationRepository,
      | "consumeTransaction"
      | "createSession"
      | "resolveSession"
      | "revokeSession"
      | "storeTransaction"
    > = {
      async consumeTransaction() {
        throw new Error("unexpected transaction consumption");
      },
      async createSession() {
        throw new Error("unexpected session creation");
      },
      async resolveSession() {
        throw new Error("unexpected session resolution");
      },
      async revokeSession(tokenDigest) {
        revokedSessionDigests.push(Buffer.from(tokenDigest));
      },
      async storeTransaction() {
        throw new Error("unexpected transaction storage");
      },
    };
    const oidcClient: OperatorOidcClient = {
      async beginAuthorization() {
        throw new Error("unexpected login initiation");
      },
      async completeAuthorization() {
        throw new Error("unexpected callback completion");
      },
    };
    const service = new OperatorAuthenticationService(
      repository,
      oidcClient,
      "https://ops.example.test",
    );
    const app = Fastify();
    registerOperatorAuthenticationRoutes(app, {
      externalOrigin: "https://ops.example.test",
      service,
    });

    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (address === null || typeof address === "string") {
        throw new Error("operator authentication test listener address is invalid");
      }

      const response = await sendRawRequest(
        address.port,
        "POST /auth/logout HTTP/1.1\r\n" +
          "Host: ops.example.test\r\n" +
          "Origin: https://ops.example.test\r\n" +
          `Cookie: __Host-remoteops-session=${encodeOpaqueAuthenticationBearer(sessionBearer)}\r\n` +
          "Content-Length: 0\r\n" +
          "Connection: close\r\n" +
          "\r\n",
      );

      expect(response).toMatch(/^HTTP\/1\.1 303 /);
      expect(response).toContain("location: /auth/login");
      expect(response.toLowerCase()).toContain(
        "set-cookie: __host-remoteops-session=; max-age=0; path=/; expires=thu, 01 jan 1970 00:00:00 gmt; httponly; secure; samesite=strict",
      );
      expect(response.toLowerCase()).toContain(
        "set-cookie: __host-remoteops-oidc-transaction=; max-age=0; path=/; expires=thu, 01 jan 1970 00:00:00 gmt; httponly; secure; samesite=lax",
      );
      expect(revokedSessionDigests).toHaveLength(1);
      expect(revokedSessionDigests[0]).toEqual(expectedSessionDigest);
    } finally {
      try {
        await app.close();
      } finally {
        expectedSessionDigest.fill(0);
        for (const revokedSessionDigest of revokedSessionDigests) {
          revokedSessionDigest.fill(0);
        }
        disposeOpaqueAuthenticationBearer(sessionBearer);
      }
    }
  });

  it("signs out from a browser's empty URL-encoded form only with the exact Origin", async () => {
    const sessionBearer = createOpaqueAuthenticationBearer(() => new Uint8Array(32).fill(31));
    const expectedSessionDigest = digestOpaqueAuthenticationBearer(sessionBearer);
    const revokedSessionDigests: Buffer[] = [];
    const repository: Pick<
      OperatorAuthenticationRepository,
      | "consumeTransaction"
      | "createSession"
      | "resolveSession"
      | "revokeSession"
      | "storeTransaction"
    > = {
      async consumeTransaction() {
        throw new Error("unexpected transaction consumption");
      },
      async createSession() {
        throw new Error("unexpected session creation");
      },
      async resolveSession() {
        throw new Error("unexpected session resolution");
      },
      async revokeSession(tokenDigest) {
        revokedSessionDigests.push(Buffer.from(tokenDigest));
      },
      async storeTransaction() {
        throw new Error("unexpected transaction storage");
      },
    };
    const oidcClient: OperatorOidcClient = {
      async beginAuthorization() {
        throw new Error("unexpected login initiation");
      },
      async completeAuthorization() {
        throw new Error("unexpected callback completion");
      },
    };
    const service = new OperatorAuthenticationService(
      repository,
      oidcClient,
      "https://ops.example.test",
    );
    const app = Fastify();
    registerOperatorAuthenticationRoutes(app, {
      externalOrigin: "https://ops.example.test",
      service,
    });

    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (address === null || typeof address === "string") {
        throw new Error("operator authentication test listener address is invalid");
      }
      // ADR-008: the dashboards' "Sign out" form, as a browser posts it.
      const postForm = (origin: string, body = "") =>
        sendRawRequest(
          address.port,
          "POST /auth/logout HTTP/1.1\r\n" +
            "Host: ops.example.test\r\n" +
            `Origin: ${origin}\r\n` +
            `Cookie: __Host-remoteops-session=${encodeOpaqueAuthenticationBearer(sessionBearer)}\r\n` +
            "Content-Type: application/x-www-form-urlencoded\r\n" +
            `Content-Length: ${String(body.length)}\r\n` +
            "Connection: close\r\n" +
            "\r\n" +
            body,
        );

      for (const refused of [
        await postForm("null"),
        await postForm("https://evil.example"),
        await postForm("https://ops.example.test", "a=1"),
      ]) {
        expect(refused).toMatch(/^HTTP\/1\.1 400 /);
        expect(refused).toContain('{"error":"invalid request"}');
        expect(refused.toLowerCase()).not.toContain("set-cookie");
      }
      expect(revokedSessionDigests).toHaveLength(0);

      const response = await postForm("https://ops.example.test");
      expect(response).toMatch(/^HTTP\/1\.1 303 /);
      expect(response).toContain("location: /auth/login");
      expect(response.toLowerCase()).toContain(
        "set-cookie: __host-remoteops-session=; max-age=0; path=/; expires=thu, 01 jan 1970 00:00:00 gmt; httponly; secure; samesite=strict",
      );
      expect(revokedSessionDigests).toHaveLength(1);
      expect(revokedSessionDigests[0]).toEqual(expectedSessionDigest);
    } finally {
      try {
        await app.close();
      } finally {
        expectedSessionDigest.fill(0);
        for (const revokedSessionDigest of revokedSessionDigests) {
          revokedSessionDigest.fill(0);
        }
        disposeOpaqueAuthenticationBearer(sessionBearer);
      }
    }
  });

  it("rejects malformed logout framing and raw Origin fields before authentication side effects", async () => {
    const calls: string[] = [];
    const service: OperatorAuthenticationRouteService = {
      async beginLogin() {
        calls.push("begin");
        throw new Error("unexpected login initiation");
      },
      async completeLogin() {
        calls.push("complete");
        throw new Error("unexpected callback completion");
      },
      async logout() {
        calls.push("logout");
      },
    };
    const app = Fastify();
    registerOperatorAuthenticationRoutes(app, {
      externalOrigin: "https://ops.example.test",
      service,
    });

    try {
      const login = await app.inject({
        method: "GET",
        url: "/auth/login?returnTo=https%3A%2F%2Fattacker.example.test",
      });
      const logoutResponses = await Promise.all([
        app.inject({
          headers: { origin: "https://ops.example.test" },
          method: "POST",
          url: "/auth/logout?returnTo=%2Fsites",
        }),
        app.inject({
          headers: { origin: "https://ops.example.test" },
          method: "POST",
          payload: { ignored: true },
          url: "/auth/logout",
        }),
        app.inject({ method: "POST", url: "/auth/logout" }),
        app.inject({
          headers: { origin: "https://attacker.example.test" },
          method: "POST",
          url: "/auth/logout",
        }),
        app.inject({
          headers: {
            origin: ["https://ops.example.test", "https://ops.example.test"] as unknown as string,
          },
          method: "POST",
          url: "/auth/logout",
        }),
        app.inject({
          headers: { origin: " https://ops.example.test" },
          method: "POST",
          url: "/auth/logout",
        }),
      ]);

      expect(login.statusCode).toBe(400);
      expect(login.json()).toEqual({ error: "invalid request" });
      expect(login.headers["cache-control"]).toBe("no-store");
      expect(setCookies(login.headers["set-cookie"])).toEqual([]);
      for (const response of logoutResponses) {
        expect([400, 403]).toContain(response.statusCode);
        expect(response.json()).toEqual(
          response.statusCode === 400 ? { error: "invalid request" } : { error: "forbidden" },
        );
        expect(setCookies(response.headers["set-cookie"])).toEqual([]);
        expect(response.headers["cache-control"]).toBe("no-store");
      }
      expect(calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("clears fixed cookies and suppresses sensitive authentication failures", async () => {
    const sensitiveFailure = "provider token and database details";
    const service: OperatorAuthenticationRouteService = {
      async beginLogin() {
        throw new Error(sensitiveFailure);
      },
      async completeLogin() {
        throw new Error(sensitiveFailure);
      },
      async logout() {
        throw new Error(sensitiveFailure);
      },
    };
    const app = Fastify();
    registerOperatorAuthenticationRoutes(app, {
      externalOrigin: "https://ops.example.test",
      service,
    });

    try {
      const login = await app.inject({ method: "GET", url: "/auth/login" });
      expect(login.statusCode).toBe(503);
      expect(login.json()).toEqual({ error: "authentication unavailable" });
      expect(login.body).not.toContain(sensitiveFailure);
      expect(setCookies(login.headers["set-cookie"])).toEqual([]);

      const callback = await app.inject({
        headers: {
          cookie: `${"__Host-remoteops-oidc-transaction="}${"q".repeat(43)}`,
        },
        method: "GET",
        url: `/auth/callback?code=opaque&state=${"q".repeat(43)}`,
      });
      expect(callback.statusCode).toBe(401);
      expect(callback.json()).toEqual({ error: "unauthenticated" });
      expect(callback.body).not.toContain(sensitiveFailure);
      expect(setCookies(callback.headers["set-cookie"])).toEqual([
        "__Host-remoteops-oidc-transaction=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax",
      ]);

      const logout = await app.inject({
        headers: {
          cookie: `${"__Host-remoteops-session="}${"q".repeat(43)}`,
          "content-length": "0",
          origin: "https://attacker.example.test",
        },
        method: "POST",
        url: "/auth/logout",
      });
      expect(logout.statusCode).toBe(400);
      expect(logout.json()).toEqual({ error: "invalid request" });
      expect(logout.body).not.toContain(sensitiveFailure);
      expect(setCookies(logout.headers["set-cookie"])).toEqual([]);

      for (const response of [login, callback, logout]) {
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers["content-security-policy"]).toBe(
          "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        );
        expect(response.headers["referrer-policy"]).toBe("no-referrer");
        expect(response.headers["x-content-type-options"]).toBe("nosniff");
        expect(response.headers["x-frame-options"]).toBe("DENY");
      }
    } finally {
      await app.close();
    }
  });

  it("rotates fixed cookies through login, callback, and exact-origin logout", async () => {
    const callbackInputs: unknown[] = [];
    const logoutInputs: unknown[] = [];
    const service: OperatorAuthenticationRouteService = {
      async beginLogin() {
        return {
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
        };
      },
      async completeLogin(input) {
        callbackInputs.push(input);
        return {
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
        };
      },
      async logout(input) {
        logoutInputs.push(input);
      },
    };
    const app = Fastify();
    registerOperatorAuthenticationRoutes(app, {
      externalOrigin: "https://ops.example.test",
      service,
    });

    try {
      const login = await app.inject({ method: "GET", url: "/auth/login" });
      expect(login.statusCode).toBe(303);
      expect(login.headers.location).toBe("https://identity.example.test/authorize?opaque=1");
      expect(login.headers["cache-control"]).toBe("no-store");
      expect(setCookies(login.headers["set-cookie"])).toEqual([
        "__Host-remoteops-oidc-transaction=q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax",
      ]);

      const callbackUrl = `/auth/callback?code=opaque-code&state=${"q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s"}`;
      const callback = await app.inject({
        headers: {
          cookie: "__Host-remoteops-oidc-transaction=q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s",
        },
        method: "GET",
        url: callbackUrl,
      });
      expect(callback.statusCode).toBe(303);
      expect(callback.headers.location).toBe("/dashboard");
      expect(setCookies(callback.headers["set-cookie"])).toEqual([
        "__Host-remoteops-oidc-transaction=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax",
        "__Host-remoteops-session=zc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc0; Max-Age=28800; Path=/; HttpOnly; Secure; SameSite=Strict",
      ]);
      expect(callbackInputs).toHaveLength(1);
      expect(callbackInputs[0]).toMatchObject({
        callbackUrl: new URL(`https://ops.example.test${callbackUrl}`),
      });

      const logout = await app.inject({
        headers: {
          cookie: "__Host-remoteops-session=zc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc3Nzc0",
          "content-length": "0",
          origin: "https://ops.example.test",
        },
        method: "POST",
        url: "/auth/logout",
      });
      expect(logout.statusCode).toBe(303);
      expect(logout.headers.location).toBe("/auth/login");
      expect(setCookies(logout.headers["set-cookie"])).toEqual([
        "__Host-remoteops-session=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Strict",
        "__Host-remoteops-oidc-transaction=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax",
      ]);
      expect(logoutInputs).toHaveLength(1);
      expect(logoutInputs[0]).toMatchObject({ origin: "https://ops.example.test" });
    } finally {
      await app.close();
    }
  });
});
