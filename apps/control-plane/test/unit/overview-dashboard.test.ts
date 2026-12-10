import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import {
  createApp,
  type ControlPlaneDependencies,
  type DevicePresenceReadRepository,
  type IncidentReadRepository,
} from "../../src/app.js";
import { createConsoleViewer, type ConsoleViewer } from "../../src/console/layout.js";
import { defaultConsolePreferences } from "../../src/console/preferences.js";
import { CONSOLE_CONTENT_SECURITY_POLICY } from "../../src/console/reply.js";
import type { DevicePresenceStatus } from "../../src/device-presence/policy.js";
import type { DeviceHealthReport, NamedDevice } from "../../src/device-presence/repository.js";
import type { NamedIncident, UnresolvedIncidents } from "../../src/incidents/repository.js";
import type { ReadableOrganization } from "../../src/organization-membership/readable-organizations.js";
import {
  OVERVIEW_DEVICES,
  OVERVIEW_INCIDENTS,
  OVERVIEW_JOBS,
  renderOverviewDashboard,
  type OverviewPage,
} from "../../src/overview-dashboard/render.js";
import type {
  RemoteJob,
  RemoteJobSlice,
  RemoteJobStore,
  RemoteJobWithViewerRole,
} from "../../src/remote-jobs/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
  type MembershipRole,
} from "../../src/tenant-authorization/policy.js";

import { MembershipDatabase } from "./support.js";

const viewerId = "11111111-1111-4111-8111-111111111111";
const otherUserId = "99999999-9999-4999-8999-999999999999";
const now = new Date("2026-12-05T15:40:00.000Z");
// Names hold markup, so each test also shows that they are escaped.
const acme: ReadableOrganization = {
  id: "44444444-4444-4444-8444-444444444444",
  name: "Acme <Field> Services",
};
const borealis: ReadableOrganization = {
  id: "55555555-5555-4555-8555-555555555555",
  name: "Borealis Maintenance",
};
const viewer: ConsoleViewer = createConsoleViewer("Morgan Mixed", defaultConsolePreferences, now);

function minutesFromNow(minutes: number): Date {
  return new Date(now.getTime() + minutes * 60_000);
}

function fixtureId(kind: number, index: number): string {
  return `${String(kind).padStart(8, "0")}-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function fleetDevice(
  index: number,
  status: DevicePresenceStatus,
  serviceState: DeviceHealthReport["serviceState"] | null,
  organization: ReadableOrganization = acme,
): NamedDevice {
  return {
    bindingId: fixtureId(6, index),
    health: serviceState === null ? null : { receivedAt: minutesFromNow(-2), serviceState },
    names: {
      asset: `Device <${String(index)}>`,
      organization: organization.name,
      site: "Madrid & warehouse",
    },
    presence: {
      assetId: fixtureId(3, index),
      deviceId: fixtureId(2, index),
      evaluatedAt: now,
      lastHeartbeatReceivedAt:
        status === "unknown" ? null : minutesFromNow(status === "online" ? -1 : -90),
      organizationId: organization.id,
      status,
      statusReason: null,
    },
  };
}

// The prototype's fleet of ten, not online first, as the repository reads it:
// 7 online, 2 offline and 1 unknown; 4 healthy, 2 degraded, 3 unhealthy and
// 1 without a report.
const fleet: readonly NamedDevice[] = [
  fleetDevice(1, "offline", "unhealthy"),
  fleetDevice(2, "offline", "unhealthy"),
  fleetDevice(3, "unknown", null, borealis),
  ...[4, 5, 6, 7].map((index) => fleetDevice(index, "online", "healthy")),
  fleetDevice(8, "online", "degraded"),
  fleetDevice(9, "online", "degraded", borealis),
  fleetDevice(10, "online", "unhealthy", borealis),
];

function namedIncident(
  index: number,
  state: "acknowledged" | "open",
  organization: ReadableOrganization = acme,
): NamedIncident {
  return {
    incident: {
      assetId: fixtureId(3, index),
      createdAt: minutesFromNow(-120),
      createdByUserId: otherUserId,
      deviceAssetBindingId: fixtureId(6, index),
      deviceId: fixtureId(2, index),
      id: fixtureId(8, index),
      organizationId: organization.id,
      state,
      summary: `Incident <${String(index)}> & its symptoms`,
      updatedAt: minutesFromNow(-30),
    },
    names: {
      asset: `Device <${String(index)}>`,
      createdBy: "Oscar <Operator>",
      devicePage: true,
      organization: organization.name,
      site: "Madrid & warehouse",
    },
  };
}

const baseJob: RemoteJob = {
  approvalRequired: true,
  assetId: fixtureId(3, 1),
  claimedAt: null,
  completedAt: null,
  correlationId: "abababab-abab-4bab-8bab-abababababab",
  createdAt: minutesFromNow(-12),
  createdByUserId: otherUserId,
  createdWithRole: "operator",
  deviceAssetBindingId: fixtureId(6, 1),
  deviceId: fixtureId(2, 1),
  executionStartedAt: null,
  expired: false,
  expiresAt: minutesFromNow(228),
  id: fixtureId(12, 0),
  organizationId: acme.id,
  resolution: null,
  resolutionReason: null,
  resolvedAt: null,
  resolvedByUserId: null,
  result: null,
  reviewReason: null,
  reviewedAt: null,
  reviewedByUserId: null,
  revocationReason: null,
  revokedAt: null,
  revokedByUserId: null,
  runbookId: "efefefef-efef-4fef-8fef-efefefefefef",
  runbookVersion: 1,
  state: "pending_approval",
  updatedAt: minutesFromNow(-12),
};

function namedJob(
  index: number,
  changes: Partial<RemoteJob>,
  viewerRole: MembershipRole,
  organization: ReadableOrganization = acme,
): RemoteJobWithViewerRole {
  return {
    job: { ...baseJob, ...changes, id: fixtureId(12, index), organizationId: organization.id },
    names: {
      asset: `Device <${String(index)}>`,
      createdBy: "Oscar <Operator>",
      devicePage: true,
      organization: organization.name,
      resolvedBy: null,
      reviewedBy: null,
      revokedBy: null,
      runbookTitle: "Restart <service>",
      site: "Madrid & warehouse",
    },
    viewerRole,
  };
}

const pendingJob = namedJob(1, {}, "administrator");
const ambiguousJob = namedJob(
  2,
  {
    completedAt: minutesFromNow(-(18 * 60 + 34)),
    executionStartedAt: minutesFromNow(-(18 * 60 + 35)),
    state: "ambiguous",
  },
  "administrator",
);
// Started, then past its expiry, in an organization where the viewer is an operator.
const expiredStartedJob = namedJob(
  3,
  {
    executionStartedAt: minutesFromNow(-9 * 60),
    expired: true,
    expiresAt: minutesFromNow(-60),
    state: "execution_started",
  },
  "operator",
  borealis,
);

function jobPath(job: RemoteJobWithViewerRole): string {
  return `/dashboard/remote-jobs/${job.job.id}`;
}

function slice(jobs: readonly RemoteJobWithViewerRole[], total = jobs.length): RemoteJobSlice {
  return { jobs, total };
}

const morganPage: OverviewPage = {
  approvals: { kind: "review", slice: slice([pendingJob]) },
  devices: fleet,
  incidents: {
    incidents: [namedIncident(1, "open"), namedIncident(9, "acknowledged", borealis)],
    unresolved: 2,
  },
  organizations: [acme, borealis],
  resolutions: slice([ambiguousJob, expiredStartedJob]),
  viewerId,
};

function render(page: Partial<OverviewPage> = {}): string {
  return renderOverviewDashboard(viewer, { ...morganPage, ...page }).toString();
}

/** The markup of one part of the page, from its labelled heading to the next part. */
function part(page: string, headingId: string): string {
  const start = page.indexOf(`aria-labelledby="${headingId}"`);
  expect(start, headingId).toBeGreaterThan(-1);
  const end = page.indexOf("aria-labelledby=", start + 1);
  return page.slice(start, end === -1 ? undefined : end);
}

const emptySlice: RemoteJobSlice = { jobs: [], total: 0 };
const noIncidents: UnresolvedIncidents = { incidents: [], unresolved: 0 };

describe("overview dashboard", () => {
  it("is the console's home page, with what needs attention in the viewer's organizations", () => {
    const page = render();

    expect(page).toContain("<title>Overview · RemoteOps</title>");
    expect(page).toContain('<a href="/dashboard" aria-current="page">Overview</a>');
    expect(page).toContain(
      '<div class="head"><h1>Overview</h1><p class="lede">What needs attention in Acme &lt;Field&gt; Services and Borealis Maintenance, as of <time datetime="2026-12-05T15:40:00.000Z">5 Dec 2026, 15:40 UTC</time>.</p></div>',
    );
    // Nothing on the overview acts: no form, and no button but links.
    expect(page).not.toMatch(/<form(?! method="post" action="\/auth\/logout")/);
  });

  it("draws the fleet's presence and health in proportion, with the counts in text", () => {
    const fleetPart = part(render(), "h-fleet");

    expect(fleetPart).toContain(
      '<h2 id="h-fleet">Fleet<span class="count">10 devices</span></h2><p><a href="/dashboard/devices">All devices</a></p>',
    );
    // The prototype's bars: a 6-unit gap between parts, and none for an empty part.
    expect(fleetPart).toContain(
      '<p class="bar-name">Presence</p><svg class="bar" viewBox="0 0 1000 16" preserveAspectRatio="none" aria-hidden="true" focusable="false"><rect class="seg tone-ok" x="0.0" y="0" width="691.6" height="16"/><rect class="seg tone-bad" x="697.6" y="0" width="197.6" height="16"/><rect class="seg tone-neutral" x="901.2" y="0" width="98.8" height="16"/></svg>',
    );
    expect(fleetPart).toContain(
      '<ul class="legend"><li><span class="key tone-ok" aria-hidden="true"></span><strong>7</strong> online</li><li><span class="key tone-bad" aria-hidden="true"></span><strong>2</strong> offline</li><li><span class="key tone-neutral" aria-hidden="true"></span><strong>1</strong> unknown</li></ul>',
    );
    expect(fleetPart).toContain(
      '<rect class="seg tone-ok" x="0.0" y="0" width="392.8" height="16"/><rect class="seg tone-warn" x="398.8" y="0" width="196.4" height="16"/><rect class="seg tone-bad" x="601.2" y="0" width="294.6" height="16"/><rect class="seg tone-neutral" x="901.8" y="0" width="98.2" height="16"/>',
    );
    expect(fleetPart).toContain(
      '<strong>4</strong> healthy</li><li><span class="key tone-warn" aria-hidden="true"></span><strong>2</strong> degraded</li><li><span class="key tone-bad" aria-hidden="true"></span><strong>3</strong> unhealthy</li><li><span class="key tone-neutral" aria-hidden="true"></span><strong>1</strong> no report</li>',
    );

    const online = part(render({ devices: [fleetDevice(1, "online", "healthy")] }), "h-fleet");
    expect(online).toContain('<span class="count">1 device</span>');
    expect(online).toContain(
      '<rect class="seg tone-ok" x="0.0" y="0" width="1000.0" height="16"/></svg>',
    );
    // An empty part keeps its line in the legend.
    expect(online).toContain("<strong>0</strong> offline");
  });

  it("lists the jobs that an administrator may review, each with a link to its review form", () => {
    const approvals = part(render(), "h-approvals");

    expect(approvals).toContain(
      '<h2 id="h-approvals">Waiting for your approval<span class="count">1</span></h2>',
    );
    expect(approvals).toContain(
      `<li class="item"><a class="item-title" href="${jobPath(pendingJob)}">Restart &lt;service&gt; on Device &lt;1&gt;</a><p class="item-meta">Acme &lt;Field&gt; Services, requested by Oscar &lt;Operator&gt;, 12 min ago. Expires in 3 h 48 min.</p><div class="actions"><a class="btn btn-secondary btn-small" href="${jobPath(pendingJob)}#h-review">Review<span class="sr-only">: Restart &lt;service&gt; on Device &lt;1&gt;</span></a></div></li>`,
    );
  });

  it("lists the jobs waiting for a resolution, and offers the form only where the viewer administers", () => {
    const resolutions = part(render(), "h-resolutions");

    expect(resolutions).toContain(
      '<h2 id="h-resolutions">Waiting for a resolution<span class="count">2</span></h2>',
    );
    expect(resolutions).toContain(
      `<li class="item"><a class="item-title" href="${jobPath(ambiguousJob)}">Restart &lt;service&gt; on Device &lt;2&gt;</a><p class="status-line"><span class="badge tone-warn">Outcome unknown</span><span class="item-meta">Acme &lt;Field&gt; Services. Reported 18 h 34 min ago.</span></p><div class="actions"><a class="btn btn-secondary btn-small" href="${jobPath(ambiguousJob)}#h-resolve">Resolve<span class="sr-only">: Restart &lt;service&gt; on Device &lt;2&gt;</span></a></div></li>`,
    );
    expect(resolutions).toContain(
      `<li class="item"><a class="item-title" href="${jobPath(expiredStartedJob)}">Restart &lt;service&gt; on Device &lt;3&gt;</a><p class="status-line"><span class="badge tone-info">Running</span><span class="item-meta">Borealis Maintenance. Started 9 h ago, expired 1 h ago.</span></p><p class="item-meta">An administrator of Borealis Maintenance resolves it.</p></li>`,
    );
    expect(resolutions).not.toContain(`${jobPath(expiredStartedJob)}#h-resolve`);
  });

  it("shows the devices that are not online and the unresolved incidents, with their organization", () => {
    const page = render();
    const notOnline = part(page, "h-not-online");
    const incidents = part(page, "h-unresolved");

    expect(notOnline).toContain(
      '<h2 id="h-not-online">Not online<span class="count">3</span></h2><p><a href="/dashboard/devices">All devices</a></p>',
    );
    expect(notOnline).toContain('aria-label="Devices that are not online, offline first"');
    expect(notOnline).toContain('<th scope="col">Organization</th>');
    for (const index of [1, 2, 3]) {
      expect(notOnline).toContain(`<a href="/dashboard/devices/${fixtureId(2, index)}">`);
    }
    expect(notOnline).not.toContain(fixtureId(2, 4));

    expect(incidents).toContain(
      '<h2 id="h-unresolved">Unresolved incidents<span class="count">2</span></h2><p><a href="/dashboard/incidents">All incidents</a></p>',
    );
    expect(incidents).toContain('aria-label="Unresolved incidents, open first"');
    expect(incidents).toContain(
      `<a class="clamp" href="/dashboard/incidents/${fixtureId(8, 1)}">Incident &lt;1&gt; &amp; its symptoms</a>`,
    );
    expect(incidents).toContain('<td data-l="Organization">Borealis Maintenance</td>');
  });

  it("shows an operator their own requests, without a review, and who resolves the rest", () => {
    const ownRequest = namedJob(4, { createdByUserId: viewerId }, "operator");
    const operatorResolution = { ...ambiguousJob, viewerRole: "operator" as const };
    const page = render({
      approvals: { kind: "own", slice: slice([ownRequest]) },
      devices: [fleetDevice(1, "offline", "unhealthy")],
      incidents: { incidents: [namedIncident(1, "open")], unresolved: 1 },
      organizations: [acme],
      resolutions: slice([operatorResolution]),
    });

    expect(page).toContain("What needs attention in Acme &lt;Field&gt; Services, as of");
    const approvals = part(page, "h-approvals");
    expect(approvals).toContain(
      '<h2 id="h-approvals">Your requests waiting for approval<span class="count">1</span></h2>',
    );
    expect(approvals).toContain(
      '<p class="item-meta">Requested by you, 12 min ago. Expires in 3 h 48 min.</p></li>',
    );
    expect(approvals).not.toContain("#h-review");

    const resolutions = part(page, "h-resolutions");
    expect(resolutions).toContain(
      '<span class="item-meta">Reported 18 h 34 min ago.</span></p><p class="item-meta">An administrator of Acme &lt;Field&gt; Services resolves it.</p>',
    );
    expect(resolutions).not.toContain("#h-resolve");

    // One organization: no record shows it.
    expect(page).not.toContain('<th scope="col">Organization</th>');
  });

  it("says when a part has nothing to show", () => {
    const review = render({
      approvals: { kind: "review", slice: emptySlice },
      devices: [],
      incidents: noIncidents,
      resolutions: emptySlice,
    });

    expect(part(review, "h-fleet")).toContain(
      '<span class="count">0 devices</span></h2><p><a href="/dashboard/devices">All devices</a></p></div><div class="empty"><strong>No devices yet.</strong></div>',
    );
    expect(part(review, "h-approvals")).toContain(
      '<span class="count">0</span></h2><div class="empty"><strong>No job is waiting for your approval.</strong></div>',
    );
    expect(part(review, "h-resolutions")).toContain("No job is waiting for a resolution.");
    expect(part(review, "h-not-online")).toContain("No device is offline or unknown.");
    expect(part(review, "h-unresolved")).toContain("No unresolved incidents.");
    expect(review).not.toContain('class="table');

    const own = render({ approvals: { kind: "own", slice: emptySlice } });
    expect(part(own, "h-approvals")).toContain("None of your requests is waiting for approval.");
  });

  it("shows a bounded slice of each part, and says how many there are in all", () => {
    const offline = Array.from({ length: OVERVIEW_DEVICES + 2 }, (_, index) =>
      fleetDevice(index + 1, "offline", null),
    );
    const incidents = Array.from({ length: OVERVIEW_INCIDENTS }, (_, index) =>
      namedIncident(index + 1, "open"),
    );
    const jobs = Array.from({ length: OVERVIEW_JOBS }, (_, index) =>
      namedJob(index + 1, {}, "administrator"),
    );
    const page = render({
      approvals: { kind: "review", slice: slice(jobs, OVERVIEW_JOBS + 2) },
      devices: offline,
      incidents: { incidents, unresolved: OVERVIEW_INCIDENTS + 3 },
    });

    const notOnline = part(page, "h-not-online");
    expect(notOnline).toContain(`<span class="count">${String(OVERVIEW_DEVICES + 2)}</span>`);
    expect(notOnline.match(/<th scope="row"/g)).toHaveLength(OVERVIEW_DEVICES);
    expect(notOnline).toContain(
      `<p class="muted">Showing ${String(OVERVIEW_DEVICES)} of ${String(OVERVIEW_DEVICES + 2)}.</p>`,
    );
    expect(notOnline).not.toContain(fixtureId(2, OVERVIEW_DEVICES + 1));

    expect(part(page, "h-unresolved")).toContain(
      `<p class="muted">Showing ${String(OVERVIEW_INCIDENTS)} of ${String(OVERVIEW_INCIDENTS + 3)}.</p>`,
    );
    const approvals = part(page, "h-approvals");
    expect(approvals).toContain(`<span class="count">${String(OVERVIEW_JOBS + 2)}</span>`);
    expect(approvals).toContain(
      `<p class="muted">Showing ${String(OVERVIEW_JOBS)} of ${String(OVERVIEW_JOBS + 2)}.</p>`,
    );
    // A part that shows everything says nothing more.
    expect(part(page, "h-resolutions")).not.toContain("Showing");
  });

  it("names up to three organizations in its lede, and counts more", () => {
    const cobalt = { id: fixtureId(4, 3), name: "Cobalt Care" };
    const delta = { id: fixtureId(4, 4), name: "Delta Depots" };

    expect(render({ organizations: [acme, borealis, cobalt] })).toContain(
      "What needs attention in Acme &lt;Field&gt; Services, Borealis Maintenance and Cobalt Care, as of",
    );
    expect(render({ organizations: [acme, borealis, cobalt, delta] })).toContain(
      "What needs attention in your 4 organizations, as of",
    );
    expect(render({ organizations: [] })).toContain(
      '<p class="lede">What needs attention, as of <time',
    );
  });
});

// ---- the route ------------------------------------------------------------

function roles(scope: AuthorizationScope): string {
  return scope.allowedRoles.join("+");
}

function overviewReaders(calls: string[], failure: Error | undefined) {
  const refuse = (what: string) => () => Promise.reject(new Error(`the overview read ${what}`));
  const devices: DevicePresenceReadRepository = {
    findByDeviceId: refuse("a JSON presence"),
    findWithNames: refuse("a device's page"),
    list: refuse("the JSON presence list"),
    listViewerOrganizations: (scope) => {
      calls.push(`organizations:${roles(scope)}`);
      return Promise.resolve([acme, borealis]);
    },
    listWithNames: (presenceScope, healthScope) => {
      calls.push(`devices:${roles(presenceScope)}:${roles(healthScope)}`);
      return failure === undefined ? Promise.resolve([...fleet]) : Promise.reject(failure);
    },
  };
  const incidents: IncidentReadRepository = {
    findById: refuse("an incident"),
    findWithNames: refuse("an incident's page"),
    list: refuse("the JSON incident list"),
    listUnresolved: (scope, limit) => {
      calls.push(`incidents:${roles(scope)}:${String(limit)}`);
      return Promise.resolve({ incidents: [namedIncident(1, "open")], unresolved: 1 });
    },
    listUnresolvedForDevice: refuse("a device's incidents"),
    listViewerOrganizations: refuse("the incident filter"),
    listWithNames: refuse("the incident list"),
  };
  const remoteJobs = {
    listAwaitingResolution: (scope: AuthorizationScope, limit: number) => {
      calls.push(`resolutions:${roles(scope)}:${String(limit)}`);
      return Promise.resolve(slice([ambiguousJob]));
    },
    listAwaitingReview: (scope: AuthorizationScope, limit: number) => {
      calls.push(`review:${roles(scope)}:${String(limit)}`);
      return Promise.resolve(slice([pendingJob]));
    },
    listOwnAwaitingApproval: (scope: AuthorizationScope, limit: number) => {
      calls.push(`own:${roles(scope)}:${String(limit)}`);
      return Promise.resolve(emptySlice);
    },
  } as unknown as RemoteJobStore;
  return { devices, incidents, remoteJobs };
}

function createOverviewApp(
  options: {
    readonly actions?: string[];
    readonly calls?: string[];
    readonly failure?: Error;
    readonly hasMembership?: boolean;
    readonly principal?: string | undefined;
    /** Whether a membership of the viewer allows reviews. */
    readonly reviews?: boolean;
    readonly withIncidentsAndJobs?: boolean;
  } = {},
): FastifyInstance {
  const membershipPolicy = createMembershipAuthorizationPolicy(
    new MembershipDatabase(options.hasMembership ?? true),
  );
  const readers = overviewReaders(options.calls ?? [], options.failure);

  return createApp({
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: {
      authorize(principal, action) {
        options.actions?.push(action);
        if (action === "remote-job:review" && options.reviews === false) {
          return Promise.resolve(undefined);
        }
        return membershipPolicy.authorize(principal, action);
      },
    },
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    devicePresenceRepository: readers.devices,
    ...(options.withIncidentsAndJobs === false
      ? {}
      : { incidentRepository: readers.incidents, remoteJobRepository: readers.remoteJobs }),
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => ("principal" in options ? options.principal : viewerId),
  });
}

describe("overview route", () => {
  it("reads each part under its own action, and an administrator's reviews under remote-job:review", async () => {
    const actions: string[] = [];
    const calls: string[] = [];
    const app = createOverviewApp({ actions, calls });
    try {
      const response = await app.inject({ method: "GET", url: "/dashboard" });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body).toContain("Waiting for your approval");
      expect(response.body).toContain(`${jobPath(pendingJob)}#h-review`);
      expect(actions).toEqual([
        "device-presence:read",
        "device-health:read",
        "incident:read",
        "remote-job:read",
        "remote-job:review",
      ]);
      expect([...calls].sort()).toEqual(
        [
          "organizations:administrator+operator",
          "devices:administrator+operator:administrator+operator",
          `incidents:administrator+operator:${String(OVERVIEW_INCIDENTS)}`,
          `review:administrator:${String(OVERVIEW_JOBS)}`,
          `resolutions:administrator+operator:${String(OVERVIEW_JOBS)}`,
        ].sort(),
      );
    } finally {
      await app.close();
    }
  });

  it("lists the viewer's own requests when no membership allows them to review", async () => {
    const calls: string[] = [];
    const app = createOverviewApp({ calls, reviews: false });
    try {
      const response = await app.inject({ method: "GET", url: "/dashboard" });

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("Your requests waiting for approval");
      expect(response.body).not.toContain("#h-review");
      expect(calls).toContain(`own:administrator+operator:${String(OVERVIEW_JOBS)}`);
      expect(calls.some((call) => call.startsWith("review:"))).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("denies unauthenticated and non-member requests, and refuses a query, before reading", async () => {
    const calls: string[] = [];
    const anonymous = createOverviewApp({ calls, principal: undefined });
    const nonMember = createOverviewApp({ calls, hasMembership: false });
    const member = createOverviewApp({ calls });
    try {
      const unauthenticated = await anonymous.inject({ method: "GET", url: "/dashboard" });
      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.body).toContain("<h1>Sign in to continue</h1>");

      const forbidden = await nonMember.inject({ method: "GET", url: "/dashboard" });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.body).toContain("<h1>You do not have access</h1>");

      for (const url of [`/dashboard?organization=${acme.id}`, "/dashboard?x=1"]) {
        const refused = await member.inject({ method: "GET", url });
        expect(refused.statusCode, url).toBe(400);
        expect(refused.body).toContain("<h1>The request was not valid</h1>");
      }
      expect(calls).toEqual([]);
    } finally {
      await Promise.all([anonymous.close(), nonMember.close(), member.close()]);
    }
  });

  it("is not served without the incident and job reads, while the device list is", async () => {
    const app = createOverviewApp({ withIncidentsAndJobs: false });
    try {
      const overview = await app.inject({ method: "GET", url: "/dashboard" });
      expect(overview.statusCode).toBe(404);
      expect(overview.body).toContain("<h1>Page not found</h1>");
      expect((await app.inject({ method: "GET", url: "/dashboard/devices" })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("answers an unexpected read failure with the 500 page, which reveals nothing", async () => {
    const app = createOverviewApp({ failure: new Error("pool exhausted at db.internal:5432") });
    try {
      const response = await app.inject({ method: "GET", url: "/dashboard" });
      expect(response.statusCode).toBe(500);
      expect(response.body).toContain("<h1>Something went wrong</h1>");
      expect(response.body).not.toContain("db.internal");
    } finally {
      await app.close();
    }
  });
});
