import { z } from "zod";

import { renderConsoleErrorPage } from "../console/error-pages.js";
import { consoleDevicesPath } from "../console/layout.js";
import {
  chooseOrganization,
  narrowToOrganization,
  organizationFilterQuerySchema,
} from "../console/organization-filter.js";
import { sendConsolePage } from "../console/reply.js";
import {
  DEVICE_PAGE_INCIDENTS,
  DEVICE_PAGE_JOBS,
  renderDeviceDashboard,
  renderDeviceDetailDashboard,
  type DevicePageActions,
} from "../device-status-dashboard/render.js";
import { emptyRequestSchema, type OperatorRouteScope } from "../http/operator-routes.js";
import type { IncidentRepository } from "../incidents/repository.js";
import type { RemoteJobRepository } from "../remote-jobs/repository.js";
import type { DevicePresenceRepository } from "./repository.js";

export type DevicePresenceReadRepository = Pick<
  DevicePresenceRepository,
  "findByDeviceId" | "findWithNames" | "list" | "listViewerOrganizations" | "listWithNames"
>;

/** The reads behind a device's page besides the device itself (ADR-008). */
export interface DevicePageReaders {
  readonly incidents: Pick<IncidentRepository, "listUnresolvedForDevice">;
  readonly remoteJobs: Pick<RemoteJobRepository, "listRecentForDevice">;
}

const devicePresenceParamsSchema = z.object({ deviceId: z.string().uuid() }).strict();

const deviceListLink = { href: consoleDevicesPath, label: "Devices" };

export function registerDevicePresenceRoutes(
  { authorize, consoleViewer, routes }: OperatorRouteScope,
  devicePresenceRepository: DevicePresenceReadRepository,
  pageReaders?: DevicePageReaders,
  // The forms that a device's page leads to, when their routes are registered.
  pageActions: DevicePageActions = { recordIncident: false, requestMaintenance: false },
): void {
  // The device list (ADR-008). Presence and health are separate
  // actions, each applied to its own part of the read.
  routes.get(consoleDevicesPath, async (request, reply) => {
    const scope = await authorize(request, reply, "device-presence:read");
    if (scope === undefined) {
      return;
    }
    const healthScope = await authorize(request, reply, "device-health:read");
    if (healthScope === undefined) {
      return;
    }

    const viewer = await consoleViewer(request);
    const query = organizationFilterQuerySchema.safeParse(request.query);

    if (!query.success) {
      return sendConsolePage(reply, 400, renderConsoleErrorPage({ status: 400, viewer }));
    }

    // The filter is intersected with the viewer's memberships: another
    // organization answers 404, like one that does not exist, before any
    // device is read.
    const organizations = await devicePresenceRepository.listViewerOrganizations(scope);
    const choice = chooseOrganization(organizations, query.data.organization);
    if (choice === undefined) {
      return sendConsolePage(
        reply,
        404,
        renderConsoleErrorPage({ next: deviceListLink, status: 404, viewer }),
      );
    }
    const filter = narrowToOrganization(
      await devicePresenceRepository.listWithNames(scope, healthScope),
      (device) => device.presence.organizationId,
      organizations,
      choice.selected,
    );
    return sendConsolePage(reply, 200, renderDeviceDashboard(viewer, filter));
  });

  if (pageReaders !== undefined) {
    // A device's page reads the device, its asset's unresolved incidents and
    // its recent jobs, each under its own action.
    routes.get("/dashboard/devices/:deviceId", async (request, reply) => {
      const scope = await authorize(request, reply, "device-presence:read");
      if (scope === undefined) {
        return;
      }
      const healthScope = await authorize(request, reply, "device-health:read");
      if (healthScope === undefined) {
        return;
      }
      const incidentScope = await authorize(request, reply, "incident:read");
      if (incidentScope === undefined) {
        return;
      }
      const jobScope = await authorize(request, reply, "remote-job:read");
      if (jobScope === undefined) {
        return;
      }

      const viewer = await consoleViewer(request);
      const params = devicePresenceParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);

      if (!params.success || !query.success) {
        return sendConsolePage(reply, 400, renderConsoleErrorPage({ status: 400, viewer }));
      }

      const device = await devicePresenceRepository.findWithNames(
        scope,
        healthScope,
        params.data.deviceId,
      );

      // Another organization's device answers 404, like one that does not
      // exist, and nothing else is read.
      if (device === undefined) {
        return sendConsolePage(
          reply,
          404,
          renderConsoleErrorPage({ next: deviceListLink, status: 404, viewer }),
        );
      }

      const [incidents, jobs] = await Promise.all([
        pageReaders.incidents.listUnresolvedForDevice(
          incidentScope,
          params.data.deviceId,
          DEVICE_PAGE_INCIDENTS,
        ),
        pageReaders.remoteJobs.listRecentForDevice(
          jobScope,
          params.data.deviceId,
          DEVICE_PAGE_JOBS,
        ),
      ]);
      return sendConsolePage(
        reply,
        200,
        renderDeviceDetailDashboard(viewer, { actions: pageActions, device, incidents, jobs }),
      );
    });
  }

  routes.get("/device-presences", async (request, reply) => {
    const scope = await authorize(request, reply, "device-presence:read");

    if (scope === undefined) {
      return;
    }

    const query = emptyRequestSchema.safeParse(request.query);

    if (!query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    return devicePresenceRepository.list(scope);
  });

  routes.get("/device-presences/:deviceId", async (request, reply) => {
    const scope = await authorize(request, reply, "device-presence:read");

    if (scope === undefined) {
      return;
    }

    const params = devicePresenceParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);

    if (!params.success || !query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const presence = await devicePresenceRepository.findByDeviceId(scope, params.data.deviceId);

    if (presence === undefined) {
      return reply.code(404).send({ error: "not found" });
    }

    return presence;
  });
}
