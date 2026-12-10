import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import {
  createApp,
  type ControlPlaneDependencies,
  type IncidentLifecycleService,
  type IncidentReadRepository,
} from "../../src/app.js";
import { type ConsoleViewer, createConsoleViewer } from "../../src/console/layout.js";
import { narrowToOrganization } from "../../src/console/organization-filter.js";
import { defaultConsolePreferences } from "../../src/console/preferences.js";
import { CONSOLE_CONTENT_SECURITY_POLICY } from "../../src/console/reply.js";
import {
  incidentDashboardTransitions,
  renderIncidentActionRefusal as renderRefusalPage,
  renderIncidentDashboard as renderCollectionPage,
  renderIncidentDetailDashboard as renderDetailPage,
} from "../../src/incident-dashboard/render.js";
import {
  canTransition,
  incidentStates,
  type IncidentState,
} from "../../src/incidents/lifecycle.js";
import type {
  IncidentNames,
  NamedIncident,
  NamedIncidentDetail,
} from "../../src/incidents/repository.js";
import {
  IncidentTransitionConflictError,
  type IncidentSummary,
  type TransitionIncidentInput,
} from "../../src/incidents/service.js";
import type { ReadableOrganization } from "../../src/organization-membership/readable-organizations.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { MembershipDatabase, postForm } from "./support.js";

const principalId = "11111111-1111-4111-8111-111111111111";
const incidentId = "22222222-2222-4222-8222-222222222222";
const transitionsPath = `/dashboard/incidents/${incidentId}/transitions`;
const viewer: ConsoleViewer = createConsoleViewer(
  "Ana Admin",
  defaultConsolePreferences,
  new Date("2026-08-05T12:00:00.000Z"),
);

const organizationId = "66666666-6666-4666-8666-666666666666";
const acme: ReadableOrganization = { id: organizationId, name: "Acme Field Services" };
const borealis: ReadableOrganization = {
  id: "99999999-9999-4999-8999-999999999999",
  name: "Borealis Maintenance",
};
const otherUserId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const incident: IncidentSummary = {
  assetId: "33333333-3333-4333-8333-333333333333",
  createdAt: new Date("2026-08-05T11:00:00.000Z"),
  createdByUserId: otherUserId,
  deviceAssetBindingId: "44444444-4444-4444-8444-444444444444",
  deviceId: "55555555-5555-4555-8555-555555555555",
  id: incidentId,
  organizationId,
  state: "acknowledged",
  summary: "Disk & <replacement>",
  updatedAt: new Date("2026-08-05T11:59:00.000Z"),
};

const names: IncidentNames = {
  asset: "Cold <storage> unit",
  createdBy: "Oscar & Operator",
  devicePage: true,
  organization: "Acme <Field> Services",
  site: "Madrid & warehouse",
};

const named: NamedIncident = { incident, names };

const detail: NamedIncidentDetail = {
  ...named,
  history: [
    {
      actorName: "Ana <Admin>",
      event: {
        actorUserId: principalId,
        authorizationContext: "current-organization-membership",
        correlationId: "77777777-7777-4777-8777-777777777777",
        eventType: "incident-state-transition",
        fromState: "open",
        id: "88888888-8888-4888-8888-888888888888",
        occurredAt: new Date("2026-08-05T11:59:00.000Z"),
        outcome: "succeeded",
        toState: "acknowledged",
      },
    },
  ],
};

function withState(state: IncidentState): NamedIncidentDetail {
  return { ...detail, history: [], incident: { ...incident, state } };
}

function listPage(
  incidents: readonly NamedIncident[],
  organizations: readonly ReadableOrganization[] = [acme],
  selected?: ReadableOrganization,
): string {
  return renderCollectionPage(
    viewer,
    narrowToOrganization(
      incidents,
      (entry) => entry.incident.organizationId,
      organizations,
      selected,
    ),
  ).toString();
}

function detailPage(entry: NamedIncidentDetail, viewerId = principalId): string {
  return renderDetailPage(viewer, viewerId, entry).toString();
}

function renderIncidentActionRefusal(message: string, refusedId: string | undefined): string {
  return renderRefusalPage(viewer, 409, message, refusedId).toString();
}

class RecordingRepository implements IncidentReadRepository {
  readonly calls: string[] = [];

  list(): Promise<IncidentSummary[]> {
    return Promise.reject(new Error("the console read the JSON list"));
  }

  findById(): Promise<undefined> {
    return Promise.reject(new Error("the console read the JSON incident"));
  }

  listViewerOrganizations(scope: AuthorizationScope): Promise<ReadableOrganization[]> {
    this.calls.push(`organizations:${scope.principalId}`);
    return Promise.resolve([acme, borealis]);
  }

  listWithNames(scope: AuthorizationScope): Promise<NamedIncident[]> {
    this.calls.push(`list:${scope.principalId}`);
    return Promise.resolve([named]);
  }

  findWithNames(scope: AuthorizationScope, id: string): Promise<NamedIncidentDetail | undefined> {
    this.calls.push(`incident:${scope.principalId}:${id}`);
    return Promise.resolve(id === incidentId ? detail : undefined);
  }

  listUnresolvedForDevice(): Promise<never> {
    return Promise.reject(new Error("the incident pages do not read a device's incidents"));
  }

  listUnresolved(): Promise<never> {
    return Promise.reject(new Error("the incident pages do not read the overview's incidents"));
  }
}

class RecordingService implements IncidentLifecycleService {
  readonly transitions: Array<{
    readonly input: TransitionIncidentInput;
    readonly principalId: string;
  }> = [];

  // No default: an explicit undefined stands for an incident that is not visible.
  constructor(private readonly result: IncidentSummary | undefined | Error) {}

  create(): Promise<IncidentSummary | undefined> {
    return Promise.reject(new Error("the dashboard does not create incidents"));
  }

  createOnce(): Promise<never> {
    return Promise.reject(new Error("the incident pages do not record incidents"));
  }

  transition(
    scope: AuthorizationScope,
    input: TransitionIncidentInput,
  ): Promise<IncidentSummary | undefined> {
    this.transitions.push({ input, principalId: scope.principalId });
    return this.result instanceof Error
      ? Promise.reject(this.result)
      : Promise.resolve(this.result);
  }
}

function createDashboardApp(
  repository: IncidentReadRepository,
  resolvedPrincipalId: string | undefined,
  hasMembership: boolean,
  service?: IncidentLifecycleService,
): FastifyInstance {
  return createApp({
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: createMembershipAuthorizationPolicy(new MembershipDatabase(hasMembership)),
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    incidentRepository: repository,
    ...(service === undefined ? {} : { incidentService: service }),
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => resolvedPrincipalId,
  });
}

describe("incident dashboard", () => {
  it("renders the list with names, state labels and escaped values", () => {
    const page = listPage([named]);

    expect(page).toContain("<!doctype html>");
    expect(page).toContain('<span class="badge tone-warn">Acknowledged</span>');
    expect(page).toContain(
      `<a class="clamp" href="/dashboard/incidents/${incidentId}">Disk &amp; &lt;replacement&gt;</a>`,
    );
    expect(page).toContain(
      'Cold &lt;storage&gt; unit<span class="sub">Madrid &amp; warehouse</span>',
    );
    expect(page).toContain("Oscar &amp; Operator");
    expect(page).not.toContain(incident.summary);
    // One organization: no filter, and no organization column.
    expect(page).not.toContain('aria-label="Organization"');
    expect(page).not.toContain("Acme &lt;Field&gt; Services");
    expect(listPage([])).toContain("No incidents yet.");
  });

  it("offers the organization filter to members of several organizations", () => {
    const all = listPage([named], [acme, borealis]);

    expect(all).toContain('<nav class="filter" aria-label="Organization">');
    expect(all).toContain(
      '<a href="/dashboard/incidents" aria-current="page">All organizations <span class="n">1</span></a>',
    );
    expect(all).toContain(
      `<a href="/dashboard/incidents?organization=${organizationId}">Acme Field Services <span class="n">1</span></a>`,
    );
    expect(all).toContain(
      `<a href="/dashboard/incidents?organization=${borealis.id}">Borealis Maintenance <span class="n">0</span></a>`,
    );
    expect(all).toContain("Acme &lt;Field&gt; Services");

    const narrowed = listPage([named], [acme, borealis], borealis);
    expect(narrowed).toContain(
      `<a href="/dashboard/incidents?organization=${borealis.id}" aria-current="page">`,
    );
    expect(narrowed).toContain("No incidents in Borealis Maintenance.");
    expect(narrowed).toContain("<title>Incidents in Borealis Maintenance");
  });

  it("renders an incident's page with names, summary, history and identifiers escaped", () => {
    const page = detailPage(detail, otherUserId);

    expect(page).toContain("<h1>Incident on Cold &lt;storage&gt; unit</h1>");
    expect(page).toContain(
      '<p class="meta"><span>Acme &lt;Field&gt; Services</span><span>Madrid &amp; warehouse</span></p>',
    );
    expect(page).toContain(
      '<span class="badge tone-warn">Acknowledged</span><span class="meaning">Someone is working on it.</span>',
    );
    expect(page).toContain(
      '<blockquote class="quote"><p>Disk &amp; &lt;replacement&gt;</p></blockquote>',
    );
    expect(page).toContain("Recorded by Oscar &amp; Operator, <time");
    // The history: the recording, then the transition, oldest first.
    expect(page).toMatch(
      /<strong>Recorded<\/strong> by Oscar &amp; Operator<\/p><p class="log-change">Created as Open\.[\s\S]*<strong>Acknowledged<\/strong> by Ana &lt;Admin&gt;<\/p><p class="log-change">Moved to Acknowledged from Open\./,
    );
    // The incident's device, by its asset's name, links to its page.
    expect(page).toContain(
      `<dt>Device</dt><dd><a href="/dashboard/devices/${incident.deviceId}">Cold &lt;storage&gt; unit</a></dd>`,
    );
    expect(page).toContain("<summary>Identifiers</summary>");
    expect(page).toContain(`<dd>${incident.deviceAssetBindingId}</dd>`);
    expect(page).not.toContain("current-organization-membership");
    expect(page).not.toContain(detail.history[0]?.event.correlationId);
    expect(page).not.toMatch(/<(?:script|select|textarea)\b/i);
    expect(page).not.toMatch(/\b(?:command|terminal)\b/i);

    const withoutDevice = detailPage({
      ...detail,
      incident: { ...incident, deviceAssetBindingId: undefined, deviceId: undefined },
      names: { ...names, site: null },
    });
    expect(withoutDevice).not.toContain("Device-asset binding");
    expect(withoutDevice).toContain("<dd>No site</dd>");
    // Without a device, the asset; with a device that has no page, no link.
    expect(withoutDevice).toContain("<dt>Asset</dt><dd>Cold &lt;storage&gt; unit</dd>");
    expect(withoutDevice).not.toContain("/dashboard/devices/");
    const unlisted = detailPage({ ...detail, names: { ...names, devicePage: false } });
    expect(unlisted).toContain("<dt>Device</dt><dd>Cold &lt;storage&gt; unit</dd>");
    expect(unlisted).not.toContain("/dashboard/devices/");
  });

  it("offers exactly the transitions that the incident lifecycle allows", () => {
    expect(incidentDashboardTransitions("open")).toEqual(["acknowledged", "resolved"]);
    expect(incidentDashboardTransitions("acknowledged")).toEqual(["resolved"]);
    expect(incidentDashboardTransitions("resolved")).toEqual([]);
    for (const from of incidentStates) {
      const offered: readonly IncidentState[] = incidentDashboardTransitions(from);
      for (const to of incidentStates) {
        expect(offered.includes(to), `${from} → ${to}`).toBe(canTransition(from, to));
      }
    }
  });

  it("renders one form whose buttons carry the allowed states, with the state the page shows", () => {
    const formPattern = /<form method="post" action="[^"]*">[\s\S]*?<\/form>/g;
    const open = detailPage(withState("open"));
    const forms = (open.match(formPattern) ?? []).filter((form) => !form.includes("/auth/logout"));

    expect(forms).toHaveLength(1);
    const [form] = forms;
    expect(form).toContain(`action="${transitionsPath}"`);
    expect(form?.match(/<input\b[^>]*>/gi)).toEqual([
      '<input type="hidden" name="expectedState" value="open">',
    ]);
    expect(form).toContain(
      '<button class="btn btn-primary" type="submit" name="state" value="acknowledged">Acknowledge</button><button class="btn btn-secondary" type="submit" name="state" value="resolved">Resolve</button>',
    );
    expect(form).toContain(
      "<strong>Acknowledge:</strong> tells everyone in Acme &lt;Field&gt; Services that someone is working on it.",
    );
    expect(form).toContain("<strong>Resolve:</strong> closes it. It cannot be reopened");

    const acknowledged = detailPage(withState("acknowledged"));
    expect(acknowledged).toContain(
      '<input type="hidden" name="expectedState" value="acknowledged">',
    );
    expect(acknowledged).toContain(
      '<button class="btn btn-primary" type="submit" name="state" value="resolved">Resolve</button>',
    );
    expect(acknowledged).not.toContain("Acknowledge:");

    const resolved = detailPage(withState("resolved"));
    expect(resolved).not.toContain(transitionsPath);
    expect(resolved).not.toContain("Next step");
    expect(resolved).toContain('<span class="badge tone-ok">Resolved</span>');
  });

  it("confirms the viewer's own action of the last two minutes, from the history", () => {
    // Ana acknowledged it a minute ago.
    expect(detailPage(detail)).toContain("You acknowledged this incident.");
    // Another viewer sees no notice.
    expect(detailPage(detail, otherUserId)).not.toContain('class="notice');

    const old = detailPage({
      ...detail,
      history: detail.history.map((entry) => ({
        ...entry,
        event: { ...entry.event, occurredAt: new Date("2026-08-05T11:57:59.000Z") },
      })),
    });
    expect(old).not.toContain('class="notice');

    // The recorder sees their own recording while it is recent.
    const recorded = detailPage(
      {
        ...withState("open"),
        incident: { ...incident, createdAt: new Date("2026-08-05T11:59:30.000Z"), state: "open" },
      },
      otherUserId,
    );
    expect(recorded).toContain("You recorded this incident.");
  });

  it("renders a refused action escaped, linking only to a visible incident", () => {
    const visible = renderIncidentActionRefusal("Not <now> & 'later'", incidentId);
    const hidden = renderIncidentActionRefusal("This incident was not found.", undefined);

    expect(visible).toContain("<h1>The action was not completed</h1>");
    expect(visible).toContain('<p class="code">HTTP 409, Conflict</p>');
    expect(visible).toContain("Not &lt;now&gt; &amp; &#39;later&#39;");
    expect(visible).toContain(
      `<a class="btn btn-primary" href="/dashboard/incidents/${incidentId}">Back to the incident</a>`,
    );
    expect(hidden).toContain(
      '<a class="btn btn-primary" href="/dashboard/incidents">Back to incidents</a>',
    );
    expect(hidden).not.toContain(incidentId);
  });

  it("serves the pages with read scope and default-deny, non-cacheable browser controls", async () => {
    const repository = new RecordingRepository();
    const app = createDashboardApp(repository, principalId, true);
    const unauthenticatedApp = createDashboardApp(repository, undefined, true);
    const forbiddenApp = createDashboardApp(repository, principalId, false);

    try {
      const [collection, direct, missing, unauthenticated, forbidden] = await Promise.all([
        app.inject({ method: "GET", url: "/dashboard/incidents" }),
        app.inject({ method: "GET", url: `/dashboard/incidents/${incidentId}` }),
        app.inject({ method: "GET", url: `/dashboard/incidents/${otherUserId}` }),
        unauthenticatedApp.inject({ method: "GET", url: "/dashboard/incidents" }),
        forbiddenApp.inject({ method: "GET", url: "/dashboard/incidents" }),
      ]);

      expect(collection.statusCode).toBe(200);
      expect(collection.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(collection.headers["cache-control"]).toBe("no-store");
      expect(collection.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      expect(collection.headers["x-content-type-options"]).toBe("nosniff");
      expect(collection.headers["x-frame-options"]).toBe("DENY");
      expect(collection.headers["referrer-policy"]).toBe("same-origin");
      expect(collection.body).toContain("Disk &amp; &lt;replacement&gt;");
      expect(direct.statusCode).toBe(200);
      expect(direct.body).toContain("<h1>Incident on Cold &lt;storage&gt; unit</h1>");
      expect(missing.statusCode).toBe(404);
      expect(missing.body).not.toContain("Cold &lt;storage&gt; unit");
      expect(unauthenticated.statusCode).toBe(401);
      expect(forbidden.statusCode).toBe(403);
      expect([...repository.calls].sort()).toEqual(
        [
          `organizations:${principalId}`,
          `list:${principalId}`,
          `incident:${principalId}:${incidentId}`,
          `incident:${principalId}:${otherUserId}`,
        ].sort(),
      );
    } finally {
      await Promise.all([app.close(), unauthenticatedApp.close(), forbiddenApp.close()]);
    }
  });

  it("narrows the list to one of the viewer's organizations, and answers 404 for another", async () => {
    const repository = new RecordingRepository();
    const app = createDashboardApp(repository, principalId, true);

    try {
      const narrowed = await app.inject({
        method: "GET",
        url: `/dashboard/incidents?organization=${borealis.id}`,
      });
      expect(narrowed.statusCode).toBe(200);
      expect(narrowed.body).toContain("No incidents in Borealis Maintenance.");
      expect(narrowed.body).not.toContain("Disk &amp; &lt;replacement&gt;");

      repository.calls.length = 0;
      const foreign = await app.inject({
        method: "GET",
        url: `/dashboard/incidents?organization=${otherUserId}`,
      });
      expect(foreign.statusCode).toBe(404);
      expect(foreign.body).not.toContain("Disk &amp; &lt;replacement&gt;");
      // The filter is checked before any incident is read.
      expect(repository.calls).toEqual([`organizations:${principalId}`]);
    } finally {
      await app.close();
    }
  });

  it("rejects malformed requests before reading", async () => {
    const repository = new RecordingRepository();
    const app = createDashboardApp(repository, principalId, true);

    try {
      for (const url of [
        "/dashboard/incidents?organizationId=x",
        "/dashboard/incidents?organization=acme",
        `/dashboard/incidents?organization=${organizationId}&organization=${borealis.id}`,
        `/dashboard/incidents?organization=${organizationId}&state=open`,
        "/dashboard/incidents/not-a-uuid",
        `/dashboard/incidents/${incidentId}?organization=${organizationId}`,
      ]) {
        const response = await app.inject({ method: "GET", url });
        expect(response.statusCode, url).toBe(400);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      }
      expect(repository.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("posts a transition form through the JSON route's service method and redirects to the incident page", async () => {
    const service = new RecordingService(incident);
    const app = createDashboardApp(new RecordingRepository(), principalId, true, service);

    try {
      const response = await postForm(
        app,
        transitionsPath,
        "expectedState=acknowledged&state=resolved",
      );

      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toBe(`/dashboard/incidents/${incidentId}`);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body).toBe("");
      expect(service.transitions).toEqual([
        { input: { expectedState: "acknowledged", incidentId, state: "resolved" }, principalId },
      ]);
    } finally {
      await app.close();
    }
  });

  it("refuses malformed forms and other content types before transitioning", async () => {
    const service = new RecordingService(incident);
    const app = createDashboardApp(new RecordingRepository(), principalId, true, service);

    try {
      for (const [url, payload] of [
        [transitionsPath, ""],
        [transitionsPath, "state=resolved"],
        [transitionsPath, "expectedState=open"],
        [transitionsPath, "expectedState=open&state=closed"],
        [transitionsPath, "expectedState=open&state=resolved&extra=1"],
        [transitionsPath, "expectedState=open&state=resolved&state=acknowledged"],
        [`${transitionsPath}?state=resolved`, "expectedState=open&state=resolved"],
        ["/dashboard/incidents/not-a-uuid/transitions", "expectedState=open&state=resolved"],
      ] as const) {
        const response = await postForm(app, url, payload);
        expect(response.statusCode, `${url} ${payload}`).toBe(400);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
        expect(response.headers["x-frame-options"]).toBe("DENY");
        expect(response.body).toContain("The form was not valid.");
      }
      const validId = await postForm(app, transitionsPath, "state=resolved");
      expect(validId.body).toContain(
        `<a class="btn btn-primary" href="/dashboard/incidents/${incidentId}">Back to the incident</a>`,
      );
      const invalidId = await postForm(app, "/dashboard/incidents/not-a-uuid/transitions", "");
      expect(invalidId.body).toContain(
        '<a class="btn btn-primary" href="/dashboard/incidents">Back to incidents</a>',
      );

      // Only URL-encoded forms are parsed here: JSON and text bodies answer 415.
      for (const [contentType, payload] of [
        ["application/json", '{"expectedState":"open","state":"resolved"}'],
        ["text/plain", "expectedState=open&state=resolved"],
        ["multipart/form-data; boundary=x", "--x--"],
      ] as const) {
        const response = await postForm(app, transitionsPath, payload, contentType);
        expect(response.statusCode, contentType).toBe(415);
      }
      expect(service.transitions).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("answers a conflict or a hidden incident with the JSON route's status and a page that says why", async () => {
    for (const [result, status, message] of [
      [
        new IncidentTransitionConflictError(),
        409,
        "This incident is no longer in the state that its page showed",
      ],
      [undefined, 404, "This incident was not found."],
    ] as const) {
      const service = new RecordingService(result);
      const app = createDashboardApp(new RecordingRepository(), principalId, true, service);

      try {
        const response = await postForm(app, transitionsPath, "expectedState=open&state=resolved");

        expect(response.statusCode, message).toBe(status);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.headers["x-frame-options"]).toBe("DENY");
        expect(response.body).toContain(message);
        if (status === 404) {
          // An incident that is not visible gets no link to its page.
          expect(response.body).not.toContain(incidentId);
        } else {
          expect(response.body).toContain(
            `<a class="btn btn-primary" href="/dashboard/incidents/${incidentId}">Back to the incident</a>`,
          );
        }
        expect(service.transitions).toHaveLength(1);
      } finally {
        await app.close();
      }
    }
  });

  it("denies unauthenticated and non-member form posts before transitioning", async () => {
    const service = new RecordingService(incident);
    const repository = new RecordingRepository();
    const anonymous = createDashboardApp(repository, undefined, true, service);
    const nonMember = createDashboardApp(repository, principalId, false, service);

    try {
      const payload = "expectedState=open&state=resolved";
      expect((await postForm(anonymous, transitionsPath, payload)).statusCode).toBe(401);
      expect((await postForm(nonMember, transitionsPath, payload)).statusCode).toBe(403);
      expect(service.transitions).toHaveLength(0);
    } finally {
      await Promise.all([anonymous.close(), nonMember.close()]);
    }
  });
});
