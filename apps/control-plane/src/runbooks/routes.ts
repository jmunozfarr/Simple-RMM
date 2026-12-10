import type { FastifyRequest } from "fastify";
import { z } from "zod";

import { renderConsoleErrorPage } from "../console/error-pages.js";
import { consoleRunbooksPath } from "../console/layout.js";
import { sendConsolePage } from "../console/reply.js";
import { emptyRequestSchema, type OperatorRouteScope } from "../http/operator-routes.js";
import { renderRunbookDashboard } from "../runbook-dashboard/render.js";
import type { RunbookCatalogReader } from "./repository.js";

const canonicalRunbookUuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\s\S])/);
const canonicalRunbookVersionSchema = z
  .string()
  .regex(/^[1-9][0-9]*(?![\s\S])/)
  .transform(Number)
  .refine((version) => Number.isSafeInteger(version) && version <= 2_147_483_647);
/** An exact runbook version, written as the catalogue writes it. */
export const runbookVersionParamsSchema = z
  .object({ runbookId: canonicalRunbookUuidSchema, version: canonicalRunbookVersionSchema })
  .strict();
const absentRequestBodySchema = z.undefined();

function runbookReadHasRequestBody(request: FastifyRequest): boolean {
  const rawHeaders = request.raw.rawHeaders;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name === undefined) {
      continue;
    }

    const normalizedName = name.toLowerCase();
    if (normalizedName === "transfer-encoding") {
      return true;
    }
    if (normalizedName === "content-length" && value !== "0") {
      return true;
    }
  }

  return false;
}

export function registerRunbookRoutes(
  { authorize, consoleViewer, routes }: OperatorRouteScope,
  runbookRepository: RunbookCatalogReader,
): void {
  // The console's catalogue (ADR-008): the platform's runbooks,
  // which any member may read, with their withdrawn versions.
  routes.get(consoleRunbooksPath, async (request, reply) => {
    const scope = await authorize(request, reply, "runbook:read");
    if (scope === undefined) {
      return;
    }

    const viewer = await consoleViewer(request);
    const query = emptyRequestSchema.safeParse(request.query);
    if (!query.success) {
      return sendConsolePage(reply, 400, renderConsoleErrorPage({ status: 400, viewer }));
    }

    const entries = await runbookRepository.listCatalogue(scope);
    return sendConsolePage(reply, 200, renderRunbookDashboard(viewer, entries));
  });

  routes.get("/runbooks", async (request, reply) => {
    const scope = await authorize(request, reply, "runbook:read");

    if (scope === undefined) {
      return;
    }

    const query = emptyRequestSchema.safeParse(request.query);
    const body = absentRequestBodySchema.safeParse(request.body);
    if (runbookReadHasRequestBody(request) || !query.success || !body.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    return runbookRepository.listActive(scope);
  });

  routes.get("/runbooks/:runbookId/versions/:version", async (request, reply) => {
    const scope = await authorize(request, reply, "runbook:read");

    if (scope === undefined) {
      return;
    }

    const params = runbookVersionParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);
    const body = absentRequestBodySchema.safeParse(request.body);
    if (runbookReadHasRequestBody(request) || !params.success || !query.success || !body.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const runbook = await runbookRepository.findExact(
      scope,
      params.data.runbookId,
      params.data.version,
    );
    if (runbook === undefined) {
      return reply.code(404).send({ error: "not found" });
    }

    return runbook;
  });
}
