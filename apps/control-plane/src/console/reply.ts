import type { FastifyReply, FastifyRequest } from "fastify";

import type { Html } from "./html.js";

// How the console answers (ADR-008): every page and every
// redirect after a form goes through these functions, with the same browser
// controls, in place of copies in each route.

/** Only this origin's stylesheet loads; scripts, inline styles and frames stay blocked. */
export const CONSOLE_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export function applyConsoleHeaders(reply: FastifyReply): FastifyReply {
  return (
    reply
      .header("Cache-Control", "no-store")
      .header("Content-Security-Policy", CONSOLE_CONTENT_SECURITY_POLICY)
      // ADR-008: the referrer goes only to this origin, so the pages' forms
      // keep their Origin, which unsafe requests must carry.
      .header("Referrer-Policy", "same-origin")
      .header("X-Content-Type-Options", "nosniff")
      .header("X-Frame-Options", "DENY")
  );
}

export function sendConsolePage(reply: FastifyReply, status: number, page: Html): FastifyReply {
  return applyConsoleHeaders(reply)
    .code(status)
    .type("text/html; charset=utf-8")
    .send(page.toString());
}

/** `303` after a form, so that reloading the page does not post it again (ADR-008). */
export function sendConsoleRedirect(reply: FastifyReply, location: string): FastifyReply {
  return applyConsoleHeaders(reply).code(303).header("Location", location).send();
}

/** A console request: `/dashboard` or a path under it. The JSON routes keep JSON. */
export function isConsoleRequest(request: FastifyRequest): boolean {
  const path = request.url.split("?", 1)[0];
  return path === "/dashboard" || path?.startsWith("/dashboard/") === true;
}
