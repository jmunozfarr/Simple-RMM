import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { type ConsoleViewer, createConsoleViewer } from "../../src/console/layout.js";
import { defaultConsolePreferences } from "../../src/console/preferences.js";
import { CONSOLE_CONTENT_SECURITY_POLICY } from "../../src/console/reply.js";
import {
  remoteJobDashboardActions,
  remoteJobSteps,
  renderRemoteJobActionRefusal as renderRefusalPage,
  renderRemoteJobDashboard as renderCollectionPage,
  renderRemoteJobDetailDashboard as renderDetailPage,
  type RemoteJobDashboardActions,
} from "../../src/remote-job-dashboard/render.js";
import type {
  NamedRemoteJob,
  NamedRemoteJobAuditEvent,
  RemoteJob,
  RemoteJobAuditEvent,
  RemoteJobNames,
  RemoteJobStore,
  RemoteJobTransitionResult,
} from "../../src/remote-jobs/repository.js";
import type { ReadableOrganization } from "../../src/organization-membership/readable-organizations.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
  type MembershipRole,
} from "../../src/tenant-authorization/policy.js";

import { MembershipDatabase, postForm } from "./support.js";

const userId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const jobId = "33333333-3333-4333-8333-333333333333";
const hiddenJobId = "44444444-4444-4444-8444-444444444444";
const deviceId = "77777777-7777-4777-8777-777777777777";
const otherUserId = "12121212-1212-4212-8212-121212121212";
const now = Date.parse("2026-12-04T12:00:00.000Z");
const noActions: RemoteJobDashboardActions = { resolve: false, review: false, revoke: false };
const viewer: ConsoleViewer = createConsoleViewer(
  "Ana Admin",
  defaultConsolePreferences,
  new Date("2026-08-05T12:00:00.000Z"),
);
const acme: ReadableOrganization = { id: organizationId, name: "Acme Field Services" };
const borealis: ReadableOrganization = {
  id: "23232323-2323-4323-8323-232323232323",
  name: "Borealis Maintenance",
};

// Every name holds markup, so each test also shows that names are escaped.
const names: RemoteJobNames = {
  asset: "Boiler <room> PC",
  createdBy: "Oscar <Operator>",
  devicePage: true,
  organization: "Acme & <Co>",
  resolvedBy: "Ana <Admin>",
  reviewedBy: "Morgan <Mixed>",
  revokedBy: null,
  runbookTitle: "Restart <service>",
  site: "Barcelona <depot>",
};

function named(shownJob: RemoteJob): NamedRemoteJob {
  return { job: shownJob, names };
}

function namedEvents(timeline: readonly RemoteJobAuditEvent[]): NamedRemoteJobAuditEvent[] {
  return timeline.map((event) => ({
    actorName: event.actor.type === "user" ? "Oscar <Operator>" : null,
    event,
  }));
}

function renderRemoteJobDashboard(
  jobs: readonly RemoteJob[],
  options: {
    organizations?: readonly ReadableOrganization[];
    selected?: ReadableOrganization;
  } = {},
): string {
  return renderCollectionPage(viewer, {
    counts: new Map([[organizationId, jobs.length]]),
    items: jobs.map(named),
    organizations: options.organizations ?? [acme],
    selected: options.selected,
    total: jobs.length,
  }).toString();
}

function renderRemoteJobDetailDashboard(
  shownJob: RemoteJob,
  timeline: readonly RemoteJobAuditEvent[],
  actions: RemoteJobDashboardActions,
  options: { viewer?: ConsoleViewer; viewerId?: string } = {},
): string {
  return renderDetailPage(options.viewer ?? viewer, {
    actions,
    entry: named(shownJob),
    events: namedEvents(timeline),
    viewerId: options.viewerId ?? otherUserId,
    viewerRole: "administrator",
  }).toString();
}

function renderRemoteJobActionRefusal(message: string, refusedJobId: string | undefined): string {
  return renderRefusalPage(viewer, 409, message, refusedJobId).toString();
}

// A resolved job with every free-text field set to markup.
const job: RemoteJob = {
  approvalRequired: true,
  assetId: "55555555-5555-4555-8555-555555555555",
  claimedAt: new Date(now + 60_000),
  completedAt: new Date(now + 180_000),
  correlationId: "66666666-6666-4666-8666-666666666666",
  createdAt: new Date(now),
  createdByUserId: userId,
  createdWithRole: "operator",
  deviceAssetBindingId: "88888888-8888-4888-8888-888888888888",
  deviceId,
  executionStartedAt: new Date(now + 120_000),
  expired: true,
  expiresAt: new Date(now + 3_600_000),
  id: jobId,
  organizationId,
  resolution: "effect-not-applied",
  resolutionReason: 'Checked <b>on site</b> & "verified"',
  resolvedAt: new Date(now + 7_200_000),
  resolvedByUserId: "99999999-9999-4999-8999-999999999999",
  result: null,
  reviewReason: "<script>alert(1)</script>",
  reviewedAt: new Date(now + 30_000),
  reviewedByUserId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  revocationReason: null,
  revokedAt: null,
  revokedByUserId: null,
  runbookId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  runbookVersion: 3,
  state: "resolved",
  updatedAt: new Date(now + 7_200_000),
};

// A job another user created, waiting for approval.
const pendingJob: RemoteJob = {
  ...job,
  claimedAt: null,
  completedAt: null,
  createdByUserId: otherUserId,
  executionStartedAt: null,
  expired: false,
  resolution: null,
  resolutionReason: null,
  resolvedAt: null,
  resolvedByUserId: null,
  reviewReason: null,
  reviewedAt: null,
  reviewedByUserId: null,
  state: "pending_approval",
};

// A job that succeeded, with a result whose data holds markup.
const succeededJob: RemoteJob = {
  ...job,
  expired: false,
  id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  resolution: null,
  resolutionReason: null,
  resolvedAt: null,
  resolvedByUserId: null,
  result: {
    contract: { key: "development-simulated-result", revision: 1 },
    data: { note: "<img src=x onerror=alert(1)>", simulatedEffect: "recorded" },
    outcome: "succeeded",
    recordedAt: new Date(now + 180_000),
  },
  reviewReason: null,
  state: "succeeded",
};

const events: readonly RemoteJobAuditEvent[] = [
  {
    actor: { role: "operator", type: "user", userId },
    authorizationContext: "current-organization-membership",
    correlationId: job.correlationId,
    eventType: "created",
    fromState: null,
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    occurredAt: new Date(now),
    outcome: "succeeded",
    reason: null,
    toState: "pending_approval",
  },
  {
    actor: { deviceId, type: "device" },
    authorizationContext: "device-credential",
    correlationId: job.correlationId,
    eventType: "ambiguous",
    fromState: "execution_started",
    id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    occurredAt: new Date(now + 180_000),
    outcome: "succeeded",
    reason: "Interrupted <after> start",
    toState: "ambiguous",
  },
];

interface RecordedCall {
  readonly arguments_?: readonly unknown[];
  readonly id?: string;
  readonly method: string;
  readonly roles: readonly string[];
}

function createStore(
  options: {
    job?: RemoteJob;
    timeline?: "present" | "absent";
    transition?: RemoteJobTransitionResult;
    viewerRole?: MembershipRole;
  } = {},
) {
  const calls: RecordedCall[] = [];
  const record = (
    method: string,
    scope: AuthorizationScope,
    id?: string,
    ...arguments_: unknown[]
  ): void => {
    calls.push({
      method,
      roles: [...scope.allowedRoles],
      ...(id === undefined ? {} : { id }),
      ...(arguments_.length === 0 ? {} : { arguments_ }),
    });
  };
  const shownJob = options.job ?? job;
  const transition = options.transition ?? { job: shownJob, outcome: "changed" };
  const store: RemoteJobStore = {
    create: () => Promise.reject(new Error("the dashboard must not create jobs")),
    createOnce: () => Promise.reject(new Error("the job pages do not request jobs")),
    listRecentForDevice: () =>
      Promise.reject(new Error("the job pages do not read a device's jobs")),
    listAwaitingResolution: () => Promise.reject(new Error("the job pages read the overview")),
    listAwaitingReview: () => Promise.reject(new Error("the job pages read the overview")),
    listOwnAwaitingApproval: () => Promise.reject(new Error("the job pages read the overview")),
    findById: () => Promise.reject(new Error("the dashboard reads the viewer's role")),
    findWithViewerRole: (scope, id) => {
      record("findWithViewerRole", scope, id);
      return Promise.resolve(
        id === jobId
          ? { job: shownJob, names, viewerRole: options.viewerRole ?? "operator" }
          : undefined,
      );
    },
    list: () => Promise.reject(new Error("the dashboard reads the jobs with their names")),
    listAuditEvents: () =>
      Promise.reject(new Error("the dashboard reads the history with the actors' names")),
    listAuditEventsWithActorNames: (scope, id) => {
      record("listAuditEventsWithActorNames", scope, id);
      return Promise.resolve(
        id === jobId && options.timeline !== "absent" ? namedEvents(events) : undefined,
      );
    },
    listViewerOrganizations: (scope) => {
      record("listViewerOrganizations", scope);
      return Promise.resolve([acme, borealis]);
    },
    listWithNames: (scope) => {
      record("listWithNames", scope);
      return Promise.resolve([
        named(shownJob),
        named({ ...shownJob, id: hiddenJobId, organizationId: borealis.id }),
      ]);
    },
    resolve: (scope, id, resolution, reason) => {
      record("resolve", scope, id, resolution, reason);
      return Promise.resolve(transition);
    },
    review: (scope, id, decision, reason) => {
      record("review", scope, id, decision, reason);
      return Promise.resolve(transition);
    },
    revoke: (scope, id, reason) => {
      record("revoke", scope, id, reason);
      return Promise.resolve(transition);
    },
  };
  return { calls, store };
}

function createTestApp(
  store: RemoteJobStore,
  options: { hasMembership?: boolean; resolver?: () => string | undefined } = {},
) {
  return createApp({
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: createMembershipAuthorizationPolicy(
      new MembershipDatabase(options.hasMembership ?? true),
    ),
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    remoteJobRepository: store,
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: options.resolver ?? (() => userId),
  });
}

describe("remote job dashboard", () => {
  it("renders the list with names, state labels and escaped values", () => {
    const page = renderRemoteJobDashboard([job, pendingJob]);

    expect(page).toContain(
      `<a href="/dashboard/remote-jobs/${jobId}">Restart &lt;service&gt; on Boiler &lt;room&gt; PC</a><span class="sub">Barcelona &lt;depot&gt;</span>`,
    );
    expect(page).toContain('<span class="badge tone-neutral">Resolved</span>');
    expect(page).toContain(
      '<span class="badge tone-warn">Waiting for approval</span><span class="sub">Expires',
    );
    expect(page).toContain('Oscar &lt;Operator&gt;<span class="sub">operator</span>');
    expect(page).toContain('<th scope="row" data-l="Job">');
    // One organization: no filter and no organization column.
    expect(page).not.toContain('aria-label="Organization"');
    expect(page).not.toContain('<th scope="col">Organization</th>');
    expect(page).not.toContain("<script");
    expect(page).not.toContain("<room>");
    expect(renderRemoteJobDashboard([])).toContain("No remote jobs yet.");
  });

  it("offers the organization filter to members of several organizations", () => {
    const all = renderRemoteJobDashboard([job], { organizations: [acme, borealis] });
    expect(all).toContain('<nav class="filter" aria-label="Organization">');
    expect(all).toContain(
      '<a href="/dashboard/remote-jobs" aria-current="page">All organizations <span class="n">1</span></a>',
    );
    expect(all).toContain(
      `<a href="/dashboard/remote-jobs?organization=${organizationId}">Acme Field Services <span class="n">1</span></a>`,
    );
    expect(all).toContain(
      `<a href="/dashboard/remote-jobs?organization=${borealis.id}">Borealis Maintenance <span class="n">0</span></a>`,
    );
    expect(all).toContain('<th scope="col">Organization</th>');
    expect(all).toContain('<td data-l="Organization">Acme &amp; &lt;Co&gt;</td>');

    // Narrowed to one organization, the column goes and the link is current.
    const narrowed = renderRemoteJobDashboard([], {
      organizations: [acme, borealis],
      selected: borealis,
    });
    expect(narrowed).toContain(
      `<a href="/dashboard/remote-jobs?organization=${borealis.id}" aria-current="page">`,
    );
    expect(narrowed).toContain("No remote jobs in Borealis Maintenance.");
    expect(narrowed).toContain("<title>Remote jobs in Borealis Maintenance · RemoteOps</title>");
  });

  it("renders a job's page with names, progress, resolution and history escaped", () => {
    const page = renderRemoteJobDetailDashboard(job, events, noActions);

    expect(page).toContain("<h1>Restart &lt;service&gt; on Boiler &lt;room&gt; PC</h1>");
    expect(page).toContain(
      '<p class="meta"><span>Acme &amp; &lt;Co&gt;</span><span>Barcelona &lt;depot&gt;</span></p>',
    );
    expect(page).toContain(
      '<span class="badge tone-neutral">Resolved</span><span class="meaning">An administrator recorded what was found on the asset.</span>',
    );
    expect(page).toContain('<ol class="track" aria-label="Progress of this job">');
    expect(page).toContain(
      '<span class="step-label"><span class="sr-only">Done: </span>Resolved</span>',
    );
    // The version that the job keeps, linked to its row in the catalogue.
    expect(page).toContain(
      '<dt>Runbook</dt><dd><a href="/dashboard/runbooks#runbook-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb-v3">Restart &lt;service&gt;, version 3</a></dd>',
    );
    // The device, by its asset's name, links to its page.
    expect(page).toContain(
      `<dt>Device</dt><dd><a href="/dashboard/devices/${deviceId}">Boiler &lt;room&gt; PC</a></dd>`,
    );
    expect(page).toContain("<dt>Approved by</dt><dd>Morgan &lt;Mixed&gt;");
    expect(page).toContain(
      "<strong>Not applied</strong>. The runbook&#39;s effect was not applied.",
    );
    expect(page).toContain("Checked &lt;b&gt;on site&lt;/b&gt; &amp; &quot;verified&quot;");
    expect(page).toContain('<dd>Ana &lt;Admin&gt;<span class="sub">administrator</span></dd>');
    // History: who, in words, and the reason quoted.
    expect(page).toContain(
      '<p><strong>Requested</strong> by Oscar &lt;Operator&gt; <span class="role">operator</span></p>',
    );
    expect(page).toContain("Created as Waiting for approval.");
    expect(page).toContain(
      '<p><strong>Reported an unknown outcome</strong> <span class="role">by the device</span></p>',
    );
    expect(page).toContain("Moved to Outcome unknown from Running.");
    expect(page).toContain(
      '<blockquote class="log-reason"><p>Interrupted &lt;after&gt; start</p></blockquote>',
    );
    // Identifiers stay, collapsed at the end.
    expect(page).toContain('<details class="ids"><summary>Identifiers</summary>');
    expect(page).toContain(`<dt>Device</dt><dd>${deviceId}</dd>`);
    expect(page).not.toContain("<script");
    expect(page).not.toContain("<b>");
    expect(page).not.toContain('<span class="meaning">An administrator recorded</span><form');
    expect(renderRemoteJobDetailDashboard(job, [], noActions)).toContain(
      "No history has been recorded.",
    );
  });

  it("names the device without a link when it has no page", () => {
    const page = renderDetailPage(viewer, {
      actions: noActions,
      entry: { job, names: { ...names, devicePage: false } },
      events: [],
      viewerId: otherUserId,
      viewerRole: "administrator",
    }).toString();

    expect(page).toContain("<dt>Device</dt><dd>Boiler &lt;room&gt; PC</dd>");
    expect(page).not.toContain("/dashboard/devices/");
  });

  it("renders a structured result as labelled, escaped fields", () => {
    const page = renderRemoteJobDetailDashboard(succeededJob, [], noActions);

    expect(page).toContain(
      '<div class="panel result"><p class="status-line"><span class="badge tone-ok">Succeeded</span>',
    );
    expect(page).toContain("<dt>Note</dt><dd>&lt;img src=x onerror=alert(1)&gt;</dd>");
    expect(page).toContain("<dt>Simulated effect</dt><dd>recorded</dd>");
    expect(page).toContain(
      "<dt>Result contract</dt><dd>development-simulated-result, revision 1</dd>",
    );
    expect(page).not.toContain("<img");
    expect(page).not.toContain('id="h-resolution"');
  });

  it("shows each state's label and progress", () => {
    const labels = (changes: Partial<RemoteJob>) =>
      remoteJobSteps({ ...pendingJob, ...changes }).map((step) =>
        step.kind === "current" ? `[${step.label}: ${step.note}]` : `${step.kind}:${step.label}`,
      );
    expect(labels({})).toEqual([
      "done:Requested",
      "[Approval: Waiting for approval]",
      "todo:Picked up",
      "todo:Started",
      "todo:Finished",
    ]);
    expect(labels({ reviewedAt: new Date(now), state: "rejected" })).toEqual([
      "done:Requested",
      "end:Rejected",
    ]);
    expect(labels({ approvalRequired: false, state: "eligible" })).toEqual([
      "done:Requested",
      "[Picked up: Waiting for the device]",
      "todo:Started",
      "todo:Finished",
    ]);
    expect(labels({ approvalRequired: false, revokedAt: new Date(now), state: "revoked" })).toEqual(
      ["done:Requested", "end:Revoked"],
    );
    expect(
      labels({
        claimedAt: new Date(now),
        executionStartedAt: new Date(now),
        expired: true,
        reviewedAt: new Date(now),
        state: "execution_started",
      }),
    ).toEqual([
      "done:Requested",
      "done:Approved",
      "done:Picked up",
      "done:Started",
      "[Resolution: Needs an administrator]",
    ]);
    expect(labels({ ...job })).toEqual([
      "done:Requested",
      "done:Approved",
      "done:Picked up",
      "done:Started",
      "end:Outcome unknown",
      "end:Resolved",
    ]);
  });

  it("confirms the viewer's own action of the last two minutes, from the history", () => {
    const approved: RemoteJobAuditEvent = {
      ...events[0]!,
      actor: { role: "administrator", type: "user", userId: otherUserId },
      eventType: "approved",
      fromState: "pending_approval",
      id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      occurredAt: new Date(now + 60_000),
      toState: "eligible",
    };
    const at = (milliseconds: number) =>
      createConsoleViewer("Morgan Mixed", defaultConsolePreferences, new Date(now + milliseconds));
    const notice = '<div class="notice tone-ok"><p class="notice-title">You approved this job.</p>';

    const recent = renderRemoteJobDetailDashboard(pendingJob, [...events, approved], noActions, {
      viewer: at(90_000),
    });
    expect(recent).toContain(notice);
    // Too old, or another user's action: no notice.
    expect(
      renderRemoteJobDetailDashboard(pendingJob, [...events, approved], noActions, {
        viewer: at(60_000 + 120_000),
      }),
    ).not.toContain("notice-title");
    expect(
      renderRemoteJobDetailDashboard(pendingJob, [...events, approved], noActions, {
        viewer: at(90_000),
        viewerId: userId,
      }),
    ).not.toContain("You approved");
  });

  it("serves the pages with read scope and default-deny, non-cacheable browser controls", async () => {
    const { calls, store } = createStore();
    const app = createTestApp(store);
    try {
      const collection = await app.inject({ method: "GET", url: "/dashboard/remote-jobs" });
      const detail = await app.inject({ method: "GET", url: `/dashboard/remote-jobs/${jobId}` });

      for (const response of [collection, detail]) {
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
        expect(response.headers["x-content-type-options"]).toBe("nosniff");
        expect(response.headers["x-frame-options"]).toBe("DENY");
        expect(response.headers["referrer-policy"]).toBe("same-origin");
      }
      expect(collection.body).toContain(jobId);
      expect(collection.body).toContain(hiddenJobId);
      expect(detail.body).toContain("Interrupted &lt;after&gt; start");
      expect(calls).toEqual([
        { method: "listViewerOrganizations", roles: ["administrator", "operator"] },
        { method: "listWithNames", roles: ["administrator", "operator"] },
        { id: jobId, method: "findWithViewerRole", roles: ["administrator", "operator"] },
        {
          id: jobId,
          method: "listAuditEventsWithActorNames",
          roles: ["administrator", "operator"],
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it("narrows the list to one of the viewer's organizations, and answers 404 for another", async () => {
    const { calls, store } = createStore();
    const app = createTestApp(store);
    try {
      const narrowed = await app.inject({
        method: "GET",
        url: `/dashboard/remote-jobs?organization=${borealis.id}`,
      });
      expect(narrowed.statusCode).toBe(200);
      expect(narrowed.body).toContain(hiddenJobId);
      expect(narrowed.body).not.toContain(`/dashboard/remote-jobs/${jobId}"`);
      expect(narrowed.body).toContain('All organizations <span class="n">2</span>');

      // An organization outside the viewer's memberships reads nothing more.
      calls.length = 0;
      const other = await app.inject({
        method: "GET",
        url: `/dashboard/remote-jobs?organization=${otherUserId}`,
      });
      expect(other.statusCode).toBe(404);
      expect(other.body).toContain("<h1>Page not found</h1>");
      expect(calls).toEqual([
        { method: "listViewerOrganizations", roles: ["administrator", "operator"] },
      ]);
    } finally {
      await app.close();
    }
  });

  it("hides jobs it cannot see and rejects malformed requests before reading", async () => {
    const { calls, store } = createStore();
    const app = createTestApp(store);
    const endedMembership = createStore({ timeline: "absent" });
    const endedApp = createTestApp(endedMembership.store);
    try {
      const hidden = await app.inject({
        method: "GET",
        url: `/dashboard/remote-jobs/${hiddenJobId}`,
      });
      expect(hidden.statusCode).toBe(404);
      expect(hidden.body).not.toContain(hiddenJobId);
      expect(calls).toEqual([
        { id: hiddenJobId, method: "findWithViewerRole", roles: ["administrator", "operator"] },
      ]);

      // The membership ends between the job read and the timeline read.
      const ended = await endedApp.inject({
        method: "GET",
        url: `/dashboard/remote-jobs/${jobId}`,
      });
      expect(ended.statusCode).toBe(404);
      expect(ended.body).not.toContain(job.correlationId);

      calls.length = 0;
      for (const url of [
        "/dashboard/remote-jobs/not-a-uuid",
        `/dashboard/remote-jobs?organizationId=${organizationId}`,
        "/dashboard/remote-jobs?organization=acme",
        `/dashboard/remote-jobs?organization=${organizationId}&organization=${borealis.id}`,
        `/dashboard/remote-jobs?organization=${organizationId}&state=succeeded`,
        `/dashboard/remote-jobs/${jobId}?state=succeeded`,
      ]) {
        expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(400);
      }
      expect(calls).toHaveLength(0);
    } finally {
      await Promise.all([app.close(), endedApp.close()]);
    }
  });

  it("denies unauthenticated and non-member requests before reading", async () => {
    const { calls, store } = createStore();
    const anonymous = createTestApp(store, { resolver: () => undefined });
    const nonMember = createTestApp(store, { hasMembership: false });
    try {
      for (const url of ["/dashboard/remote-jobs", `/dashboard/remote-jobs/${jobId}`]) {
        expect((await anonymous.inject({ method: "GET", url })).statusCode, url).toBe(401);
        expect((await nonMember.inject({ method: "GET", url })).statusCode, url).toBe(403);
      }
      expect(calls).toHaveLength(0);
    } finally {
      await Promise.all([anonymous.close(), nonMember.close()]);
    }
  });
});

describe("remote job dashboard actions (ADR-008)", () => {
  it("offers only the forms that the job's state and the viewer's role allow", () => {
    const cases: readonly [
      Partial<RemoteJob>,
      MembershipRole,
      string,
      RemoteJobDashboardActions,
    ][] = [
      [{}, "administrator", userId, { resolve: false, review: true, revoke: true }],
      [{ createdByUserId: userId }, "administrator", userId, { ...noActions, revoke: true }],
      [{ expired: true }, "administrator", userId, { ...noActions, revoke: true }],
      [{ createdByUserId: userId }, "operator", userId, { ...noActions, revoke: true }],
      [{}, "operator", userId, noActions],
      [{ state: "eligible" }, "administrator", userId, { ...noActions, revoke: true }],
      [{ state: "claimed" }, "administrator", userId, { ...noActions, revoke: true }],
      [{ state: "ambiguous" }, "administrator", userId, { ...noActions, resolve: true }],
      [{ state: "ambiguous" }, "operator", userId, noActions],
      [{ state: "execution_started" }, "administrator", userId, noActions],
      [
        { expired: true, state: "execution_started" },
        "administrator",
        userId,
        { ...noActions, resolve: true },
      ],
      [{ state: "succeeded" }, "administrator", userId, noActions],
      [{ state: "rejected" }, "administrator", userId, noActions],
      [{ state: "resolved" }, "administrator", userId, noActions],
    ];

    for (const [changes, role, viewerId, expected] of cases) {
      expect(
        remoteJobDashboardActions({ ...pendingJob, ...changes }, role, viewerId),
        JSON.stringify({ changes, role }),
      ).toEqual(expected);
    }
  });

  it("renders the allowed forms with the job's action paths", () => {
    const page = renderRemoteJobDetailDashboard(pendingJob, events, {
      resolve: true,
      review: true,
      revoke: true,
    });
    const path = `/dashboard/remote-jobs/${jobId}`;

    // ADR-008: one review form; Reject posts to its own route.
    expect(page).toContain(`<form method="post" action="${path}/approve">`);
    expect(page).toContain(
      `<button class="btn btn-primary" type="submit">Approve</button><button class="btn btn-secondary" type="submit" formaction="${path}/reject">Reject</button>`,
    );
    expect(page).toContain(`<form method="post" action="${path}/revoke">`);
    expect(page).toContain(`<form method="post" action="${path}/resolve">`);
    // Each reason has a labelled field with its hint; only the resolution's is required.
    for (const id of ["review-reason", "revoke-reason"]) {
      expect(page).toContain(
        `<label class="label" for="${id}">Reason <span class="req">(optional)</span></label>`,
      );
      expect(page).toContain(
        `<textarea id="${id}" name="reason" rows="3" maxlength="1024" aria-describedby="${id}-hint"></textarea>`,
      );
    }
    expect(page).toContain(
      '<textarea id="resolve-reason" name="reason" rows="3" maxlength="1024" aria-describedby="resolve-reason-hint" required></textarea>',
    );
    for (const resolution of ["effect-applied", "effect-not-applied", "unverified"]) {
      expect(page).toContain(
        `<input type="radio" name="resolution" value="${resolution}" required>`,
      );
    }
    // Consequences before buttons.
    expect(page).toContain("<strong>Reject:</strong> the job closes and never runs.");
    expect(page).toContain(
      "You are an administrator of Acme &amp; &lt;Co&gt; and did not request this job",
    );
    expect(page).not.toContain("<script");

    const reviewOnly = renderRemoteJobDetailDashboard(pendingJob, events, {
      ...noActions,
      review: true,
    });
    expect(reviewOnly).toContain(`${path}/approve`);
    expect(reviewOnly).not.toContain(`${path}/revoke`);
    expect(reviewOnly).not.toContain(`${path}/resolve`);
    expect(renderRemoteJobDetailDashboard(pendingJob, events, noActions)).not.toContain(
      '<form method="post" action="/dashboard/remote-jobs/',
    );
  });

  it("renders a refused action escaped, linking only to a visible job", () => {
    const refusal = renderRemoteJobActionRefusal("Refused <b>now</b>", jobId);
    expect(refusal).toContain("Refused &lt;b&gt;now&lt;/b&gt;");
    expect(refusal).toContain(
      `<a class="btn btn-primary" href="/dashboard/remote-jobs/${jobId}">Back to the remote job</a>`,
    );

    const hidden = renderRemoteJobActionRefusal("This remote job was not found.", undefined);
    expect(hidden).toContain(
      '<a class="btn btn-primary" href="/dashboard/remote-jobs">Back to remote jobs</a>',
    );
    expect(hidden).not.toContain(jobId);
  });

  it("shows the forms that the viewer's role allows on the job page", async () => {
    const administrator = createStore({ job: pendingJob, viewerRole: "administrator" });
    const operator = createStore({ job: pendingJob, viewerRole: "operator" });
    const administratorApp = createTestApp(administrator.store);
    const operatorApp = createTestApp(operator.store);
    try {
      const url = `/dashboard/remote-jobs/${jobId}`;
      const reviewable = await administratorApp.inject({ method: "GET", url });
      expect(reviewable.statusCode).toBe(200);
      expect(reviewable.body).toContain(`action="${url}/approve"`);
      expect(reviewable.body).toContain(`action="${url}/reject"`);
      expect(reviewable.body).toContain(`action="${url}/revoke"`);

      // An operator who did not create the job can neither review nor revoke it.
      const readOnly = await operatorApp.inject({ method: "GET", url });
      expect(readOnly.statusCode).toBe(200);
      expect(readOnly.body).not.toContain('action="/dashboard/remote-jobs/');
      expect(readOnly.body).not.toContain('formaction="/dashboard/remote-jobs/');
    } finally {
      await Promise.all([administratorApp.close(), operatorApp.close()]);
    }
  });

  it("posts each form through its JSON route's method and redirects to the job page", async () => {
    const { calls, store } = createStore();
    const app = createTestApp(store);
    try {
      const forms = [
        ["approve", "reason=Checked+on+site"],
        ["reject", "reason=+++"],
        ["revoke", "reason=%20Line+one%0D%0ALine+two%20"],
        ["resolve", "resolution=effect-not-applied&reason=Checked+%3Cb%3Eon+site%3C%2Fb%3E"],
      ] as const;
      for (const [action, payload] of forms) {
        const response = await postForm(app, `/dashboard/remote-jobs/${jobId}/${action}`, payload);
        expect(response.statusCode, action).toBe(303);
        expect(response.headers.location, action).toBe(`/dashboard/remote-jobs/${jobId}`);
        expect(response.headers["referrer-policy"], action).toBe("same-origin");
      }

      expect(calls).toEqual([
        {
          arguments_: ["approve", "Checked on site"],
          id: jobId,
          method: "review",
          roles: ["administrator"],
        },
        // A blank reason is no reason.
        {
          arguments_: ["reject", undefined],
          id: jobId,
          method: "review",
          roles: ["administrator"],
        },
        // CRLF from the browser becomes LF, and the reason is trimmed like JSON.
        {
          arguments_: ["Line one\nLine two"],
          id: jobId,
          method: "revoke",
          roles: ["administrator", "operator"],
        },
        {
          arguments_: ["effect-not-applied", "Checked <b>on site</b>"],
          id: jobId,
          method: "resolve",
          roles: ["administrator"],
        },
      ]);

      // Repeating an action that changes nothing redirects as well.
      const unchanged = createStore({ transition: { job, outcome: "unchanged" } });
      const unchangedApp = createTestApp(unchanged.store);
      try {
        const repeated = await postForm(
          unchangedApp,
          `/dashboard/remote-jobs/${jobId}/revoke`,
          "reason=",
        );
        expect(repeated.statusCode).toBe(303);
      } finally {
        await unchangedApp.close();
      }
    } finally {
      await app.close();
    }
  });

  it("refuses malformed forms and other content types before changing anything", async () => {
    const { calls, store } = createStore();
    const app = createTestApp(store);
    try {
      const approve = `/dashboard/remote-jobs/${jobId}/approve`;
      const resolve = `/dashboard/remote-jobs/${jobId}/resolve`;
      for (const [url, payload] of [
        [approve, "reason=x&extra=1"],
        [approve, "reason=a&reason=b"],
        [approve, `reason=${"x".repeat(1_025)}`],
        [approve, "reason=Asset%00checked"],
        [resolve, "reason=Checked"],
        [resolve, "resolution=done&reason=Checked"],
        [resolve, "resolution=unverified&reason=+++"],
        [resolve, "resolution=unverified&reason=Asset%00checked"],
        [resolve, "resolution=unverified&resolution=unverified&reason=Checked"],
        [`${approve}?state=eligible`, "reason=x"],
        ["/dashboard/remote-jobs/not-a-uuid/approve", "reason=x"],
      ] as const) {
        const response = await postForm(app, url, payload);
        expect(response.statusCode, url + payload).toBe(400);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
        expect(response.body).toContain("The form was not valid");
      }
      const invalidId = await postForm(app, "/dashboard/remote-jobs/not-a-uuid/approve", "");
      expect(invalidId.body).toContain(
        '<a class="btn btn-primary" href="/dashboard/remote-jobs">Back to remote jobs</a>',
      );

      // Only URL-encoded forms are parsed here: JSON and text bodies answer 415.
      for (const [contentType, payload] of [
        ["application/json", '{"reason":"x"}'],
        ["text/plain", "reason=x"],
        ["multipart/form-data; boundary=x", "--x--"],
      ] as const) {
        const response = await postForm(app, approve, payload, contentType);
        expect(response.statusCode, contentType).toBe(415);
      }
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("answers each refusal with the JSON route's status and a page that says why", async () => {
    const cases = [
      [
        "approve",
        "forbidden",
        403,
        "You created this job, so another administrator must review it.",
      ],
      ["approve", "conflict", 409, "This job is not waiting for approval, or it has expired."],
      [
        "revoke",
        "forbidden",
        403,
        "Only an administrator or the operator who created this job can revoke it.",
      ],
      ["revoke", "late", 409, "The request was recorded in its audit timeline."],
      ["revoke", "conflict", 409, "This job can no longer be revoked in its current state."],
      ["resolve", "not-expired", 409, "It can be resolved once it expires."],
      ["resolve", "conflict", 409, "a resolved job keeps its first resolution."],
      ["reject", "not-found", 404, "This remote job was not found."],
    ] as const;

    for (const [action, outcome, status, message] of cases) {
      const { store } = createStore({ transition: { outcome } });
      const app = createTestApp(store);
      try {
        const payload = action === "resolve" ? "resolution=unverified&reason=Checked" : "reason=";
        const response = await postForm(app, `/dashboard/remote-jobs/${jobId}/${action}`, payload);
        expect(response.statusCode, `${action} ${outcome}`).toBe(status);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.headers["x-frame-options"]).toBe("DENY");
        expect(response.body).toContain(message.replaceAll("'", "&#39;"));
        if (outcome === "not-found") {
          // A job that is not visible gets no link to its page.
          expect(response.body).not.toContain(`/dashboard/remote-jobs/${jobId}`);
        } else {
          expect(response.body).toContain(
            `<a class="btn btn-primary" href="/dashboard/remote-jobs/${jobId}">`,
          );
        }
      } finally {
        await app.close();
      }
    }
  });

  it("denies unauthenticated and non-member form posts before reading", async () => {
    const { calls, store } = createStore();
    const anonymous = createTestApp(store, { resolver: () => undefined });
    const nonMember = createTestApp(store, { hasMembership: false });
    try {
      for (const action of ["approve", "reject", "revoke", "resolve"]) {
        const url = `/dashboard/remote-jobs/${jobId}/${action}`;
        const payload = "resolution=unverified&reason=Checked";
        const unauthenticated = await postForm(anonymous, url, payload);
        expect(unauthenticated.statusCode, url).toBe(401);
        // ADR-008: a form post without a session gets the console's sign-in page.
        expect(unauthenticated.body).toContain(
          '<a class="btn btn-primary" href="/auth/login">Sign in</a>',
        );
        const forbidden = await postForm(nonMember, url, payload);
        expect(forbidden.statusCode, url).toBe(403);
        expect(forbidden.body).toContain("<h1>You do not have access</h1>");
      }
      expect(calls).toHaveLength(0);
    } finally {
      await Promise.all([anonymous.close(), nonMember.close()]);
    }
  });
});
