import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import { renderConsoleErrorPage } from "../console/error-pages.js";
import type { ConsoleViewer } from "../console/layout.js";
import {
  chooseOrganization,
  narrowToOrganization,
  organizationFilterQuerySchema,
} from "../console/organization-filter.js";
import { sendConsolePage, sendConsoleRedirect } from "../console/reply.js";
import {
  acceptOnlyDashboardForms,
  normalizeFormLineBreaks,
  readDashboardForm,
} from "../http/dashboard-forms.js";
import {
  emptyRequestSchema,
  operatorTextSchema,
  organizationParamsSchema,
  type OperatorRouteScope,
} from "../http/operator-routes.js";
import {
  remoteJobDashboardActions,
  renderRemoteJobActionRefusal,
  renderRemoteJobDashboard,
  renderRemoteJobDetailDashboard,
} from "../remote-job-dashboard/render.js";
import {
  remoteJobResolutions,
  type RemoteJobStore,
  type RemoteJobTransitionResult,
} from "./repository.js";

// Remote job routes (ADR-005). Jobs are never delivered to devices here.
// A job includes its structured result, and its audit timeline has its own
// read route. Administrators resolve jobs a device left started or
// ambiguous. The dashboard pages show the same reads as HTML, and
// the job page's forms post the same actions (ADR-008).

export const REMOTE_JOB_MAXIMUM_LIFETIME_MILLISECONDS = 24 * 60 * 60 * 1000;

const remoteJobParamsSchema = z.object({ id: z.string().uuid() }).strict();

const remoteJobCreateBodySchema = z
  .object({
    assetId: z.string().uuid(),
    deviceId: z.string().uuid(),
    expiresAt: z.string().datetime({ offset: true, precision: 3 }),
    runbookId: z.string().uuid(),
    runbookVersion: z.number().int().positive().max(2_147_483_647),
  })
  .strict();
const remoteJobDecisionBodySchema = z.union([
  z.undefined(),
  z.object({ reason: operatorTextSchema.optional() }).strict(),
]);
// A resolution is a declaration about the asset, so its reason is required.
const remoteJobResolutionBodySchema = z
  .object({
    reason: operatorTextSchema,
    resolution: z.enum(remoteJobResolutions),
  })
  .strict();

const remoteJobNoStoreRouteOptions = {
  onRequest(_request: FastifyRequest, reply: FastifyReply, done: () => void): void {
    reply.header("Cache-Control", "no-store");
    done();
  },
};

const remoteJobListLink = { href: "/dashboard/remote-jobs", label: "Remote jobs" };

function expiryIsWithinLifetime(expiresAt: string, now: number): boolean {
  const expiry = Date.parse(expiresAt);
  return expiry > now && expiry <= now + REMOTE_JOB_MAXIMUM_LIFETIME_MILLISECONDS;
}

type RemoteJobFormAction = "approve" | "reject" | "resolve" | "revoke";
type RemoteJobRefusalOutcome = Exclude<
  RemoteJobTransitionResult["outcome"],
  "changed" | "unchanged"
>;

// A form posts an empty field when its reason is left blank, which means no
// reason, as an absent one does in JSON. The JSON schemas then check the body;
// an unreadable form becomes null, which they refuse.
function decisionFormBody(fields: ReadonlyMap<string, string> | undefined): unknown {
  if (fields === undefined) {
    return null;
  }
  const reason = fields.get("reason");
  return reason === undefined || reason.trim() === ""
    ? {}
    : { reason: normalizeFormLineBreaks(reason) };
}

function resolutionFormBody(fields: ReadonlyMap<string, string> | undefined): unknown {
  if (fields === undefined) {
    return null;
  }
  return {
    reason: normalizeFormLineBreaks(fields.get("reason") ?? ""),
    resolution: fields.get("resolution"),
  };
}

const invalidFormMessages: Readonly<Record<RemoteJobFormAction, string>> = {
  approve: "The form was not valid: a reason holds at most 1,024 characters.",
  reject: "The form was not valid: a reason holds at most 1,024 characters.",
  resolve:
    "The form was not valid: choose a resolution and give a reason of 1 to 1,024 characters.",
  revoke: "The form was not valid: a reason holds at most 1,024 characters.",
};

// What a refused form action tells the operator. The statuses are the JSON
// routes'.
function formRefusal(
  action: RemoteJobFormAction,
  outcome: RemoteJobRefusalOutcome,
): { readonly message: string; readonly status: number } {
  switch (outcome) {
    case "not-found":
      return { message: "This remote job was not found.", status: 404 };
    case "forbidden":
      return {
        message:
          action === "revoke"
            ? "Only an administrator or the operator who created this job can revoke it."
            : "You created this job, so another administrator must review it.",
        status: 403,
      };
    case "late":
      return {
        message:
          "The job's execution has already started, so revoking it can no longer prevent anything. The request was recorded in its audit timeline.",
        status: 409,
      };
    case "not-expired":
      return {
        message: "The job's device may still report it. It can be resolved once it expires.",
        status: 409,
      };
    case "conflict":
      switch (action) {
        case "approve":
        case "reject":
          return {
            message:
              "This job is not waiting for approval, or it has expired. It may have been reviewed already.",
            status: 409,
          };
        case "revoke":
          return {
            message: "This job can no longer be revoked in its current state.",
            status: 409,
          };
        case "resolve":
          return {
            message:
              "Only an ambiguous job, or a started job past its expiry, can be resolved, and a resolved job keeps its first resolution.",
            status: 409,
          };
      }
  }
}

function sendFormRefusal(
  reply: FastifyReply,
  viewer: ConsoleViewer,
  status: number,
  message: string,
  jobId: string | undefined,
): FastifyReply {
  return sendConsolePage(
    reply,
    status,
    renderRemoteJobActionRefusal(viewer, status, message, jobId),
  );
}

async function sendFormTransition(
  reply: FastifyReply,
  viewer: () => Promise<ConsoleViewer>,
  jobId: string,
  action: RemoteJobFormAction,
  result: RemoteJobTransitionResult,
): Promise<FastifyReply> {
  if (result.outcome === "changed" || result.outcome === "unchanged") {
    return sendConsoleRedirect(reply, `/dashboard/remote-jobs/${jobId}`);
  }

  const refusal = formRefusal(action, result.outcome);
  // A job that is not visible gets no link to its page.
  const linkedJobId = result.outcome === "not-found" ? undefined : jobId;
  return sendFormRefusal(reply, await viewer(), refusal.status, refusal.message, linkedJobId);
}

function sendTransition(reply: FastifyReply, result: RemoteJobTransitionResult): FastifyReply {
  switch (result.outcome) {
    case "changed":
    case "unchanged":
      return reply.code(200).send(result.job);
    case "conflict":
      return reply.code(409).send({ error: "conflict" });
    case "forbidden":
      return reply.code(403).send({ error: "forbidden" });
    case "late":
      // Execution already started: the request is recorded, nothing is prevented.
      return reply.code(409).send({ error: "execution already started" });
    case "not-expired":
      // The device may still report a started job until it expires.
      return reply.code(409).send({ error: "job has not expired" });
    case "not-found":
      return reply.code(404).send({ error: "not found" });
  }
}

export function registerRemoteJobRoutes(
  { authorize, consoleViewer, routes }: OperatorRouteScope,
  remoteJobs: RemoteJobStore,
  now: () => number = Date.now,
): void {
  routes.get("/remote-jobs", remoteJobNoStoreRouteOptions, async (request, reply) => {
    const scope = await authorize(request, reply, "remote-job:read");
    if (scope === undefined) {
      return;
    }

    const query = emptyRequestSchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    return remoteJobs.list(scope);
  });

  routes.get("/remote-jobs/:id", remoteJobNoStoreRouteOptions, async (request, reply) => {
    const scope = await authorize(request, reply, "remote-job:read");
    if (scope === undefined) {
      return;
    }

    const params = remoteJobParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    const job = await remoteJobs.findById(scope, params.data.id);
    if (job === undefined) {
      return reply.code(404).send({ error: "not found" });
    }
    return job;
  });

  routes.get(
    "/remote-jobs/:id/audit-events",
    remoteJobNoStoreRouteOptions,
    async (request, reply) => {
      const scope = await authorize(request, reply, "remote-job:read");
      if (scope === undefined) {
        return;
      }

      const params = remoteJobParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      if (!params.success || !query.success) {
        return reply.code(400).send({ error: "invalid request" });
      }

      // Another organization's job answers 404, like a job that does not exist.
      const events = await remoteJobs.listAuditEvents(scope, params.data.id);
      if (events === undefined) {
        return reply.code(404).send({ error: "not found" });
      }
      return events;
    },
  );

  routes.get("/dashboard/remote-jobs", async (request, reply) => {
    const scope = await authorize(request, reply, "remote-job:read");
    if (scope === undefined) {
      return;
    }

    const viewer = await consoleViewer(request);
    const query = organizationFilterQuerySchema.safeParse(request.query);
    if (!query.success) {
      return sendConsolePage(reply, 400, renderConsoleErrorPage({ status: 400, viewer }));
    }

    // The filter is intersected with the viewer's memberships: another
    // organization answers 404, like one that does not exist, before any job
    // is read.
    const organizations = await remoteJobs.listViewerOrganizations(scope);
    const choice = chooseOrganization(organizations, query.data.organization);
    if (choice === undefined) {
      return sendConsolePage(
        reply,
        404,
        renderConsoleErrorPage({ next: remoteJobListLink, status: 404, viewer }),
      );
    }
    const filter = narrowToOrganization(
      await remoteJobs.listWithNames(scope),
      ({ job }) => job.organizationId,
      organizations,
      choice.selected,
    );
    return sendConsolePage(reply, 200, renderRemoteJobDashboard(viewer, filter));
  });

  routes.get("/dashboard/remote-jobs/:id", async (request, reply) => {
    const scope = await authorize(request, reply, "remote-job:read");
    if (scope === undefined) {
      return;
    }

    const viewer = await consoleViewer(request);
    const params = remoteJobParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return sendConsolePage(reply, 400, renderConsoleErrorPage({ status: 400, viewer }));
    }

    // Another organization's job answers 404, like a job that does not
    // exist. The history is read with the same membership predicate, so a
    // membership that ends between the two reads also answers 404.
    const found = await remoteJobs.findWithViewerRole(scope, params.data.id);
    const events =
      found === undefined
        ? undefined
        : await remoteJobs.listAuditEventsWithActorNames(scope, found.job.id);
    if (found === undefined || events === undefined) {
      return sendConsolePage(
        reply,
        404,
        renderConsoleErrorPage({ next: remoteJobListLink, status: 404, viewer }),
      );
    }
    const actions = remoteJobDashboardActions(found.job, found.viewerRole, scope.principalId);
    return sendConsolePage(
      reply,
      200,
      renderRemoteJobDetailDashboard(viewer, {
        actions,
        entry: found,
        events,
        viewerId: scope.principalId,
        viewerRole: found.viewerRole,
      }),
    );
  });

  // ADR-008: the job page's forms post here, URL-encoded. Each route uses its
  // JSON route's authorization, schema and repository method, then answers 303
  // to the job page, or a short page that says why nothing changed.
  routes.register((formRoutes, _options, done) => {
    acceptOnlyDashboardForms(formRoutes);

    for (const decision of ["approve", "reject"] as const) {
      formRoutes.post(`/dashboard/remote-jobs/:id/${decision}`, async (request, reply) => {
        const scope = await authorize(request, reply, "remote-job:review");
        if (scope === undefined) {
          return;
        }

        const params = remoteJobParamsSchema.safeParse(request.params);
        const query = emptyRequestSchema.safeParse(request.query);
        const body = remoteJobDecisionBodySchema.safeParse(
          decisionFormBody(readDashboardForm(request.body, ["reason"])),
        );
        if (!params.success || !query.success || !body.success) {
          const jobId = params.success ? params.data.id : undefined;
          return sendFormRefusal(
            reply,
            await consoleViewer(request),
            400,
            invalidFormMessages[decision],
            jobId,
          );
        }

        return sendFormTransition(
          reply,
          () => consoleViewer(request),
          params.data.id,
          decision,
          await remoteJobs.review(scope, params.data.id, decision, body.data?.reason),
        );
      });
    }

    formRoutes.post("/dashboard/remote-jobs/:id/revoke", async (request, reply) => {
      const scope = await authorize(request, reply, "remote-job:revoke");
      if (scope === undefined) {
        return;
      }

      const params = remoteJobParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      const body = remoteJobDecisionBodySchema.safeParse(
        decisionFormBody(readDashboardForm(request.body, ["reason"])),
      );
      if (!params.success || !query.success || !body.success) {
        const jobId = params.success ? params.data.id : undefined;
        return sendFormRefusal(
          reply,
          await consoleViewer(request),
          400,
          invalidFormMessages.revoke,
          jobId,
        );
      }

      return sendFormTransition(
        reply,
        () => consoleViewer(request),
        params.data.id,
        "revoke",
        await remoteJobs.revoke(scope, params.data.id, body.data?.reason),
      );
    });

    formRoutes.post("/dashboard/remote-jobs/:id/resolve", async (request, reply) => {
      const scope = await authorize(request, reply, "remote-job:resolve");
      if (scope === undefined) {
        return;
      }

      const params = remoteJobParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      const body = remoteJobResolutionBodySchema.safeParse(
        resolutionFormBody(readDashboardForm(request.body, ["reason", "resolution"])),
      );
      if (!params.success || !query.success || !body.success) {
        const jobId = params.success ? params.data.id : undefined;
        return sendFormRefusal(
          reply,
          await consoleViewer(request),
          400,
          invalidFormMessages.resolve,
          jobId,
        );
      }

      return sendFormTransition(
        reply,
        () => consoleViewer(request),
        params.data.id,
        "resolve",
        await remoteJobs.resolve(scope, params.data.id, body.data.resolution, body.data.reason),
      );
    });

    done();
  });

  routes.post(
    "/organizations/:organizationId/remote-jobs",
    remoteJobNoStoreRouteOptions,
    async (request, reply) => {
      const scope = await authorize(request, reply, "remote-job:create");
      if (scope === undefined) {
        return;
      }

      const params = organizationParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      const body = remoteJobCreateBodySchema.safeParse(request.body);
      if (
        !params.success ||
        !query.success ||
        !body.success ||
        !expiryIsWithinLifetime(body.data.expiresAt, now())
      ) {
        return reply.code(400).send({ error: "invalid request" });
      }

      // A cross-tenant or unbound target and an inactive runbook version all
      // answer 404, so the response reveals nothing about other organizations.
      const job = await remoteJobs.create(scope, {
        assetId: body.data.assetId,
        deviceId: body.data.deviceId,
        expiresAt: body.data.expiresAt,
        organizationId: params.data.organizationId,
        runbookId: body.data.runbookId,
        runbookVersion: body.data.runbookVersion,
      });
      if (job === undefined) {
        return reply.code(404).send({ error: "not found" });
      }
      return reply.code(201).send(job);
    },
  );

  for (const decision of ["approve", "reject"] as const) {
    routes.post(
      `/remote-jobs/:id/${decision}`,
      remoteJobNoStoreRouteOptions,
      async (request, reply) => {
        const scope = await authorize(request, reply, "remote-job:review");
        if (scope === undefined) {
          return;
        }

        const params = remoteJobParamsSchema.safeParse(request.params);
        const query = emptyRequestSchema.safeParse(request.query);
        const body = remoteJobDecisionBodySchema.safeParse(request.body);
        if (!params.success || !query.success || !body.success) {
          return reply.code(400).send({ error: "invalid request" });
        }

        return sendTransition(
          reply,
          await remoteJobs.review(scope, params.data.id, decision, body.data?.reason),
        );
      },
    );
  }

  routes.post("/remote-jobs/:id/revoke", remoteJobNoStoreRouteOptions, async (request, reply) => {
    const scope = await authorize(request, reply, "remote-job:revoke");
    if (scope === undefined) {
      return;
    }

    const params = remoteJobParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);
    const body = remoteJobDecisionBodySchema.safeParse(request.body);
    if (!params.success || !query.success || !body.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    return sendTransition(reply, await remoteJobs.revoke(scope, params.data.id, body.data?.reason));
  });

  routes.post("/remote-jobs/:id/resolve", remoteJobNoStoreRouteOptions, async (request, reply) => {
    const scope = await authorize(request, reply, "remote-job:resolve");
    if (scope === undefined) {
      return;
    }

    const params = remoteJobParamsSchema.safeParse(request.params);
    const query = emptyRequestSchema.safeParse(request.query);
    const body = remoteJobResolutionBodySchema.safeParse(request.body);
    if (!params.success || !query.success || !body.success) {
      return reply.code(400).send({ error: "invalid request" });
    }

    return sendTransition(
      reply,
      await remoteJobs.resolve(scope, params.data.id, body.data.resolution, body.data.reason),
    );
  });
}
