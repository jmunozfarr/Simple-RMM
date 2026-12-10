import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { notice, pageHead, pageSection } from "../src/console/components.js";
import { html, type Html } from "../src/console/html.js";
import { renderConsolePage } from "../src/console/layout.js";
import { readConsolePreferences, type ConsolePreferences } from "../src/console/preferences.js";
import { applyConsoleHeaders, sendConsolePage } from "../src/console/reply.js";
import {
  createOpaqueAuthenticationBearer,
  digestOpaqueAuthenticationBearer,
  disposeOpaqueAuthenticationBearer,
  encodeOpaqueAuthenticationBearer,
  extractOpaqueAuthenticationCookie,
  requireTrustedOriginForUnsafeRequest,
} from "../src/operator-authentication/boundary.js";
import type { TrustedPrincipalResolver } from "../src/tenant-authorization/context.js";
import {
  developmentSeedUsers,
  type DevelopmentSeedMembership,
  type DevelopmentSeedUser,
} from "./seeded-users.js";

// Development sign-in (ADR-011). It lives outside src/ and is never part of the
// production build. It only chooses which seeded user a request acts as; every
// action is still authorized by the production policy and repositories.

export const DEVELOPMENT_SESSION_COOKIE_NAME = "__Host-remoteops-development-session";
/** The console's `401` page links here in the development server (ADR-008). */
export const DEVELOPMENT_SIGN_IN_PATH = "/dev/login";
const SESSION_LIFETIME_SECONDS = 28_800;
const MAXIMUM_SESSIONS = 64;
const FORM_BODY_LIMIT_BYTES = 1024;

interface DevelopmentSession {
  readonly expiresAt: number;
  readonly userId: string;
}

export interface DevelopmentSessions {
  /** Ends the session named by the request cookie, if there is one. */
  end(rawHeaders: readonly string[]): void;
  /** Replaces the OIDC session resolver. Unsafe requests need the exact development origin. */
  readonly resolvePrincipal: TrustedPrincipalResolver;
  /** The signed-in user, for display on the sign-in page only. */
  signedInUserId(rawHeaders: readonly string[]): string | undefined;
  /** Starts a session for a user and returns the cookie value. */
  start(userId: string): string;
}

export interface DevelopmentSignInRouteOptions {
  readonly origin: string;
  readonly sessions: DevelopmentSessions;
}

export function createDevelopmentSessions(
  origin: string,
  now: () => number = Date.now,
): DevelopmentSessions {
  // Keyed by the SHA-256 digest of the cookie value, as production sessions are.
  // Held in memory only, so a restart signs everyone out.
  const sessions = new Map<string, DevelopmentSession>();

  function sessionKey(rawHeaders: readonly string[]): string | undefined {
    const bearer = extractOpaqueAuthenticationCookie(rawHeaders, DEVELOPMENT_SESSION_COOKIE_NAME);
    if (bearer === undefined) {
      return undefined;
    }

    const digest = digestOpaqueAuthenticationBearer(bearer);
    try {
      return digest.toString("hex");
    } finally {
      digest.fill(0);
      disposeOpaqueAuthenticationBearer(bearer);
    }
  }

  function activeUserId(rawHeaders: readonly string[]): string | undefined {
    const key = sessionKey(rawHeaders);
    if (key === undefined) {
      return undefined;
    }

    const session = sessions.get(key);
    if (session === undefined) {
      return undefined;
    }
    if (session.expiresAt <= now()) {
      sessions.delete(key);
      return undefined;
    }

    return session.userId;
  }

  return {
    end(rawHeaders) {
      let key: string | undefined;
      try {
        key = sessionKey(rawHeaders);
      } catch {
        return;
      }
      if (key !== undefined) {
        sessions.delete(key);
      }
    },
    resolvePrincipal: (request) => {
      try {
        requireTrustedOriginForUnsafeRequest(
          request.method,
          request.headers.origin,
          origin,
          request.raw.rawHeaders,
        );
        return activeUserId(request.raw.rawHeaders);
      } catch {
        return undefined;
      }
    },
    signedInUserId(rawHeaders) {
      try {
        return activeUserId(rawHeaders);
      } catch {
        return undefined;
      }
    },
    start(userId) {
      const bearer = createOpaqueAuthenticationBearer();
      const digest = digestOpaqueAuthenticationBearer(bearer);
      try {
        for (const oldestKey of sessions.keys()) {
          if (sessions.size < MAXIMUM_SESSIONS) {
            break;
          }
          sessions.delete(oldestKey);
        }
        sessions.set(digest.toString("hex"), {
          expiresAt: now() + SESSION_LIFETIME_SECONDS * 1000,
          userId,
        });
        return encodeOpaqueAuthenticationBearer(bearer);
      } finally {
        digest.fill(0);
        disposeOpaqueAuthenticationBearer(bearer);
      }
    },
  };
}

function sessionCookie(value: string): string {
  return `${DEVELOPMENT_SESSION_COOKIE_NAME}=${value}; Max-Age=${SESSION_LIFETIME_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

function clearedSessionCookie(): string {
  return `${DEVELOPMENT_SESSION_COOKIE_NAME}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

function hasTrustedOrigin(request: FastifyRequest, origin: string): boolean {
  try {
    requireTrustedOriginForUnsafeRequest(
      request.method,
      request.headers.origin,
      origin,
      request.raw.rawHeaders,
    );
    return true;
  } catch {
    return false;
  }
}

function selectedSeedUser(body: unknown): DevelopmentSeedUser | undefined {
  if (typeof body !== "string") {
    return undefined;
  }

  const fields = [...new URLSearchParams(body)];
  const field = fields[0];
  if (fields.length !== 1 || field === undefined || field[0] !== "userId") {
    return undefined;
  }

  return developmentSeedUsers.find((user) => user.id === field[1]);
}

const roleNames = { administrator: "Administrator", operator: "Operator" } as const;

function renderMembership(membership: DevelopmentSeedMembership): Html {
  return html`<li>${roleNames[membership.role]} in ${membership.organizationName} <code class="sub">${membership.organizationId}</code></li>`;
}

function renderUser(user: DevelopmentSeedUser): Html {
  return html`<li class="person"><div class="stackv"><h2>${user.displayName}</h2><ul>${user.memberships.map(renderMembership)}</ul></div><form method="post" action="/dev/login"><input type="hidden" name="userId" value="${user.id}"><button class="btn btn-primary" type="submit">Sign in as ${user.displayName}</button></form></li>`;
}

// The development sign-in in the console layout (ADR-008), without the
// console's navigation: it is not the console's own sign-in.
export function renderDevelopmentSignInPage(
  signedInUserId: string | undefined,
  preferences: ConsolePreferences,
): Html {
  const signedIn = developmentSeedUsers.find((user) => user.id === signedInUserId);
  const status =
    signedIn === undefined
      ? html`<p class="section">You are not signed in.</p>`
      : html`<div class="panel panel-quiet section"><p>Signed in as <strong>${signedIn.displayName}</strong>.</p><div class="actions"><a class="btn btn-primary" href="/dashboard">Open the console</a><form method="post" action="/dev/logout"><button class="btn btn-secondary" type="submit">Sign out</button></form></div></div>`;

  const pages = html`<ul><li>Console: the <a href="/dashboard">overview</a>, <a href="/dashboard/devices">devices</a>, <a href="/dashboard/incidents">incidents</a>, <a href="/dashboard/remote-jobs">remote jobs</a> and <a href="/dashboard/runbooks">runbooks</a></li><li>JSON APIs: <a href="/sites"><code>/sites</code></a>, <a href="/assets"><code>/assets</code></a>, <a href="/runbooks"><code>/runbooks</code></a> and <a href="/remote-jobs"><code>/remote-jobs</code></a></li></ul>`;

  return renderConsolePage({
    main: html`${pageHead(
      "Sign in for development",
      "Choose a synthetic user from the seed data. Every request is then authorized by that user's memberships and roles.",
    )}${notice(
      "info",
      "Local development only",
      "This page exists only in the development environment. The console's real sign-in is your organization's identity provider (OIDC).",
    )}${status}<ul class="people section">${developmentSeedUsers.map(renderUser)}</ul>${pageSection("pages", "Pages and APIs", pages)}`,
    preferences,
    title: "Sign in for development",
    viewer: undefined,
  });
}

// Ends the caller's development session and returns to the sign-in page.
function signOut(
  request: FastifyRequest,
  reply: FastifyReply,
  options: DevelopmentSignInRouteOptions,
): FastifyReply {
  applyConsoleHeaders(reply);
  if (!hasTrustedOrigin(request, options.origin)) {
    return reply.code(403).send({ error: "forbidden" });
  }

  options.sessions.end(request.raw.rawHeaders);
  reply.header("Set-Cookie", clearedSessionCookie());
  return reply.code(303).header("Location", "/dev/login").send();
}

export function registerDevelopmentSignInRoutes(
  app: FastifyInstance,
  options: DevelopmentSignInRouteOptions,
): void {
  // ADR-008: the dashboards' sign-out form posts to /auth/logout, which
  // answers 401 while operator OIDC is disabled. Here it ends the development
  // session instead, before the disabled route or any body parsing runs.
  app.addHook("onRequest", (request, reply, done) => {
    if (request.method !== "POST" || request.raw.url !== "/auth/logout") {
      done();
      return;
    }
    signOut(request, reply, options);
  });

  app.register((routes, _pluginOptions, done) => {
    // Browser forms post URL-encoded bodies. The parser is scoped to these routes.
    routes.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { bodyLimit: FORM_BODY_LIMIT_BYTES, parseAs: "string" },
      (_request, body, parsed) => {
        parsed(null, body);
      },
    );

    routes.get("/dev/login", (request, reply) => {
      const signedInUserId = options.sessions.signedInUserId(request.raw.rawHeaders);
      return sendConsolePage(
        reply,
        200,
        renderDevelopmentSignInPage(signedInUserId, readConsolePreferences(request.headers.cookie)),
      );
    });

    routes.post("/dev/login", (request, reply) => {
      applyConsoleHeaders(reply);
      if (!hasTrustedOrigin(request, options.origin)) {
        return reply.code(403).send({ error: "forbidden" });
      }

      const user = selectedSeedUser(request.body);
      if (user === undefined) {
        return reply.code(400).send({ error: "invalid request" });
      }

      options.sessions.end(request.raw.rawHeaders);
      reply.header("Set-Cookie", sessionCookie(options.sessions.start(user.id)));
      return reply.code(303).header("Location", "/dashboard").send();
    });

    routes.post("/dev/logout", (request, reply) => signOut(request, reply, options));

    done();
  });
}
