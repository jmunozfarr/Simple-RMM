import { z } from "zod";

import { emptyRequestSchema, type OperatorRouteScope } from "../http/operator-routes.js";
import type { DeviceHealthRepository, DeviceHealthSnapshot } from "./repository.js";

export type DeviceHealthReadRepository = Pick<DeviceHealthRepository, "findByDeviceId" | "list">;

const deviceHealthParamsSchema = z.object({ deviceId: z.string().uuid() }).strict();

function deviceHealthResponse(snapshot: DeviceHealthSnapshot) {
  return {
    assetId: snapshot.assetId,
    deviceId: snapshot.deviceId,
    organizationId: snapshot.organizationId,
    receivedAt: snapshot.receivedAt,
    service: { state: snapshot.serviceState },
    version: snapshot.schemaVersion,
  };
}

export function registerDeviceHealthReadRoutes(
  { authorize, routes }: OperatorRouteScope,
  deviceHealthRepository: DeviceHealthReadRepository,
): void {
  routes.get("/device-health", async (request, reply) => {
    const scope = await authorize(request, reply, "device-health:read");

    if (scope === undefined) {
      return;
    }

    const query = emptyRequestSchema.safeParse(request.query);

    if (!query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const snapshots = await deviceHealthRepository.list(scope);
    reply.header("Cache-Control", "no-store");
    return snapshots.map(deviceHealthResponse);
  });

  routes.get("/device-health/:deviceId", async (request, reply) => {
    const scope = await authorize(request, reply, "device-health:read");

    if (scope === undefined) {
      return;
    }

    const params = deviceHealthParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);

    if (!params.success || !query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const snapshot = await deviceHealthRepository.findByDeviceId(scope, params.data.deviceId);

    if (snapshot === undefined) {
      reply.header("Cache-Control", "no-store");
      return reply.code(404).send({ error: "not found" });
    }

    reply.header("Cache-Control", "no-store");
    return deviceHealthResponse(snapshot);
  });
}
