import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import {
  createApp,
  type ControlPlaneDependencies,
  type DevicePresenceReadRepository,
  type IncidentReadRepository,
} from "../../src/app.js";
import { type ConsoleViewer, createConsoleViewer } from "../../src/console/layout.js";
import { narrowToOrganization } from "../../src/console/organization-filter.js";
import { defaultConsolePreferences } from "../../src/console/preferences.js";
import { CONSOLE_CONTENT_SECURITY_POLICY } from "../../src/console/reply.js";
import type { DevicePresence, NamedDevice } from "../../src/device-presence/repository.js";
import {
  DEVICE_PAGE_INCIDENTS,
  DEVICE_PAGE_JOBS,
  renderDeviceDashboard as renderListPage,
  renderDeviceDetailDashboard as renderDevicePage,
  type DevicePageActions,
} from "../../src/device-status-dashboard/render.js";
import type { UnresolvedIncidents, NamedIncident } from "../../src/incidents/repository.js";
import type { ReadableOrganization } from "../../src/organization-membership/readable-organizations.js";
import type {
  NamedRemoteJob,
  RemoteJob,
  RemoteJobStore,
} from "../../src/remote-jobs/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { MembershipDatabase } from "./support.js";

const principalId = "11111111-1111-4111-8111-111111111111";
const deviceId = "22222222-2222-4222-8222-222222222222";
const organizationId = "44444444-4444-4444-8444-444444444444";
const otherId = "99999999-9999-4999-8999-999999999999";
const acme: ReadableOrganization = { id: organizationId, name: "Acme Field Services" };
const borealis: ReadableOrganization = {
  id: "55555555-5555-4555-8555-555555555555",
  name: "Borealis Maintenance",
};
const viewer: ConsoleViewer = createConsoleViewer(
  "Morgan Mixed",
  defaultConsolePreferences,
  new Date("2026-08-05T12:00:00.000Z"),
);

const onlinePresence: DevicePresence = {
  assetId: "33333333-3333-4333-8333-333333333333",
  deviceId,
  evaluatedAt: new Date("2026-08-05T12:00:00.000Z"),
  lastHeartbeatReceivedAt: new Date("2026-08-05T11:59:00.000Z"),
  organizationId,
  status: "online",
  statusReason: null,
};

// Every name holds markup, so each test also shows that names are escaped.
const device: NamedDevice = {
  bindingId: "66666666-6666-4666-8666-666666666666",
  health: { receivedAt: new Date("2026-08-05T11:58:00.000Z"), serviceState: "unhealthy" },
  names: {
    asset: "Cold <storage> unit",
    organization: "Acme <Field> Services",
    site: "Madrid & warehouse",
  },
  presence: onlinePresence,
};

const neverSeen: NamedDevice = {
  ...device,
  health: null,
  names: { ...device.names, asset: "Filtration skid gateway", site: null },
  presence: {
    ...onlinePresence,
    deviceId: "77777777-7777-4777-8777-777777777777",
    lastHeartbeatReceivedAt: null,
    status: "unknown",
  },
};

const incident: NamedIncident = {
  incident: {
    assetId: onlinePresence.assetId,
    createdAt: new Date("2026-08-05T11:00:00.000Z"),
    createdByUserId: principalId,
    deviceAssetBindingId: device.bindingId,
    deviceId,
    id: "88888888-8888-4888-8888-888888888888",
    organizationId,
    state: "open",
    summary: "The display is <blank> & the alarm sounds",
    updatedAt: new Date("2026-08-05T11:30:00.000Z"),
  },
  names: {
    asset: device.names.asset,
    createdBy: "Oscar <Operator>",
    devicePage: true,
    organization: device.names.organization,
    site: device.names.site,
  },
};

const remoteJob: RemoteJob = {
  approvalRequired: false,
  assetId: onlinePresence.assetId,
  claimedAt: null,
  completedAt: null,
  correlationId: "abababab-abab-4bab-8bab-abababababab",
  createdAt: new Date("2026-08-05T11:45:00.000Z"),
  createdByUserId: principalId,
  createdWithRole: "operator",
  deviceAssetBindingId: device.bindingId,
  deviceId,
  executionStartedAt: null,
  expired: false,
  expiresAt: new Date("2026-08-05T13:45:00.000Z"),
  id: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
  organizationId,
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
  runbookVersion: 2,
  state: "eligible",
  updatedAt: new Date("2026-08-05T11:45:00.000Z"),
};

const namedJob: NamedRemoteJob = {
  job: remoteJob,
  names: {
    asset: device.names.asset,
    createdBy: "Oscar <Operator>",
    devicePage: true,
    organization: device.names.organization,
    resolvedBy: null,
    reviewedBy: null,
    revokedBy: null,
    runbookTitle: "Collect <diagnostics>",
    site: device.names.site,
  },
};

function listPage(
  devices: readonly NamedDevice[],
  organizations: readonly ReadableOrganization[] = [acme],
  selected?: ReadableOrganization,
): string {
  return renderListPage(
    viewer,
    narrowToOrganization(
      devices,
      (entry) => entry.presence.organizationId,
      organizations,
      selected,
    ),
  ).toString();
}

function devicePage(
  shown: NamedDevice,
  incidents: UnresolvedIncidents = { incidents: [incident], unresolved: 1 },
  jobs: readonly NamedRemoteJob[] = [namedJob],
  actions: DevicePageActions = { recordIncident: true, requestMaintenance: true },
): string {
  return renderDevicePage(viewer, { actions, device: shown, incidents, jobs }).toString();
}

class RecordingDeviceRepository implements DevicePresenceReadRepository {
  readonly calls: string[] = [];

  list(): Promise<DevicePresence[]> {
    return Promise.reject(new Error("the console read the JSON presence list"));
  }

  findByDeviceId(): Promise<undefined> {
    return Promise.reject(new Error("the console read the JSON presence"));
  }

  listViewerOrganizations(scope: AuthorizationScope): Promise<ReadableOrganization[]> {
    this.calls.push(`organizations:${scope.allowedRoles.join("+")}`);
    return Promise.resolve([acme, borealis]);
  }

  listWithNames(
    presenceScope: AuthorizationScope,
    healthScope: AuthorizationScope,
  ): Promise<NamedDevice[]> {
    this.calls.push(`list:${presenceScope.principalId}:${healthScope.principalId}`);
    return Promise.resolve([device]);
  }

  findWithNames(
    presenceScope: AuthorizationScope,
    healthScope: AuthorizationScope,
    id: string,
  ): Promise<NamedDevice | undefined> {
    this.calls.push(`device:${presenceScope.principalId}:${healthScope.principalId}:${id}`);
    return Promise.resolve(id === deviceId ? device : undefined);
  }
}

function recordingReaders(calls: string[]) {
  const incidents: IncidentReadRepository = {
    findById: () => Promise.reject(new Error("the device page read an incident")),
    findWithNames: () => Promise.reject(new Error("the device page read an incident")),
    list: () => Promise.reject(new Error("the device page read the incident list")),
    listUnresolved: () => Promise.reject(new Error("the device page read the overview")),
    listUnresolvedForDevice: (scope, id, limit) => {
      calls.push(`incidents:${scope.principalId}:${id}:${String(limit)}`);
      return Promise.resolve({ incidents: [incident], unresolved: 1 });
    },
    listViewerOrganizations: () => Promise.reject(new Error("the device page read organizations")),
    listWithNames: () => Promise.reject(new Error("the device page read the incident list")),
  };
  const remoteJobs = {
    listRecentForDevice: (scope: AuthorizationScope, id: string, limit: number) => {
      calls.push(`jobs:${scope.principalId}:${id}:${String(limit)}`);
      return Promise.resolve([namedJob]);
    },
  } as unknown as RemoteJobStore;
  return { incidents, remoteJobs };
}

function createDeviceApp(
  repository: DevicePresenceReadRepository,
  options: {
    readonly actions?: string[];
    readonly calls?: string[];
    readonly hasMembership?: boolean;
    readonly principal?: string | undefined;
    readonly withPageReaders?: boolean;
  } = {},
): FastifyInstance {
  const membershipPolicy = createMembershipAuthorizationPolicy(
    new MembershipDatabase(options.hasMembership ?? true),
  );
  const readers = recordingReaders(options.calls ?? []);

  return createApp({
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: {
      authorize(principal, action) {
        options.actions?.push(action);
        return membershipPolicy.authorize(principal, action);
      },
    },
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    devicePresenceRepository: repository,
    ...(options.withPageReaders === false
      ? {}
      : { incidentRepository: readers.incidents, remoteJobRepository: readers.remoteJobs }),
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => ("principal" in options ? options.principal : principalId),
  });
}

describe("device dashboard", () => {
  it("renders the list with names, presence, health and escaped values", () => {
    const page = listPage([device, neverSeen]);

    expect(page).toContain("<!doctype html>");
    expect(page).toContain("<title>Devices · RemoteOps</title>");
    expect(page).toContain("<h1>Devices</h1>");
    expect(page).toContain(
      `<a href="/dashboard/devices/${deviceId}">Cold &lt;storage&gt; unit</a><span class="sub">Madrid &amp; warehouse</span>`,
    );
    expect(page).toContain('<span class="badge tone-ok">Online</span>');
    expect(page).toContain('<span class="badge tone-bad">Unhealthy</span>');
    expect(page).toContain('datetime="2026-08-05T11:59:00.000Z"');
    // A device that has never reported.
    expect(page).toContain('<span class="badge tone-neutral">Unknown</span>');
    expect(page).toContain('<span class="badge tone-neutral">No report</span>');
    expect(page).toContain('<span class="muted">Never</span>');
    // One organization: no filter, and no organization column.
    expect(page).not.toContain('aria-label="Organization"');
    expect(page).not.toContain("Acme &lt;Field&gt; Services");
    expect(page).not.toContain("Cold <storage> unit");
    // Identifiers stay off the list, except in the links.
    expect(page).not.toContain(`>${deviceId}<`);
    expect(page).not.toContain(onlinePresence.assetId);
    expect(listPage([])).toContain("No devices yet.");
  });

  it("offers the organization filter to members of several organizations", () => {
    const all = listPage([device], [acme, borealis]);

    expect(all).toContain(
      '<a href="/dashboard/devices" aria-current="page">All organizations <span class="n">1</span></a>',
    );
    expect(all).toContain(
      `<a href="/dashboard/devices?organization=${organizationId}">Acme Field Services <span class="n">1</span></a>`,
    );
    expect(all).toContain(
      `<a href="/dashboard/devices?organization=${borealis.id}">Borealis Maintenance <span class="n">0</span></a>`,
    );
    expect(all).toContain('<th scope="col">Organization</th>');
    expect(all).toContain("Acme &lt;Field&gt; Services");

    const narrowed = listPage([device], [acme, borealis], borealis);
    expect(narrowed).toContain("No devices in Borealis Maintenance.");
    expect(narrowed).toContain("<title>Devices in Borealis Maintenance · RemoteOps</title>");
  });

  it("renders a device's page with its presence, health, incidents, jobs and identifiers", () => {
    const page = devicePage(device);

    expect(page).toContain("<title>Cold &lt;storage&gt; unit · RemoteOps</title>");
    expect(page).toContain(
      '<li><a href="/dashboard/devices">Devices</a></li><li><span aria-current="page">Cold &lt;storage&gt; unit</span></li>',
    );
    expect(page).toContain("<h1>Cold &lt;storage&gt; unit</h1>");
    expect(page).toContain(
      '<p class="meta"><span>Madrid &amp; warehouse</span><span>Acme &lt;Field&gt; Services</span></p>',
    );
    // ADR-008: it leads to requesting maintenance and to recording an
    // incident, each on a page of its own.
    expect(page).toContain(
      `</p></div><div class="actions"><a class="btn btn-primary" href="/dashboard/devices/${deviceId}/request-maintenance">Request maintenance</a><a class="btn btn-secondary" href="/dashboard/devices/${deviceId}/record-incident">Record incident</a></div></div>`,
    );
    expect(page).toContain(
      '<span class="badge tone-ok">Online</span><span class="badge tone-bad">Unhealthy</span><span class="meaning">An authenticated heartbeat in the last 5 minutes.</span>',
    );
    expect(page).toContain(
      '<dt>Last health snapshot</dt><dd><time datetime="2026-08-05T11:58:00.000Z"',
    );
    // The asset's unresolved incidents, without the asset's own column.
    expect(page).toContain('<span class="count">1 unresolved</span>');
    expect(page).toContain('<a href="/dashboard/incidents">All incidents</a>');
    expect(page).toContain(
      `<a class="clamp" href="/dashboard/incidents/${incident.incident.id}">The display is &lt;blank&gt; &amp; the alarm sounds</a>`,
    );
    expect(page).not.toContain('<th scope="col">Asset</th>');
    // The device's jobs, named by runbook and version.
    expect(page).toContain('<a href="/dashboard/remote-jobs">All remote jobs</a>');
    expect(page).toContain(
      `<a href="/dashboard/remote-jobs/${remoteJob.id}">Collect &lt;diagnostics&gt;</a><span class="sub">Version 2</span>`,
    );
    expect(page).toContain('<span class="badge tone-info">Ready</span>');
    expect(page).toContain("Oscar &lt;Operator&gt;");
    // Identifiers, collapsed at the end.
    expect(page).toContain('<details class="ids"><summary>Identifiers</summary>');
    expect(page).toContain(`<dt>Device-asset binding</dt><dd>${device.bindingId}</dd>`);
    // The page itself has no form: the forms are on their own pages.
    expect(page.match(/<form\b[^>]*>/g)).toEqual(['<form method="post" action="/auth/logout">']);
    expect(page).not.toMatch(/<(?:input|script|select|textarea)\b/i);
  });

  it("leads only to the forms that the console serves", () => {
    const page = (actions: DevicePageActions) => devicePage(device, undefined, undefined, actions);

    const neither = page({ recordIncident: false, requestMaintenance: false });
    expect(neither).toContain(
      '<div class="head"><div class="head-title"><h1>Cold &lt;storage&gt; unit</h1>',
    );
    expect(neither).not.toContain("head-row");
    expect(neither).not.toContain("record-incident");
    expect(neither).not.toContain("request-maintenance");

    const incidentsOnly = page({ recordIncident: true, requestMaintenance: false });
    expect(incidentsOnly).toContain("/record-incident");
    expect(incidentsOnly).not.toContain("request-maintenance");

    const maintenanceOnly = page({ recordIncident: false, requestMaintenance: true });
    expect(maintenanceOnly).toContain("/request-maintenance");
    expect(maintenanceOnly).not.toContain("record-incident");
  });

  it("says what each presence means", () => {
    const meaning = (shown: NamedDevice) =>
      /<span class="meaning">([^<]*)<\/span>/.exec(devicePage(shown))?.[1];

    expect(meaning({ ...device, presence: { ...onlinePresence, status: "offline" } })).toBe(
      "No heartbeat in the last 5 minutes, so its health may be out of date.",
    );
    expect(meaning(neverSeen)).toBe(
      "No heartbeat yet: the device has not reported since it was registered.",
    );
    expect(
      meaning({
        ...device,
        presence: { ...onlinePresence, status: "unknown", statusReason: "control-plane-started" },
      }),
    ).toContain("the control plane started in that time");
    expect(
      meaning({
        ...device,
        presence: {
          ...onlinePresence,
          status: "unknown",
          statusReason: "control-plane-refused-traffic",
        },
      }),
    ).toContain("the control plane refused device traffic in that time");

    const never = devicePage(neverSeen, { incidents: [], unresolved: 0 }, []);
    expect(never).toContain("<dt>Last authenticated heartbeat</dt><dd>Never</dd>");
    expect(never).toContain(
      '<dt>Last health snapshot</dt><dd>None<span class="sub">The device has not sent a health snapshot.</span></dd>',
    );
    expect(never).toContain("<dt>Site</dt><dd>No site</dd>");
    expect(never).toContain('<span class="count">0 unresolved</span>');
    expect(never).toContain("No unresolved incidents on this device.");
    expect(never).toContain("No remote jobs on this device yet.");
  });

  it("says how many unresolved incidents it does not show", () => {
    const page = devicePage(device, { incidents: [incident], unresolved: 12 });

    expect(page).toContain('<span class="count">12 unresolved</span>');
    expect(page).toContain('<p class="muted">The 1 most recently changed of 12.</p>');
    expect(devicePage(device)).not.toContain("most recently changed of");
  });

  it("serves the list with the presence and health actions and console headers", async () => {
    const repository = new RecordingDeviceRepository();
    const actions: string[] = [];
    const app = createDeviceApp(repository, { actions });

    try {
      const response = await app.inject({ method: "GET", url: "/dashboard/devices" });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["x-frame-options"]).toBe("DENY");
      expect(response.headers["referrer-policy"]).toBe("same-origin");
      expect(response.body).toContain("Cold &lt;storage&gt; unit");
      expect(actions).toEqual(["device-presence:read", "device-health:read"]);
      expect(repository.calls).toEqual([
        "organizations:administrator+operator",
        `list:${principalId}:${principalId}`,
      ]);
    } finally {
      await app.close();
    }
  });

  it("narrows the list to one of the viewer's organizations, and answers 404 for another", async () => {
    const repository = new RecordingDeviceRepository();
    const app = createDeviceApp(repository);

    try {
      const narrowed = await app.inject({
        method: "GET",
        url: `/dashboard/devices?organization=${borealis.id}`,
      });
      expect(narrowed.statusCode).toBe(200);
      expect(narrowed.body).toContain("No devices in Borealis Maintenance.");
      expect(narrowed.body).not.toContain("Cold &lt;storage&gt; unit");

      repository.calls.length = 0;
      const foreign = await app.inject({
        method: "GET",
        url: `/dashboard/devices?organization=${otherId}`,
      });
      expect(foreign.statusCode).toBe(404);
      expect(foreign.body).not.toContain("Cold &lt;storage&gt; unit");
      // The filter is checked before any device is read.
      expect(repository.calls).toEqual(["organizations:administrator+operator"]);
    } finally {
      await app.close();
    }
  });

  it("serves a device's page with each read under its own action", async () => {
    const repository = new RecordingDeviceRepository();
    const actions: string[] = [];
    const calls: string[] = [];
    const app = createDeviceApp(repository, { actions, calls });

    try {
      const response = await app.inject({ method: "GET", url: `/dashboard/devices/${deviceId}` });

      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      expect(response.body).toContain("<h1>Cold &lt;storage&gt; unit</h1>");
      expect(actions).toEqual([
        "device-presence:read",
        "device-health:read",
        "incident:read",
        "remote-job:read",
      ]);
      expect(repository.calls).toEqual([`device:${principalId}:${principalId}:${deviceId}`]);
      expect([...calls].sort()).toEqual([
        `incidents:${principalId}:${deviceId}:${String(DEVICE_PAGE_INCIDENTS)}`,
        `jobs:${principalId}:${deviceId}:${String(DEVICE_PAGE_JOBS)}`,
      ]);
    } finally {
      await app.close();
    }
  });

  it("answers 404 for a device it cannot see, and reads nothing else", async () => {
    const repository = new RecordingDeviceRepository();
    const calls: string[] = [];
    const app = createDeviceApp(repository, { calls });

    try {
      const response = await app.inject({ method: "GET", url: `/dashboard/devices/${otherId}` });

      expect(response.statusCode).toBe(404);
      expect(response.body).toContain(
        '<a class="btn btn-primary" href="/dashboard/devices">Devices</a>',
      );
      expect(repository.calls).toEqual([`device:${principalId}:${principalId}:${otherId}`]);
      expect(calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("rejects malformed requests before reading", async () => {
    const repository = new RecordingDeviceRepository();
    const calls: string[] = [];
    const app = createDeviceApp(repository, { calls });

    try {
      for (const url of [
        `/dashboard/devices?organizationId=${organizationId}`,
        "/dashboard/devices?organization=acme",
        `/dashboard/devices?organization=${organizationId}&organization=${borealis.id}`,
        `/dashboard/devices?organization=${organizationId}&status=offline`,
        "/dashboard/devices/not-a-uuid",
        `/dashboard/devices/${deviceId}?organization=${organizationId}`,
      ]) {
        const response = await app.inject({ method: "GET", url });
        expect(response.statusCode, url).toBe(400);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.body).toContain("<h1>The request was not valid</h1>");
      }
      expect(repository.calls).toEqual([]);
      expect(calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("denies unauthenticated and non-member requests before reading", async () => {
    const repository = new RecordingDeviceRepository();
    const calls: string[] = [];
    const anonymous = createDeviceApp(repository, { calls, principal: undefined });
    const nonMember = createDeviceApp(repository, { calls, hasMembership: false });

    try {
      for (const url of ["/dashboard/devices", `/dashboard/devices/${deviceId}`]) {
        const unauthenticated = await anonymous.inject({ method: "GET", url });
        expect(unauthenticated.statusCode, url).toBe(401);
        expect(unauthenticated.body).toContain('<a class="btn btn-primary" href="/auth/login">');
        const forbidden = await nonMember.inject({ method: "GET", url });
        expect(forbidden.statusCode, url).toBe(403);
        expect(forbidden.body).toContain("<h1>You do not have access</h1>");
        expect(forbidden.body).not.toContain("Cold &lt;storage&gt; unit");
      }
      expect(repository.calls).toEqual([]);
      expect(calls).toEqual([]);
    } finally {
      await Promise.all([anonymous.close(), nonMember.close()]);
    }
  });

  it("serves no device page without the incident and job reads", async () => {
    const app = createDeviceApp(new RecordingDeviceRepository(), { withPageReaders: false });

    try {
      const page = await app.inject({ method: "GET", url: `/dashboard/devices/${deviceId}` });
      expect(page.statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/dashboard/devices" })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("sanitizes an unexpected repository failure", async () => {
    const sensitiveFailure = "database credentials leaked in dashboard failure";
    const repository = new RecordingDeviceRepository();
    repository.listWithNames = () => Promise.reject(new Error(sensitiveFailure));
    const app = createDeviceApp(repository);

    try {
      const response = await app.inject({ method: "GET", url: "/dashboard/devices" });

      expect(response.statusCode).toBe(500);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.body).toContain("<h1>Something went wrong</h1>");
      expect(response.body).not.toContain(sensitiveFailure);
    } finally {
      await app.close();
    }
  });
});
