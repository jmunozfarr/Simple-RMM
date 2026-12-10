import { renderConsoleErrorPage } from "../console/error-pages.js";
import { consoleHome } from "../console/layout.js";
import { sendConsolePage } from "../console/reply.js";
import type { DevicePresenceReadRepository } from "../device-presence/routes.js";
import { emptyRequestSchema, type OperatorRouteScope } from "../http/operator-routes.js";
import type { IncidentReadRepository } from "../incidents/routes.js";
import type { RemoteJobStore } from "../remote-jobs/repository.js";
import {
  OVERVIEW_INCIDENTS,
  OVERVIEW_JOBS,
  renderOverviewDashboard,
  type OverviewApprovals,
} from "./render.js";

/** The reads behind the overview (ADR-008). */
export interface OverviewReaders {
  readonly devices: Pick<DevicePresenceReadRepository, "listViewerOrganizations" | "listWithNames">;
  readonly incidents: Pick<IncidentReadRepository, "listUnresolved">;
  readonly remoteJobs: Pick<
    RemoteJobStore,
    "listAwaitingResolution" | "listAwaitingReview" | "listOwnAwaitingApproval"
  >;
}

export function registerOverviewRoute(
  { authorize, authorizeIfPermitted, consoleViewer, routes }: OperatorRouteScope,
  readers: OverviewReaders,
): void {
  // The console's home page, where sign-in lands. Each part is read under its
  // own action, with the membership predicate in its statement. The
  // approvals part lists the jobs that the viewer may review where
  // `remote-job:review` allows it, and otherwise their own requests.
  routes.get(consoleHome.href, async (request, reply) => {
    const presenceScope = await authorize(request, reply, "device-presence:read");
    if (presenceScope === undefined) {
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
    const reviewScope = await authorizeIfPermitted(request, "remote-job:review");

    const viewer = await consoleViewer(request);
    const query = emptyRequestSchema.safeParse(request.query);
    if (!query.success) {
      return sendConsolePage(reply, 400, renderConsoleErrorPage({ status: 400, viewer }));
    }

    const approvals: Promise<OverviewApprovals> =
      reviewScope === undefined
        ? readers.remoteJobs
            .listOwnAwaitingApproval(jobScope, OVERVIEW_JOBS)
            .then((slice) => ({ kind: "own", slice }))
        : readers.remoteJobs
            .listAwaitingReview(reviewScope, OVERVIEW_JOBS)
            .then((slice) => ({ kind: "review", slice }));
    const [organizations, devices, incidents, approvalSlice, resolutions] = await Promise.all([
      readers.devices.listViewerOrganizations(presenceScope),
      readers.devices.listWithNames(presenceScope, healthScope),
      readers.incidents.listUnresolved(incidentScope, OVERVIEW_INCIDENTS),
      approvals,
      readers.remoteJobs.listAwaitingResolution(jobScope, OVERVIEW_JOBS),
    ]);
    return sendConsolePage(
      reply,
      200,
      renderOverviewDashboard(viewer, {
        approvals: approvalSlice,
        devices,
        incidents,
        organizations,
        resolutions,
        viewerId: jobScope.principalId,
      }),
    );
  });
}
