import { z } from "zod";

import {
  emptyRequestSchema,
  operatorTextSchema,
  organizationParamsSchema,
  type OperatorRouteScope,
} from "../http/operator-routes.js";
import type { AssetRepository } from "./asset-repository.js";
import type { SiteRepository } from "./site-repository.js";

const assetParamsSchema = z.object({ id: z.string().uuid() }).strict();
const siteParamsSchema = z.object({ id: z.string().uuid() }).strict();
const assetCreateBodySchema = z
  .object({ displayName: operatorTextSchema, siteId: z.string().uuid().nullable().default(null) })
  .strict();
const assetUpdateBodySchema = z.union([
  z.object({ displayName: operatorTextSchema }).strict(),
  z.object({ siteId: z.string().uuid().nullable() }).strict(),
]);
const siteCreateBodySchema = z.object({ displayName: operatorTextSchema }).strict();

export interface InventoryRepositories {
  readonly assetRepository: AssetRepository;
  readonly siteRepository: SiteRepository;
}

export function registerInventoryRoutes(
  { authorize, routes }: OperatorRouteScope,
  { assetRepository, siteRepository }: InventoryRepositories,
): void {
  routes.get("/assets", async (request, reply) => {
    const scope = await authorize(request, reply, "asset:read");

    if (scope === undefined) {
      return;
    }

    const query = emptyRequestSchema.safeParse(request.query);

    if (!query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    return assetRepository.list(scope);
  });

  routes.get("/assets/:id", async (request, reply) => {
    const scope = await authorize(request, reply, "asset:read");

    if (scope === undefined) {
      return;
    }

    const params = assetParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);

    if (!params.success || !query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const asset = await assetRepository.findById(scope, params.data.id);

    if (asset === undefined) {
      return reply.code(404).send({ error: "not found" });
    }

    return asset;
  });

  routes.patch("/assets/:id", async (request, reply) => {
    const scope = await authorize(request, reply, "asset:update");

    if (scope === undefined) {
      return;
    }

    const params = assetParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);
    const body = assetUpdateBodySchema.safeParse(request.body);

    if (!params.success || !query.success || !body.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const asset =
      "displayName" in body.data
        ? await assetRepository.updateDisplayName(scope, params.data.id, body.data.displayName)
        : await assetRepository.updateSiteId(scope, params.data.id, body.data.siteId);

    if (asset === undefined) {
      return reply.code(404).send({ error: "not found" });
    }

    return asset;
  });

  routes.post("/organizations/:organizationId/assets", async (request, reply) => {
    const scope = await authorize(request, reply, "asset:create");

    if (scope === undefined) {
      return;
    }

    const params = organizationParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);
    const body = assetCreateBodySchema.safeParse(request.body);

    if (!params.success || !query.success || !body.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const asset = await assetRepository.create(scope, {
      displayName: body.data.displayName,
      organizationId: params.data.organizationId,
      siteId: body.data.siteId,
    });

    if (asset === undefined) {
      return reply.code(404).send({ error: "not found" });
    }

    return reply.code(201).send(asset);
  });

  routes.get("/sites", async (request, reply) => {
    const scope = await authorize(request, reply, "site:read");

    if (scope === undefined) {
      return;
    }

    const query = emptyRequestSchema.safeParse(request.query);

    if (!query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    return siteRepository.list(scope);
  });

  routes.get("/sites/:id", async (request, reply) => {
    const scope = await authorize(request, reply, "site:read");

    if (scope === undefined) {
      return;
    }

    const params = siteParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);

    if (!params.success || !query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const site = await siteRepository.findById(scope, params.data.id);

    if (site === undefined) {
      return reply.code(404).send({ error: "not found" });
    }

    return site;
  });

  routes.patch("/sites/:id", async (request, reply) => {
    const scope = await authorize(request, reply, "site:update");

    if (scope === undefined) {
      return;
    }

    const params = siteParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);
    const body = siteCreateBodySchema.safeParse(request.body);

    if (!params.success || !query.success || !body.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const site = await siteRepository.updateDisplayName(
      scope,
      params.data.id,
      body.data.displayName,
    );

    if (site === undefined) {
      return reply.code(404).send({ error: "not found" });
    }

    return site;
  });

  routes.post("/organizations/:organizationId/sites", async (request, reply) => {
    const scope = await authorize(request, reply, "site:create");

    if (scope === undefined) {
      return;
    }

    const params = organizationParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);
    const body = siteCreateBodySchema.safeParse(request.body);

    if (!params.success || !query.success || !body.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const site = await siteRepository.create(scope, {
      displayName: body.data.displayName,
      organizationId: params.data.organizationId,
    });

    if (site === undefined) {
      return reply.code(404).send({ error: "not found" });
    }

    return reply.code(201).send(site);
  });
}
