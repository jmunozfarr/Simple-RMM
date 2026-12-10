import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import type { FastifyInstance } from "fastify";

// The console's one stylesheet (ADR-008). The builds copy
// console.css next to this module. It is read once and served from memory
// under a path that carries a prefix of its SHA-256 digest, so a changed
// stylesheet gets a new URL and browsers may keep each one for a year.

export interface ConsoleStylesheet {
  readonly body: Buffer;
  /** `/static/console.<16 hexadecimal digits>.css` */
  readonly path: string;
}

let loaded: ConsoleStylesheet | undefined;

export function consoleStylesheet(): ConsoleStylesheet {
  if (loaded === undefined) {
    const body = readFileSync(new URL("./console.css", import.meta.url));
    const digest = createHash("sha256").update(body).digest("hex");
    loaded = { body, path: `/static/console.${digest.slice(0, 16)}.css` };
  }
  return loaded;
}

/**
 * Serves the stylesheet at its exact path, outside the protected scope: it
 * holds no data, and the sign-in and `401` pages need it before a session
 * exists. No request value reaches the file system, and every other path
 * under `/static/` answers `404` like any unknown path.
 */
export function registerConsoleStylesheetRoute(app: FastifyInstance): void {
  const { body, path } = consoleStylesheet();
  app.get(path, (_request, reply) =>
    reply
      .header("Cache-Control", "public, max-age=31536000, immutable")
      .header("X-Content-Type-Options", "nosniff")
      .type("text/css; charset=utf-8")
      .send(body),
  );
}
