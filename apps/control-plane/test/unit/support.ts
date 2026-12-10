import { createConnection } from "node:net";
import { inspect } from "node:util";

import type { FastifyInstance } from "fastify";
import type { QueryResult, QueryResultRow } from "pg";
import { expect } from "vitest";

import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

// Helpers of more than one unit test.

/** Answers the policy's only question: has the operator a membership that allows the action? */
export class MembershipDatabase {
  constructor(private readonly hasMembership: boolean) {}

  query<Row extends QueryResultRow>(): Promise<QueryResult<Row>> {
    return Promise.resolve({
      command: "SELECT",
      fields: [],
      oid: 0,
      rowCount: 1,
      rows: [{ has_membership: this.hasMembership } as unknown as Row],
    });
  }
}

/** The scope that the real policy gives to a member for the action. */
export async function authorizationScopeFor(
  principalId: string,
  action: string,
): Promise<AuthorizationScope> {
  const policy = createMembershipAuthorizationPolicy(new MembershipDatabase(true));
  const scope = await policy.authorize({ kind: "operator", userId: principalId }, action);

  if (scope === undefined) {
    throw new Error("the test policy did not return a scope");
  }

  return scope;
}

/** What a recording database answers to one query. */
export interface QueryResponse {
  readonly rowCount: number;
  readonly rows: readonly QueryResultRow[];
}

export function response(rows: readonly QueryResultRow[], rowCount = rows.length): QueryResponse {
  return { rowCount, rows };
}

export class RecordingLogger {
  readonly records: unknown[][] = [];
  level = "info";

  child(): this {
    return this;
  }

  debug(...arguments_: unknown[]): void {
    this.records.push(arguments_);
  }

  error(...arguments_: unknown[]): void {
    this.records.push(arguments_);
  }

  fatal(...arguments_: unknown[]): void {
    this.records.push(arguments_);
  }

  info(...arguments_: unknown[]): void {
    this.records.push(arguments_);
  }

  trace(...arguments_: unknown[]): void {
    this.records.push(arguments_);
  }

  warn(...arguments_: unknown[]): void {
    this.records.push(arguments_);
  }
}

export function expectMarkersAbsent(value: unknown, markers: readonly string[]): void {
  const json = JSON.stringify(value) ?? "";
  const printed = inspect(value);

  for (const marker of markers) {
    expect(json).not.toContain(marker);
    expect(printed).not.toContain(marker);
  }
}

export function formBody(fields: Readonly<Record<string, string>>): string {
  return new URLSearchParams(fields).toString();
}

export function postForm(
  app: FastifyInstance,
  url: string,
  payload: string,
  contentType = "application/x-www-form-urlencoded",
) {
  return app.inject({ headers: { "content-type": contentType }, method: "POST", payload, url });
}

/** The request identifier that a rendered form carries. */
export function requestIdOf(page: string): string | undefined {
  return /<input type="hidden" name="requestId" value="([^"]*)">/.exec(page)?.[1];
}

/** Sends bytes that an HTTP client would refuse to send, and returns the whole answer. */
export async function sendRawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const responseChunks: Buffer[] = [];
    const connection = createConnection({ host: "127.0.0.1", port });
    connection.once("error", reject);
    connection.on("data", (chunk: Buffer) => responseChunks.push(Buffer.from(chunk)));
    connection.once("connect", () => connection.end(request, "ascii"));
    connection.once("end", () => resolve(Buffer.concat(responseChunks).toString("utf8")));
  });
}

export function asRecord(value: unknown, description: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new Error(`${description} was not an object`);
  }

  return value as Record<string, unknown>;
}

/** A clock that only moves when the test says so. */
export function clock() {
  let now = 1_000;
  return {
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
    now: () => now,
  };
}

/** The text of a script's function, which ends where the next marker starts. */
export function shellFunction(script: string, name: string, nextMarker: string): string {
  const start = script.indexOf(`${name}() {`);
  const end = script.indexOf(`\n${nextMarker}`, start);
  if (start < 0 || end < 0) {
    throw new Error(`expected ${name} shell function and following ${nextMarker} marker`);
  }
  return script.slice(start, end);
}
