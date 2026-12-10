import type { FastifyInstance } from "fastify";
import { z } from "zod";

// Dashboard forms (ADR-008). Browsers post them URL-encoded from the
// dashboard pages; the session cookie and the exact Origin are checked before
// any body is read, as for every unsafe request.

// A reason holds at most 1,024 characters, which URL-encode to at most about
// 9 KiB.
const DASHBOARD_FORM_BODY_LIMIT_BYTES = 16 * 1024;

/**
 * Makes URL-encoded forms the only body that these routes parse: JSON, text
 * and every other content type answer 415. Call it inside the plugin that
 * holds the form routes, so the change stays scoped to them.
 */
export function acceptOnlyDashboardForms(formRoutes: FastifyInstance): void {
  formRoutes.removeAllContentTypeParsers();
  formRoutes.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { bodyLimit: DASHBOARD_FORM_BODY_LIMIT_BYTES, parseAs: "string" },
    (_request, body, done) => {
      done(null, body);
    },
  );
}

/**
 * Returns the form's fields when every name is allowed and appears at most
 * once, or undefined. The route's schema checks the values.
 */
export function readDashboardForm(
  body: unknown,
  allowedNames: readonly string[],
): ReadonlyMap<string, string> | undefined {
  if (typeof body !== "string") {
    return undefined;
  }

  const fields = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(body)) {
    if (!allowedNames.includes(name) || fields.has(name)) {
      return undefined;
    }
    fields.set(name, value);
  }
  return fields;
}

/**
 * An identifier in a form's hidden field, in lower case, as the page renders it
 * and the database returns it: a repeated post then compares equal to the
 * record that the first one created (ADR-008).
 */
export const formIdentifierSchema = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase());

/** Browsers submit a textarea's line breaks as CRLF; the JSON routes store LF. */
export function normalizeFormLineBreaks(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}
