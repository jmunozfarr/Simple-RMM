import { randomBytes } from "node:crypto";

import type { FastifyBaseLogger, FastifyRequest } from "fastify";

// What the log keeps of a failed request, an operator's or a device's. An
// error's texts can quote customer data: PostgreSQL's message repeats a refused
// value, and its detail the whole row. So no text of the error is logged, and
// nothing of the request but its method and route. The error's class and code,
// names from the database schema and positions in the code say what failed, and
// where.

// Each pattern captures what may be logged of one of the error's properties.
const codePattern = /^([A-Z0-9_]{1,64})$/;
const schemaNamePattern = /^([a-z_][a-z0-9_]{0,62})$/;
// PostgreSQL's context starts with the function that raised the error, if one
// did. Anchored there, a value quoted further on cannot pass for a function.
const raisedByPattern = /^PL\/pgSQL function ([a-z0-9_.]+\([^()\n]*\) line \d+) at /;

export interface FailureDescription {
  readonly error: Readonly<{
    /** The error's class. */
    type: string;
    /** PostgreSQL's SQLSTATE, or the code of a Node.js or library error. */
    code: string | undefined;
    table: string | undefined;
    column: string | undefined;
    constraint: string | undefined;
    /** The database function that raised the error, and the line in its body. */
    raisedBy: string | undefined;
  }>;
  /** Positions in the code, innermost first. */
  readonly stack: readonly string[];
}

function captured(error: unknown, property: string, pattern: RegExp): string | undefined {
  const value: unknown =
    typeof error === "object" && error !== null ? Reflect.get(error, property) : undefined;
  return typeof value === "string" ? pattern.exec(value)?.[1] : undefined;
}

// A trace starts by repeating the message, which can take several lines and
// imitate a position, so the positions are read only after it.
function codePositions(error: unknown): readonly string[] {
  if (!(error instanceof Error) || typeof error.stack !== "string") {
    return [];
  }
  const message = error.stack.indexOf(error.message);
  return message === -1
    ? []
    : error.stack
        .slice(message + error.message.length)
        .split("\n")
        .filter((line) => line.startsWith("    at "))
        .map((line) => line.trim());
}

export function describeFailure(error: unknown): FailureDescription {
  return {
    error: {
      type: error instanceof Error ? error.constructor.name : typeof error,
      code: captured(error, "code", codePattern),
      table: captured(error, "table", schemaNamePattern),
      column: captured(error, "column", schemaNamePattern),
      constraint: captured(error, "constraint", schemaNamePattern),
      raisedBy: captured(error, "where", raisedByPattern),
    },
    stack: codePositions(error),
  };
}

function describeFailedRequest(request: FastifyRequest, error: unknown) {
  return {
    method: request.method,
    // The route's pattern, never the URL, which can hold identifiers.
    route: request.routeOptions.url,
    ...describeFailure(error),
  };
}

/**
 * Logs a request that fails with `500`. Returns the reference that its answer
 * shows, random and new each time, to find the failure in the log.
 */
export function logOperatorFailure(
  logger: Pick<FastifyBaseLogger, "error">,
  request: FastifyRequest,
  error: unknown,
): string {
  const reference = randomBytes(6).toString("hex");
  logger.error(
    { event: "operator-request-failed", reference, ...describeFailedRequest(request, error) },
    "operator request failed",
  );
  return reference;
}

/**
 * Logs a session that could not be read. Its request answers `401`, as one
 * without a session does, so there is no reference to show.
 */
export function logOperatorSessionFailure(
  logger: Pick<FastifyBaseLogger, "error">,
  request: FastifyRequest,
  error: unknown,
): void {
  logger.error(
    { event: "operator-session-read-failed", ...describeFailedRequest(request, error) },
    "operator session read failed",
  );
}
