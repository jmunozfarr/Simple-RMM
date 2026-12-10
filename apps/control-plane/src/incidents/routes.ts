import { randomUUID } from "node:crypto";

import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import { renderConsoleErrorPage, type RefusalLink } from "../console/error-pages.js";
import {
  consoleDevicesPath,
  consoleRecordIncidentPath,
  type ConsoleViewer,
} from "../console/layout.js";
import {
  chooseOrganization,
  narrowToOrganization,
  organizationFilterQuerySchema,
} from "../console/organization-filter.js";
import { sendConsolePage, sendConsoleRedirect } from "../console/reply.js";
import { authorizeDeviceReads } from "../device-presence/device-reads.js";
import type { DevicePresenceRepository } from "../device-presence/repository.js";
import {
  backToDevice,
  openNewForm,
  renderDeviceFormRefusal,
} from "../device-status-dashboard/device-form.js";
import {
  acceptOnlyDashboardForms,
  formIdentifierSchema,
  normalizeFormLineBreaks,
  readDashboardForm,
} from "../http/dashboard-forms.js";
import {
  emptyRequestSchema,
  operatorTextSchema,
  organizationParamsSchema,
  storableTextSchema,
  type OperatorRouteScope,
} from "../http/operator-routes.js";
import {
  renderIncidentActionRefusal,
  renderIncidentDashboard,
  renderIncidentDetailDashboard,
} from "../incident-dashboard/render.js";
import { renderRecordIncidentPage } from "../incident-dashboard/record-page.js";
import type { IncidentRepository } from "./repository.js";
import { IncidentTransitionConflictError, type IncidentService } from "./service.js";

export type IncidentReadRepository = Pick<
  IncidentRepository,
  | "findById"
  | "findWithNames"
  | "list"
  | "listUnresolved"
  | "listUnresolvedForDevice"
  | "listViewerOrganizations"
  | "listWithNames"
>;

export type IncidentLifecycleService = Pick<
  IncidentService,
  "create" | "createOnce" | "transition"
>;

/** What recording an incident from a device's page reads and calls (ADR-008). */
export interface IncidentRecordingDependencies {
  readonly devices: Pick<DevicePresenceRepository, "findWithNames">;
  readonly incidents: Pick<IncidentService, "createOnce">;
}

const incidentParamsSchema = z.object({ id: z.string().uuid() }).strict();
const incidentCreateBodySchema = z
  .object({
    assetId: z.string().uuid(),
    deviceId: z.string().uuid().optional(),
    summary: operatorTextSchema,
  })
  .strict();
const incidentTransitionBodySchema = z
  .object({
    expectedState: z.enum(["open", "acknowledged", "resolved"]),
    state: z.enum(["open", "acknowledged", "resolved"]),
  })
  .strict();

const incidentListLink = { href: "/dashboard/incidents", label: "Incidents" };
const deviceListLink = { href: consoleDevicesPath, label: "Devices" };

const recordIncidentRoute = "/dashboard/devices/:deviceId/record-incident";
const recordIncidentParamsSchema = z.object({ deviceId: z.string().uuid() }).strict();
// The summary is checked on its own, so that the form comes back with its error.
const recordIncidentFormSchema = z
  .object({
    assetId: formIdentifierSchema,
    requestId: formIdentifierSchema,
    summary: storableTextSchema,
  })
  .strict();

type SummaryReading =
  { readonly summary: string } | { readonly error: string; readonly summary: string };

/** The summary as the JSON route takes it, or why the form comes back. */
function readSummary(value: string): SummaryReading {
  const summary = normalizeFormLineBreaks(value);
  const checked = incidentCreateBodySchema.shape.summary.safeParse(summary);
  if (checked.success) {
    return { summary: checked.data };
  }
  const trimmed = summary.trim();
  return trimmed.length === 0
    ? { error: "Describe what is happening.", summary: trimmed }
    : { error: "Describe what is happening in 1,024 characters or fewer.", summary: trimmed };
}

const incidentNoStoreRouteOptions = {
  onRequest(_request: FastifyRequest, reply: FastifyReply, done: () => void): void {
    reply.header("Cache-Control", "no-store");
    done();
  },
};

function sendIncidentFormRefusal(
  reply: FastifyReply,
  viewer: ConsoleViewer,
  status: number,
  message: string,
  incidentId: string | undefined,
): FastifyReply {
  return sendConsolePage(
    reply,
    status,
    renderIncidentActionRefusal(viewer, status, message, incidentId),
  );
}

export function registerIncidentReadRoutes(
  { authorize, consoleViewer, routes }: OperatorRouteScope,
  incidentRepository: IncidentReadRepository,
): void {
  routes.get("/dashboard/incidents", async (request, reply) => {
    const scope = await authorize(request, reply, "incident:read");

    if (scope === undefined) {
      return;
    }

    const viewer = await consoleViewer(request);
    const query = organizationFilterQuerySchema.safeParse(request.query);

    if (!query.success) {
      return sendConsolePage(reply, 400, renderConsoleErrorPage({ status: 400, viewer }));
    }

    // The filter is intersected with the viewer's memberships: another
    // organization answers 404, like one that does not exist, before any
    // incident is read.
    const organizations = await incidentRepository.listViewerOrganizations(scope);
    const choice = chooseOrganization(organizations, query.data.organization);
    if (choice === undefined) {
      return sendConsolePage(
        reply,
        404,
        renderConsoleErrorPage({ next: incidentListLink, status: 404, viewer }),
      );
    }
    const filter = narrowToOrganization(
      await incidentRepository.listWithNames(scope),
      ({ incident }) => incident.organizationId,
      organizations,
      choice.selected,
    );
    return sendConsolePage(reply, 200, renderIncidentDashboard(viewer, filter));
  });

  routes.get("/dashboard/incidents/:id", async (request, reply) => {
    const scope = await authorize(request, reply, "incident:read");

    if (scope === undefined) {
      return;
    }

    const viewer = await consoleViewer(request);
    const params = incidentParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);

    if (!params.success || !query.success) {
      return sendConsolePage(reply, 400, renderConsoleErrorPage({ status: 400, viewer }));
    }

    const incident = await incidentRepository.findWithNames(scope, params.data.id);

    // Another organization's incident answers 404, like one that does not exist.
    if (incident === undefined) {
      return sendConsolePage(
        reply,
        404,
        renderConsoleErrorPage({ next: incidentListLink, status: 404, viewer }),
      );
    }

    return sendConsolePage(
      reply,
      200,
      renderIncidentDetailDashboard(viewer, scope.principalId, incident),
    );
  });

  routes.get("/incidents", incidentNoStoreRouteOptions, async (request, reply) => {
    const scope = await authorize(request, reply, "incident:read");

    if (scope === undefined) {
      return;
    }

    const query = emptyRequestSchema.safeParse(request.query);

    if (!query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const incidents = await incidentRepository.list(scope);
    reply.header("Cache-Control", "no-store");
    return incidents;
  });

  routes.get("/incidents/:id", incidentNoStoreRouteOptions, async (request, reply) => {
    const scope = await authorize(request, reply, "incident:read");

    if (scope === undefined) {
      return;
    }

    const params = incidentParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);

    if (!params.success || !query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const incident = await incidentRepository.findById(scope, params.data.id);
    reply.header("Cache-Control", "no-store");

    if (incident === undefined) {
      return reply.code(404).send({ error: "not found" });
    }

    return incident;
  });
}

export function registerIncidentLifecycleRoutes(
  { authorize, consoleViewer, routes }: OperatorRouteScope,
  incidentService: IncidentLifecycleService,
): void {
  routes.post(
    "/organizations/:organizationId/incidents",
    incidentNoStoreRouteOptions,
    async (request, reply) => {
      const scope = await authorize(request, reply, "incident:create");

      if (scope === undefined) {
        return;
      }

      reply.header("Cache-Control", "no-store");

      const params = organizationParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      const body = incidentCreateBodySchema.safeParse(request.body);

      if (!params.success || !query.success || !body.success) {
        return reply.code(400).send({ error: "invalid request" });
      }

      const incident = await incidentService.create(scope, {
        assetId: body.data.assetId,
        ...(body.data.deviceId === undefined ? {} : { deviceId: body.data.deviceId }),
        organizationId: params.data.organizationId,
        summary: body.data.summary,
      });

      if (incident === undefined) {
        return reply.code(404).send({ error: "not found" });
      }

      return reply.code(201).send(incident);
    },
  );

  routes.post("/incidents/:id/transitions", incidentNoStoreRouteOptions, async (request, reply) => {
    const scope = await authorize(request, reply, "incident:transition");

    if (scope === undefined) {
      return;
    }

    reply.header("Cache-Control", "no-store");

    const params = incidentParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);
    const body = incidentTransitionBodySchema.safeParse(request.body);

    if (!params.success || !query.success || !body.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    let incident;
    try {
      incident = await incidentService.transition(scope, {
        expectedState: body.data.expectedState,
        incidentId: params.data.id,
        state: body.data.state,
      });
    } catch (error) {
      if (error instanceof IncidentTransitionConflictError) {
        return reply.code(409).send({ error: "conflict" });
      }
      throw error;
    }

    if (incident === undefined) {
      return reply.code(404).send({ error: "not found" });
    }

    return incident;
  });

  // ADR-008: the incident page's forms post here, URL-encoded. The route uses
  // the JSON route's authorization, schema and service method, then answers 303
  // to the incident page, or a short page that says why nothing changed.
  routes.register((formRoutes, _options, done) => {
    acceptOnlyDashboardForms(formRoutes);

    formRoutes.post("/dashboard/incidents/:id/transitions", async (request, reply) => {
      const scope = await authorize(request, reply, "incident:transition");
      if (scope === undefined) {
        return;
      }

      const params = incidentParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      const fields = readDashboardForm(request.body, ["expectedState", "state"]);
      const body = incidentTransitionBodySchema.safeParse(
        fields === undefined ? null : Object.fromEntries(fields),
      );
      if (!params.success || !query.success || !body.success) {
        return sendIncidentFormRefusal(
          reply,
          await consoleViewer(request),
          400,
          "The form was not valid. Reload the incident's page and choose the transition again.",
          params.success ? params.data.id : undefined,
        );
      }

      let incident;
      try {
        incident = await incidentService.transition(scope, {
          expectedState: body.data.expectedState,
          incidentId: params.data.id,
          state: body.data.state,
        });
      } catch (error) {
        if (error instanceof IncidentTransitionConflictError) {
          return sendIncidentFormRefusal(
            reply,
            await consoleViewer(request),
            409,
            "This incident is no longer in the state that its page showed, or it cannot move to the chosen state. It may have changed since the page was loaded.",
            params.data.id,
          );
        }
        throw error;
      }

      // An incident that is not visible gets no link to its page.
      if (incident === undefined) {
        return sendIncidentFormRefusal(
          reply,
          await consoleViewer(request),
          404,
          "This incident was not found.",
          undefined,
        );
      }

      return sendConsoleRedirect(reply, `/dashboard/incidents/${params.data.id}`);
    });

    done();
  });
}

/**
 * ADR-008: a device's page leads to a form that records an incident on its
 * asset and the device. The form carries a new request identifier, which the
 * service uses as the incident's id, so posting it again records nothing and
 * answers with the incident that the first post recorded.
 */
export function registerIncidentRecordingRoutes(
  { authorize, consoleViewer, routes }: OperatorRouteScope,
  { devices, incidents }: IncidentRecordingDependencies,
): void {
  routes.get(recordIncidentRoute, async (request, reply) => {
    if ((await authorize(request, reply, "incident:create")) === undefined) {
      return;
    }
    const reads = await authorizeDeviceReads(authorize, request, reply);
    if (reads === undefined) {
      return;
    }

    const viewer = await consoleViewer(request);
    const params = recordIncidentParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);

    if (!params.success || !query.success) {
      return sendConsolePage(reply, 400, renderConsoleErrorPage({ status: 400, viewer }));
    }

    const device = await devices.findWithNames(reads.presence, reads.health, params.data.deviceId);

    // Another organization's device answers 404, like one that does not exist.
    if (device === undefined) {
      return sendConsolePage(
        reply,
        404,
        renderConsoleErrorPage({ next: deviceListLink, status: 404, viewer }),
      );
    }

    return sendConsolePage(
      reply,
      200,
      renderRecordIncidentPage(viewer, { device, requestId: randomUUID() }),
    );
  });

  routes.register((formRoutes, _options, done) => {
    acceptOnlyDashboardForms(formRoutes);

    formRoutes.post(recordIncidentRoute, async (request, reply) => {
      const scope = await authorize(request, reply, "incident:create");
      if (scope === undefined) {
        return;
      }
      const reads = await authorizeDeviceReads(authorize, request, reply);
      if (reads === undefined) {
        return;
      }

      const refuse = async (
        status: number,
        message: string,
        link: RefusalLink | undefined,
      ): Promise<FastifyReply> =>
        sendConsolePage(
          reply,
          status,
          renderDeviceFormRefusal(await consoleViewer(request), status, message, link),
        );

      const params = recordIncidentParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      const fields = readDashboardForm(request.body, ["assetId", "requestId", "summary"]);
      const form = recordIncidentFormSchema.safeParse(
        fields === undefined ? null : Object.fromEntries(fields),
      );
      if (!params.success || !query.success || !form.success) {
        return refuse(
          400,
          "The form was not valid. Open the form again from the device's page.",
          params.success ? backToDevice(params.data.deviceId, "Device") : undefined,
        );
      }

      const device = await devices.findWithNames(
        reads.presence,
        reads.health,
        params.data.deviceId,
      );

      // A device that is not visible gets no link to its page.
      if (device === undefined) {
        return refuse(404, "This device was not found.", undefined);
      }
      // As the database returns it, like the incident that a repeat compares with.
      const { deviceId } = device.presence;

      // The form names the asset that its page showed.
      const moved = device.presence.assetId !== form.data.assetId;
      const refuseMoved = () =>
        refuse(
          409,
          "This device has moved to another asset since the form was loaded, so nothing was recorded.",
          backToDevice(deviceId, device.names.asset),
        );

      const reading = readSummary(form.data.summary);
      if ("error" in reading) {
        if (moved) {
          return refuseMoved();
        }
        return sendConsolePage(
          reply,
          400,
          renderRecordIncidentPage(await consoleViewer(request), {
            device,
            error: reading.error,
            requestId: form.data.requestId,
            summary: reading.summary,
          }),
        );
      }

      const creation = await incidents.createOnce(
        scope,
        {
          assetId: form.data.assetId,
          deviceId,
          organizationId: device.presence.organizationId,
          summary: reading.summary,
        },
        form.data.requestId,
      );

      switch (creation.outcome) {
        case "created":
        case "repeated":
          return sendConsoleRedirect(reply, `/dashboard/incidents/${creation.incident.id}`);
        case "taken":
          // The page says nothing about the record that has the identifier.
          return refuse(
            409,
            "This form was already used, so nothing was recorded. To record another incident, open a new form.",
            openNewForm({ href: consoleRecordIncidentPath(deviceId), label: "Record incident" }),
          );
        case "not-found":
          return moved ? refuseMoved() : refuse(404, "This device was not found.", undefined);
      }
    });

    done();
  });
}
