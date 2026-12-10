import { randomUUID } from "node:crypto";

import type { FastifyReply } from "fastify";
import { z } from "zod";

import { renderConsoleErrorPage, type RefusalLink } from "../console/error-pages.js";
import { consoleDevicesPath, consoleRequestMaintenancePath } from "../console/layout.js";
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
  readDashboardForm,
} from "../http/dashboard-forms.js";
import { emptyRequestSchema, type OperatorRouteScope } from "../http/operator-routes.js";
import { remoteJobPath } from "../remote-job-dashboard/render.js";
import {
  DEFAULT_JOB_LIFETIME,
  jobLifetimes,
  renderRequestMaintenancePage,
  type RequestMaintenanceErrors,
} from "../remote-job-dashboard/request-page.js";
import type { RunbookCatalogEntry, RunbookCatalogReader } from "../runbooks/repository.js";
import { runbookVersionParamsSchema } from "../runbooks/routes.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";
import type { RemoteJobRepository } from "./repository.js";

// ADR-008: a device's page leads to a form that requests maintenance on it: a
// version of the runbook catalogue and an expiry. The form carries a new
// request identifier, which the repository uses as the job's id, so posting it
// again creates nothing and answers with the job that the first post created.

/** What requesting maintenance from a device's page reads and calls. */
export interface MaintenanceRequestDependencies {
  readonly devices: Pick<DevicePresenceRepository, "findWithNames">;
  readonly remoteJobs: Pick<RemoteJobRepository, "createOnce">;
  readonly runbooks: Pick<RunbookCatalogReader, "listCatalogue">;
}

const requestMaintenanceRoute = "/dashboard/devices/:deviceId/request-maintenance";
const deviceListLink = { href: consoleDevicesPath, label: "Devices" };
const requestMaintenanceParamsSchema = z.object({ deviceId: z.string().uuid() }).strict();
// The two choices are checked on their own, so that the form comes back with
// their errors. A browser leaves out a group in which nothing is chosen.
const requestMaintenanceFormSchema = z
  .object({
    assetId: formIdentifierSchema,
    expiry: z.string().optional(),
    requestId: formIdentifierSchema,
    runbook: z.string().optional(),
  })
  .strict();

/** The version that a form's `<runbookId>:<version>` names, only as its page writes it. */
function readRunbookChoice(value: string | undefined) {
  const [runbookId, version, ...rest] = (value ?? "").split(":");
  const parsed = runbookVersionParamsSchema.safeParse({ runbookId, version });
  return parsed.success && rest.length === 0 ? parsed.data : undefined;
}

export function registerMaintenanceRequestRoutes(
  { authorize, consoleViewer, routes }: OperatorRouteScope,
  { devices, remoteJobs, runbooks }: MaintenanceRequestDependencies,
): void {
  // The versions that can be requested, in the order of the catalogue's page.
  async function availableVersions(
    scope: AuthorizationScope,
  ): Promise<readonly RunbookCatalogEntry[]> {
    const entries = await runbooks.listCatalogue(scope);
    return entries.filter(({ eligibility }) => eligibility.state === "active");
  }

  routes.get(requestMaintenanceRoute, async (request, reply) => {
    if ((await authorize(request, reply, "remote-job:create")) === undefined) {
      return;
    }
    const reads = await authorizeDeviceReads(authorize, request, reply);
    if (reads === undefined) {
      return;
    }
    const runbookScope = await authorize(request, reply, "runbook:read");
    if (runbookScope === undefined) {
      return;
    }

    const viewer = await consoleViewer(request);
    const params = requestMaintenanceParamsSchema.safeParse(request.params);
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
      renderRequestMaintenancePage(viewer, {
        device,
        errors: {},
        expiry: DEFAULT_JOB_LIFETIME,
        requestId: randomUUID(),
        runbook: undefined,
        versions: await availableVersions(runbookScope),
      }),
    );
  });

  routes.register((formRoutes, _options, done) => {
    acceptOnlyDashboardForms(formRoutes);

    formRoutes.post(requestMaintenanceRoute, async (request, reply) => {
      const scope = await authorize(request, reply, "remote-job:create");
      if (scope === undefined) {
        return;
      }
      const reads = await authorizeDeviceReads(authorize, request, reply);
      if (reads === undefined) {
        return;
      }
      const runbookScope = await authorize(request, reply, "runbook:read");
      if (runbookScope === undefined) {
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

      const params = requestMaintenanceParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      const fields = readDashboardForm(request.body, ["assetId", "expiry", "requestId", "runbook"]);
      const form = requestMaintenanceFormSchema.safeParse(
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
      // As the database returns it, like the job that a repeat compares with.
      const { deviceId } = device.presence;

      // The form names the asset that its page showed.
      const moved = device.presence.assetId !== form.data.assetId;
      const refuseMoved = () =>
        refuse(
          409,
          "This device has moved to another asset since the form was loaded, so nothing was requested.",
          backToDevice(deviceId, device.names.asset),
        );
      // The form with its choices, what to correct and the current catalogue.
      const formAgain = async (status: number, errors: RequestMaintenanceErrors) =>
        sendConsolePage(
          reply,
          status,
          renderRequestMaintenancePage(await consoleViewer(request), {
            device,
            errors,
            expiry: form.data.expiry,
            requestId: form.data.requestId,
            runbook: form.data.runbook,
            versions: await availableVersions(runbookScope),
          }),
        );

      const runbook = readRunbookChoice(form.data.runbook);
      const lifetime = jobLifetimes.find(({ value }) => value === form.data.expiry);
      if (runbook === undefined || lifetime === undefined) {
        return moved
          ? refuseMoved()
          : formAgain(400, {
              ...(runbook === undefined ? { runbook: "Choose a runbook." } : {}),
              ...(lifetime === undefined ? { expiry: "Choose an expiry." } : {}),
            });
      }

      const creation = await remoteJobs.createOnce(
        scope,
        {
          assetId: form.data.assetId,
          deviceId,
          lifetimeHours: lifetime.hours,
          organizationId: device.presence.organizationId,
          runbookId: runbook.runbookId,
          runbookVersion: runbook.version,
        },
        form.data.requestId,
      );

      switch (creation.outcome) {
        case "created":
        case "repeated":
          return sendConsoleRedirect(reply, remoteJobPath(creation.job.id));
        case "taken":
          // The page says nothing about the record that has the identifier.
          return refuse(
            409,
            "This form was already used, so nothing was requested. To request maintenance again, open a new form.",
            openNewForm({
              href: consoleRequestMaintenancePath(deviceId),
              label: "Request maintenance",
            }),
          );
        case "version-unavailable":
          // Withdrawn since the page loaded.
          return formAgain(409, { runbook: "That version is no longer available." });
        case "not-found":
          return moved ? refuseMoved() : refuse(404, "This device was not found.", undefined);
      }
    });

    done();
  });
}
