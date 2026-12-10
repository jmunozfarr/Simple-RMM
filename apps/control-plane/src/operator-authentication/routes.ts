import fastifyCookie from "@fastify/cookie";
import type { FastifyInstance, FastifyReply } from "fastify";

import {
  clearedOperatorSessionCookie,
  clearedOperatorTransactionCookie,
  disposeOpaqueAuthenticationBearer,
  extractOpaqueAuthenticationCookie,
  OPERATOR_SESSION_COOKIE_NAME,
  requireTrustedOriginForUnsafeRequest,
  type OperatorAuthenticationCookieDescriptor,
} from "./boundary.js";
import type {
  OperatorAuthenticationService,
  OperatorLoginCompletionInput,
  OperatorLogoutRequest,
} from "./service.js";

export type OperatorAuthenticationRouteService = Pick<
  OperatorAuthenticationService,
  "beginLogin" | "completeLogin" | "logout"
>;

export interface OperatorAuthenticationRouteOptions {
  readonly externalOrigin: string;
  readonly service: OperatorAuthenticationRouteService;
}

function sendDisabledAuthenticationResponse(reply: FastifyReply): FastifyReply {
  applyAuthenticationHeaders(reply);
  return reply.code(401).send({ error: "unauthenticated" });
}

function applyCookie(
  reply: FastifyReply,
  descriptor: OperatorAuthenticationCookieDescriptor,
): void {
  reply.setCookie(descriptor.name, descriptor.value, descriptor.options);
}

function applyAuthenticationHeaders(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store");
  reply.header(
    "Content-Security-Policy",
    "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  reply.header("Referrer-Policy", "no-referrer");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("X-Frame-Options", "DENY");
}

function redirect(reply: FastifyReply, location: string): FastifyReply {
  return reply.code(303).header("Location", location).send();
}

function logoutHasDisallowedFraming(rawHeaders: readonly string[]): boolean {
  let contentLengthFields = 0;
  if (rawHeaders.length % 2 !== 0) {
    return true;
  }

  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name === undefined || value === undefined) {
      return true;
    }

    const normalizedName = name.toLowerCase();
    if (normalizedName === "transfer-encoding") {
      return true;
    }
    if (normalizedName === "content-length") {
      contentLengthFields += 1;
      if (contentLengthFields > 1 || value !== "0") {
        return true;
      }
    }
  }

  return contentLengthFields !== 1;
}

function logoutHasDuplicateCookieFields(rawHeaders: readonly string[]): boolean {
  let cookieFields = 0;
  if (rawHeaders.length % 2 !== 0) {
    return true;
  }

  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name === undefined || value === undefined) {
      return true;
    }
    if (name.toLowerCase() === "cookie") {
      cookieFields += 1;
      if (cookieFields > 1) {
        return true;
      }
    }
  }

  return false;
}

function requireCanonicalLogoutCookieFraming(rawHeaders: readonly string[]): void {
  const sessionBearer = extractOpaqueAuthenticationCookie(rawHeaders, OPERATOR_SESSION_COOKIE_NAME);
  if (sessionBearer !== undefined) {
    disposeOpaqueAuthenticationBearer(sessionBearer);
  }
}

function isLogoutRequestTarget(rawUrl: string | undefined): boolean {
  return rawUrl === "/auth/logout" || rawUrl?.startsWith("/auth/logout?") === true;
}

export function registerDisabledOperatorAuthenticationRoutes(app: FastifyInstance): void {
  app.register((routes, _pluginOptions, done) => {
    routes.get("/auth/login", (_request, reply) => sendDisabledAuthenticationResponse(reply));
    routes.get("/auth/callback", (_request, reply) => sendDisabledAuthenticationResponse(reply));
    routes.post("/auth/logout", (_request, reply) => sendDisabledAuthenticationResponse(reply));
    done();
  });
}

export function registerOperatorAuthenticationRoutes(
  app: FastifyInstance,
  options: OperatorAuthenticationRouteOptions,
): void {
  app.register(fastifyCookie);

  app.register((routes, _pluginOptions, done) => {
    routes.addHook("onRequest", (request, reply, hookDone) => {
      if (request.method === "POST" && isLogoutRequestTarget(request.raw.url)) {
        let invalidLogoutPreflight =
          request.raw.url !== "/auth/logout" ||
          logoutHasDisallowedFraming(request.raw.rawHeaders) ||
          logoutHasDuplicateCookieFields(request.raw.rawHeaders);

        if (!invalidLogoutPreflight) {
          try {
            requireTrustedOriginForUnsafeRequest(
              request.method,
              request.headers.origin,
              options.externalOrigin,
              request.raw.rawHeaders,
            );
            requireCanonicalLogoutCookieFraming(request.raw.rawHeaders);
          } catch {
            invalidLogoutPreflight = true;
          }
        }

        if (invalidLogoutPreflight) {
          applyAuthenticationHeaders(reply);
          reply.code(400).send({ error: "invalid request" });
          return;
        }
      }

      hookDone();
    });

    // ADR-008: a browser posts the dashboards' empty "Sign out" form as
    // application/x-www-form-urlencoded, which would otherwise answer 415. The
    // preflight above already required one `Content-Length: 0` and no
    // Transfer-Encoding, so the body is empty and stays absent; any other body
    // would reach the route as a string, which it refuses.
    routes.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { bodyLimit: 1, parseAs: "string" },
      (_request, body, done) => {
        done(null, body === "" ? undefined : body);
      },
    );

    routes.get("/auth/login", async (request, reply) => {
      applyAuthenticationHeaders(reply);
      if (request.raw.url !== "/auth/login") {
        return reply.code(400).send({ error: "invalid request" });
      }

      try {
        const login = await options.service.beginLogin();
        applyCookie(reply, login.transactionCookie);
        return redirect(reply, login.authorizationUrl.href);
      } catch {
        return reply.code(503).send({ error: "authentication unavailable" });
      }
    });

    routes.get("/auth/callback", async (request, reply) => {
      applyAuthenticationHeaders(reply);
      applyCookie(reply, clearedOperatorTransactionCookie());

      try {
        const callbackUrl = new URL(request.raw.url ?? "", `${options.externalOrigin}/`);
        const input: OperatorLoginCompletionInput = {
          callbackUrl,
          rawHeaders: request.raw.rawHeaders,
        };
        const completion = await options.service.completeLogin(input);
        applyCookie(reply, completion.sessionCookie);
        return redirect(reply, "/dashboard");
      } catch {
        return reply.code(401).send({ error: "unauthenticated" });
      }
    });

    routes.post("/auth/logout", async (request, reply) => {
      applyAuthenticationHeaders(reply);
      if (request.raw.url !== "/auth/logout" || request.body !== undefined) {
        return reply.code(400).send({ error: "invalid request" });
      }

      try {
        requireCanonicalLogoutCookieFraming(request.raw.rawHeaders);
        requireTrustedOriginForUnsafeRequest(
          request.method,
          request.headers.origin,
          options.externalOrigin,
          request.raw.rawHeaders,
        );
        const input: OperatorLogoutRequest = {
          origin: request.headers.origin,
          rawHeaders: request.raw.rawHeaders,
        };
        await options.service.logout(input);
        applyCookie(reply, clearedOperatorSessionCookie());
        applyCookie(reply, clearedOperatorTransactionCookie());
        return redirect(reply, "/auth/login");
      } catch {
        return reply.code(403).send({ error: "forbidden" });
      }
    });
    done();
  });
}
