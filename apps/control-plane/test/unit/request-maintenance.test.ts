import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import {
  createApp,
  type ControlPlaneDependencies,
  type DevicePresenceReadRepository,
} from "../../src/app.js";
import { type ConsoleViewer, createConsoleViewer } from "../../src/console/layout.js";
import { CONSOLE_CONTENT_SECURITY_POLICY } from "../../src/console/reply.js";
import type { DevicePresence, NamedDevice } from "../../src/device-presence/repository.js";
import {
  renderRequestMaintenancePage,
  type RequestMaintenanceForm,
} from "../../src/remote-job-dashboard/request-page.js";
import type {
  RemoteJob,
  RemoteJobCreation,
  RemoteJobStore,
  RequestRemoteJobInput,
} from "../../src/remote-jobs/repository.js";
import type { RunbookCatalogEntry, RunbookCatalogReader } from "../../src/runbooks/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { formBody, MembershipDatabase, postForm, requestIdOf } from "./support.js";

// ADR-008: requesting maintenance from a device's page.

const principalId = "11111111-1111-4111-8111-111111111111";
const deviceId = "22222222-2222-4222-8222-222222222222";
const assetId = "33333333-3333-4333-8333-333333333333";
const organizationId = "44444444-4444-4444-8444-444444444444";
const diagnosticsId = "55555555-5555-4555-8555-55555555555a";
const restartId = "66666666-6666-4666-8666-66666666666b";
const requestId = "77777777-7777-4777-8777-77777777777c";
const otherId = "99999999-9999-4999-8999-99999999999d";
const formPath = `/dashboard/devices/${deviceId}/request-maintenance`;
const viewer: ConsoleViewer = createConsoleViewer(
  "Morgan Mixed",
  { theme: undefined, timeZone: "Europe/Madrid" },
  new Date("2026-12-05T15:40:00.000Z"),
);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const presence: DevicePresence = {
  assetId,
  deviceId,
  evaluatedAt: new Date("2026-12-05T15:40:00.000Z"),
  lastHeartbeatReceivedAt: new Date("2026-12-05T15:39:00.000Z"),
  organizationId,
  status: "online",
  statusReason: null,
};

// Every name holds markup, so each test also shows that names are escaped.
const device: NamedDevice = {
  bindingId: "88888888-8888-4888-8888-888888888888",
  health: { receivedAt: new Date("2026-12-05T15:38:00.000Z"), serviceState: "degraded" },
  names: {
    asset: "Boiler <room> controller",
    organization: "Acme <Field> Services",
    site: "Barcelona & depot",
  },
  presence,
};

const diagnostics: RunbookCatalogEntry = {
  approvalRequired: false,
  eligibility: { state: "active" },
  inputContract: { key: "no-input", revision: 1 },
  operation: { key: "collect-diagnostics", revision: 1 },
  publishedAt: "2026-08-24T12:00:00.000Z",
  resultContract: { key: "diagnostics", revision: 1 },
  runbookId: diagnosticsId,
  runbookKey: "collect-diagnostics",
  schemaVersion: 1,
  summary: "Reports the <service> state & changes nothing.",
  title: "Collect <diagnostics>",
  version: 2,
};
const withdrawnDiagnostics: RunbookCatalogEntry = {
  ...diagnostics,
  eligibility: {
    reason: "Replaced by version 2",
    state: "withdrawn",
    withdrawnAt: "2026-08-25T12:00:00.000Z",
  },
  title: "Collect diagnostics, the first version",
  version: 1,
};
const restart: RunbookCatalogEntry = {
  ...diagnostics,
  approvalRequired: true,
  runbookId: restartId,
  runbookKey: "restart-service",
  summary: "Restarts the managed service.",
  title: "Restart service",
  version: 1,
};

const created: RemoteJob = {
  approvalRequired: false,
  assetId,
  claimedAt: null,
  completedAt: null,
  correlationId: "abababab-abab-4bab-8bab-abababababab",
  createdAt: new Date("2026-12-05T15:40:00.000Z"),
  createdByUserId: principalId,
  createdWithRole: "operator",
  deviceAssetBindingId: device.bindingId,
  deviceId,
  executionStartedAt: null,
  expired: false,
  expiresAt: new Date("2026-12-05T19:40:00.000Z"),
  id: requestId,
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
  runbookId: diagnosticsId,
  runbookVersion: 2,
  state: "eligible",
  updatedAt: new Date("2026-12-05T15:40:00.000Z"),
};

/** What the form reads and calls, in order. */
class RecordingStores {
  readonly calls: string[] = [];
  readonly requests: Array<{
    readonly input: RequestRemoteJobInput;
    readonly principalId: string;
    readonly requestId: string;
  }> = [];

  constructor(
    private readonly options: {
      readonly catalogue?: readonly RunbookCatalogEntry[];
      readonly creation?: RemoteJobCreation;
      readonly device?: NamedDevice;
    } = {},
  ) {}

  readonly devices: DevicePresenceReadRepository = {
    findByDeviceId: () => Promise.reject(new Error("the form read the JSON presence")),
    findWithNames: (presenceScope, healthScope, id) => {
      this.calls.push(`device:${presenceScope.principalId}:${healthScope.principalId}:${id}`);
      return Promise.resolve(id === deviceId ? (this.options.device ?? device) : undefined);
    },
    list: () => Promise.reject(new Error("the form read the JSON presence list")),
    listViewerOrganizations: () => Promise.reject(new Error("the form read the device list")),
    listWithNames: () => Promise.reject(new Error("the form read the device list")),
  };

  readonly remoteJobs = {
    create: () => Promise.reject(new Error("the form requested without its request identifier")),
    createOnce: (scope: AuthorizationScope, input: RequestRemoteJobInput, id: string) => {
      this.calls.push("create");
      this.requests.push({ input, principalId: scope.principalId, requestId: id });
      return Promise.resolve(this.options.creation ?? { job: created, outcome: "created" });
    },
  } as unknown as RemoteJobStore;

  readonly runbooks: RunbookCatalogReader = {
    findExact: () => Promise.reject(new Error("the form read one version")),
    listActive: () => Promise.reject(new Error("the form read the JSON catalogue")),
    listCatalogue: (scope) => {
      this.calls.push(`catalogue:${scope.principalId}`);
      return Promise.resolve(
        this.options.catalogue ?? [diagnostics, withdrawnDiagnostics, restart],
      );
    },
  };
}

function createRequestApp(
  stores: RecordingStores,
  options: {
    readonly actions?: string[];
    readonly hasMembership?: boolean;
    readonly principal?: string | undefined;
  } = {},
): FastifyInstance {
  const membershipPolicy = createMembershipAuthorizationPolicy(
    new MembershipDatabase(options.hasMembership ?? true),
  );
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
    devicePresenceRepository: stores.devices,
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    remoteJobRepository: stores.remoteJobs,
    runbookRepository: stores.runbooks,
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => ("principal" in options ? options.principal : principalId),
  });
}

const validForm = { assetId, expiry: "PT4H", requestId, runbook: `${diagnosticsId}:2` };

/** The values that a rendered form shows checked. */
function checkedOf(page: string): readonly string[] {
  return [...page.matchAll(/value="([^"]*)" checked/g)].map((match) => match[1] ?? "");
}

function renderForm(overrides: Partial<RequestMaintenanceForm> = {}): string {
  return renderRequestMaintenancePage(viewer, {
    device,
    errors: {},
    expiry: "PT4H",
    requestId,
    runbook: undefined,
    versions: [diagnostics, restart],
    ...overrides,
  }).toString();
}

describe("requesting maintenance from a device's page (ADR-008)", () => {
  it("renders the form with the device's context, the versions and the expiry", () => {
    const page = renderForm();

    expect(page).toContain(
      "<title>Request maintenance on Boiler &lt;room&gt; controller · RemoteOps</title>",
    );
    expect(page).toContain(
      `<li><a href="/dashboard/devices">Devices</a></li><li><a href="/dashboard/devices/${deviceId}">Boiler &lt;room&gt; controller</a></li><li><span aria-current="page">Request maintenance</span></li>`,
    );
    expect(page).toContain(
      `<div class="head"><h1>Request maintenance</h1><p class="context">on <a href="/dashboard/devices/${deviceId}">Boiler &lt;room&gt; controller</a><span class="badge tone-ok">Online</span><span class="badge tone-warn">Degraded</span></p><p class="meta"><span>Barcelona &amp; depot</span><span>Acme &lt;Field&gt; Services</span></p></div>`,
    );
    expect(page).toContain(
      `<form method="post" action="${formPath}" class="section" autocomplete="off"><div class="form-grid"><input type="hidden" name="requestId" value="${requestId}"><input type="hidden" name="assetId" value="${assetId}">`,
    );
    // Each version by its title, with what it does and whether it needs approval.
    expect(page).toContain(
      `<input type="radio" id="runbook-1" name="runbook" value="${diagnosticsId}:2" required><span class="choice-text"><span class="choice-title">Collect &lt;diagnostics&gt;</span><span class="choice-body">Reports the &lt;service&gt; state &amp; changes nothing.</span><span class="choice-body">Version 2. No approval needed.</span></span>`,
    );
    expect(page).toContain(
      `<input type="radio" id="runbook-2" name="runbook" value="${restartId}:1" required><span class="choice-text"><span class="choice-title">Restart service</span><span class="choice-body">Restarts the managed service.</span><span class="choice-body">Version 1. Needs approval by another administrator.</span></span>`,
    );
    // The expiry as a duration, 4 hours unless the person chooses, each with
    // the time it means in the viewer's time zone.
    for (const [value, title, datetime, until] of [
      ["PT1H", "1 hour", "2026-12-05T16:40:00.000Z", "17:40 CET"],
      ["PT4H", "4 hours", "2026-12-05T19:40:00.000Z", "20:40 CET"],
      ["PT8H", "8 hours", "2026-12-05T23:40:00.000Z", "00:40 CET, 6 Dec"],
      ["PT24H", "24 hours (the longest)", "2026-12-06T15:40:00.000Z", "16:40 CET, 6 Dec"],
    ] as const) {
      expect(page).toContain(
        `name="expiry" value="${value}"${value === "PT4H" ? " checked" : ""} required><span class="choice-text"><span class="choice-title">${title}</span><span class="choice-body">Until <time datetime="${datetime}">${until}</time></span></span>`,
      );
    }
    expect(checkedOf(page)).toEqual(["PT4H"]);
    expect(page).toContain(
      "<li>The job is created in Acme &lt;Field&gt; Services, with you as the requester.</li><li>If the runbook needs approval, the job waits until another administrator of Acme &lt;Field&gt; Services approves it.</li><li>Otherwise the device runs it the next time it polls. Once it starts, it cannot be revoked.</li>",
    );
    expect(page).toContain(
      `<div class="actions"><button class="btn btn-primary" type="submit">Request maintenance</button><a class="btn btn-secondary" href="/dashboard/devices/${deviceId}">Cancel</a></div>`,
    );
    expect(page).not.toContain("There is a problem");
    expect(page).not.toContain("is-invalid");
    expect(page).not.toMatch(/<(?:script|textarea|select)\b/i);
  });

  it("comes back with each problem linked to its group, and with the choices", () => {
    const page = renderForm({
      errors: { expiry: "Choose an expiry.", runbook: "Choose a runbook." },
      expiry: undefined,
    });

    expect(page).toContain("<title>Error: Request maintenance on Boiler &lt;room&gt; controller");
    expect(page).toContain(
      '</div><div class="notice tone-bad"><h2 class="notice-title">There is a problem</h2><ul><li><a href="#runbook-1">Choose a runbook.</a></li><li><a href="#expiry-1">Choose an expiry.</a></li></ul></div><form method="post"',
    );
    expect(page).toContain(
      '<fieldset class="is-invalid" aria-describedby="runbook-hint runbook-error"><legend>Runbook <span class="req">(required)</span></legend>',
    );
    expect(page).toContain('<p class="error-msg" id="runbook-error">Choose a runbook.</p>');
    expect(page).toContain(
      '<fieldset class="is-invalid" aria-describedby="expiry-hint expiry-error"><legend>Expiry</legend>',
    );
    expect(checkedOf(page)).toEqual([]);
    expect(requestIdOf(page)).toBe(requestId);

    const kept = renderForm({ expiry: "PT8H", runbook: `${restartId}:1` });
    expect(checkedOf(kept)).toEqual([`${restartId}:1`, "PT8H"]);
  });

  it("says that no runbook is available in place of the form", () => {
    const page = renderForm({
      errors: { runbook: "That version is no longer available." },
      versions: [],
    });

    expect(page).toContain("<title>Request maintenance on Boiler &lt;room&gt; controller");
    expect(page).toContain(
      "<strong>No runbook is available.</strong><span>Only runbooks from the platform catalogue can run, and it has none available now.</span>",
    );
    expect(page).toContain(
      `<a class="btn btn-secondary" href="/dashboard/devices/${deviceId}">Back to the device</a>`,
    );
    // No form, and no link to a choice that is not there.
    expect(page).not.toContain(formPath);
    expect(page).not.toContain("#runbook-1");
  });

  it("serves the available versions under the create action and the form's reads, with a new request identifier each time", async () => {
    const actions: string[] = [];
    const stores = new RecordingStores();
    const app = createRequestApp(stores, { actions });

    try {
      const first = await app.inject({ method: "GET", url: formPath });
      expect(actions).toEqual([
        "remote-job:create",
        "device-presence:read",
        "device-health:read",
        "runbook:read",
      ]);
      expect(stores.calls).toEqual([
        `device:${principalId}:${principalId}:${deviceId}`,
        `catalogue:${principalId}`,
      ]);
      const second = await app.inject({ method: "GET", url: formPath });

      for (const response of [first, second]) {
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
        expect(response.headers["referrer-policy"]).toBe("same-origin");
        expect(response.headers["x-frame-options"]).toBe("DENY");
        // The catalogue's order, without its withdrawn version.
        expect(
          [...response.body.matchAll(/name="runbook" value="([^"]*)"/g)].map((match) => match[1]),
        ).toEqual([`${diagnosticsId}:2`, `${restartId}:1`]);
        expect(response.body).not.toContain("the first version");
        expect(checkedOf(response.body)).toEqual(["PT4H"]);
      }
      const firstId = requestIdOf(first.body);
      expect(firstId).toMatch(uuidPattern);
      expect(requestIdOf(second.body)).toMatch(uuidPattern);
      expect(requestIdOf(second.body)).not.toBe(firstId);
      expect(stores.requests).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("answers 404 for a device it cannot see, and 400 for a malformed request before reading", async () => {
    const stores = new RecordingStores();
    const app = createRequestApp(stores);

    try {
      const hidden = await app.inject({
        method: "GET",
        url: `/dashboard/devices/${otherId}/request-maintenance`,
      });
      expect(hidden.statusCode).toBe(404);
      expect(hidden.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(hidden.body).toContain(
        '<a class="btn btn-primary" href="/dashboard/devices">Devices</a>',
      );
      expect(hidden.body).not.toContain("requestId");
      expect(stores.calls).toEqual([`device:${principalId}:${principalId}:${otherId}`]);

      stores.calls.length = 0;
      for (const url of [
        "/dashboard/devices/not-a-uuid/request-maintenance",
        `${formPath}?runbook=${diagnosticsId}:2`,
      ]) {
        const malformed = await app.inject({ method: "GET", url });
        expect(malformed.statusCode, url).toBe(400);
        expect(malformed.headers["content-type"]).toBe("text/html; charset=utf-8");
      }
      expect(stores.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("denies unauthenticated and non-member requests before reading or creating", async () => {
    const stores = new RecordingStores();
    const anonymous = createRequestApp(stores, { principal: undefined });
    const nonMember = createRequestApp(stores, { hasMembership: false });

    try {
      for (const [app, status] of [
        [anonymous, 401],
        [nonMember, 403],
      ] as const) {
        const page = await app.inject({ method: "GET", url: formPath });
        expect(page.statusCode).toBe(status);
        expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect((await postForm(app, formPath, formBody(validForm))).statusCode).toBe(status);
      }
      expect(stores.calls).toEqual([]);
    } finally {
      await Promise.all([anonymous.close(), nonMember.close()]);
    }
  });

  it("creates the job with the form's request identifier and each duration, then redirects to it", async () => {
    const actions: string[] = [];
    const stores = new RecordingStores();
    const app = createRequestApp(stores, { actions });

    try {
      for (const expiry of ["PT1H", "PT4H", "PT8H", "PT24H"]) {
        const response = await postForm(
          app,
          formPath,
          formBody({
            ...validForm,
            assetId: assetId.toUpperCase(),
            expiry,
            requestId: requestId.toUpperCase(),
          }),
        );
        expect(response.statusCode, expiry).toBe(303);
        expect(response.headers.location).toBe(`/dashboard/remote-jobs/${requestId}`);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.body).toBe("");
      }
      expect(actions.slice(0, 4)).toEqual([
        "remote-job:create",
        "device-presence:read",
        "device-health:read",
        "runbook:read",
      ]);
      // The organization comes from the device, and the identifiers in lower
      // case. The catalogue is read only when the form comes back: the
      // repository checks the version itself.
      expect(stores.requests).toEqual(
        [1, 4, 8, 24].map((lifetimeHours) => ({
          input: {
            assetId,
            deviceId,
            lifetimeHours,
            organizationId,
            runbookId: diagnosticsId,
            runbookVersion: 2,
          },
          principalId,
          requestId,
        })),
      );
      expect(stores.calls.filter((call) => call.startsWith("catalogue"))).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("answers a repeated post with the job that the first one created", async () => {
    const earlier = { ...created, id: otherId, state: "succeeded" } as const;
    const stores = new RecordingStores({ creation: { job: earlier, outcome: "repeated" } });
    const app = createRequestApp(stores);

    try {
      const response = await postForm(app, formPath, formBody(validForm));

      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toBe(`/dashboard/remote-jobs/${otherId}`);
      expect(stores.requests).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("refuses a form that was already used, without the record that has its identifier", async () => {
    const app = createRequestApp(new RecordingStores({ creation: { outcome: "taken" } }));

    try {
      const response = await postForm(app, formPath, formBody(validForm));

      expect(response.statusCode).toBe(409);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      expect(response.body).toContain(
        "This form was already used, so nothing was requested. To request maintenance again, open a new form.",
      );
      expect(response.body).toContain(
        `<li><a href="${formPath}">Request maintenance</a></li><li><span aria-current="page">Action not completed</span></li>`,
      );
      expect(response.body).toContain(
        `<a class="btn btn-primary" href="${formPath}">Open a new form</a>`,
      );
      expect(response.body).not.toContain(requestId);
    } finally {
      await app.close();
    }
  });

  it("brings the form back for a missing or invalid choice, keeping the other, and creates nothing", async () => {
    const stores = new RecordingStores();
    const app = createRequestApp(stores);
    const { expiry, runbook, ...hiddenFields } = validForm;

    try {
      for (const invalid of [
        undefined,
        "",
        "restart",
        diagnosticsId,
        `${diagnosticsId}:`,
        `${diagnosticsId}:0`,
        `${diagnosticsId}:02`,
        `${diagnosticsId}:2.0`,
        `${diagnosticsId}:2147483648`,
        `${diagnosticsId}:2:2`,
        `${diagnosticsId.toUpperCase()}:2`,
        `${diagnosticsId}:2\n`,
        `not-a-uuid:2`,
      ]) {
        const response = await postForm(
          app,
          formPath,
          formBody({
            ...hiddenFields,
            expiry: "PT8H",
            ...(invalid === undefined ? {} : { runbook: invalid }),
          }),
        );
        expect(response.statusCode, invalid).toBe(400);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.body).toContain("<title>Error: Request maintenance on");
        expect(response.body).toContain(
          '<ul><li><a href="#runbook-1">Choose a runbook.</a></li></ul>',
        );
        expect(checkedOf(response.body)).toEqual(["PT8H"]);
        expect(requestIdOf(response.body)).toBe(requestId);
      }
      for (const invalid of [undefined, "", "4", "PT2H", "PT25H", "pt4h"]) {
        const response = await postForm(
          app,
          formPath,
          formBody({
            ...hiddenFields,
            runbook,
            ...(invalid === undefined ? {} : { expiry: invalid }),
          }),
        );
        expect(response.statusCode, invalid).toBe(400);
        expect(response.body).toContain(
          '<ul><li><a href="#expiry-1">Choose an expiry.</a></li></ul>',
        );
        expect(checkedOf(response.body)).toEqual([runbook]);
      }
      const both = await postForm(app, formPath, formBody(hiddenFields));
      expect(both.statusCode).toBe(400);
      expect(both.body).toContain(
        '<ul><li><a href="#runbook-1">Choose a runbook.</a></li><li><a href="#expiry-1">Choose an expiry.</a></li></ul>',
      );
      expect(stores.requests).toEqual([]);

      // With both choices, the form that came back creates the job.
      const corrected = await postForm(
        app,
        formPath,
        formBody({ ...hiddenFields, expiry, runbook }),
      );
      expect(corrected.statusCode).toBe(303);
      expect(stores.requests).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("brings the form back with the current catalogue when the version was withdrawn", async () => {
    const creation = { outcome: "version-unavailable" } as const;
    const stores = new RecordingStores({ creation });
    const app = createRequestApp(stores);
    const empty = createRequestApp(
      new RecordingStores({ catalogue: [withdrawnDiagnostics], creation }),
    );

    try {
      const withdrawn = { ...validForm, expiry: "PT1H", runbook: `${diagnosticsId}:1` };
      const response = await postForm(app, formPath, formBody(withdrawn));

      expect(response.statusCode).toBe(409);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.body).toContain(
        '<ul><li><a href="#runbook-1">That version is no longer available.</a></li></ul>',
      );
      expect(response.body).toContain(
        '<p class="error-msg" id="runbook-error">That version is no longer available.</p>',
      );
      // The withdrawn version is not offered; the expiry and the identifier stay.
      expect(response.body).not.toContain(`value="${diagnosticsId}:1"`);
      expect(response.body).toContain(`value="${diagnosticsId}:2"`);
      expect(checkedOf(response.body)).toEqual(["PT1H"]);
      expect(requestIdOf(response.body)).toBe(requestId);
      // Read after the attempt, so that it is the current one.
      expect(stores.calls).toEqual([
        `device:${principalId}:${principalId}:${deviceId}`,
        "create",
        `catalogue:${principalId}`,
      ]);

      const none = await postForm(empty, formPath, formBody(withdrawn));
      expect(none.statusCode).toBe(409);
      expect(none.body).toContain("<strong>No runbook is available.</strong>");
    } finally {
      await Promise.all([app.close(), empty.close()]);
    }
  });

  it("refuses malformed forms and other content types before reading or creating", async () => {
    const stores = new RecordingStores();
    const app = createRequestApp(stores);
    const { expiry, runbook } = validForm;

    try {
      for (const [url, payload] of [
        [formPath, ""],
        [formPath, formBody({ expiry, requestId, runbook })],
        [formPath, formBody({ assetId, expiry, runbook })],
        [formPath, formBody({ ...validForm, requestId: "not-a-uuid" })],
        [formPath, formBody({ ...validForm, assetId: "not-a-uuid" })],
        [formPath, `${formBody(validForm)}&deviceId=${deviceId}`],
        [formPath, `${formBody(validForm)}&input=reboot`],
        [formPath, `${formBody(validForm)}&runbook=${restartId}:1`],
        [formPath, `${formBody(validForm)}&expiry=PT1H`],
        [`${formPath}?expiry=PT1H`, formBody(validForm)],
        ["/dashboard/devices/not-a-uuid/request-maintenance", formBody(validForm)],
      ] as const) {
        const response = await postForm(app, url, payload);
        expect(response.statusCode, `${url} ${payload}`).toBe(400);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.headers["x-frame-options"]).toBe("DENY");
        expect(response.body).toContain(
          "The form was not valid. Open the form again from the device&#39;s page.",
        );
        expect(response.body.includes("Back to the device")).toBe(!url.includes("not-a-uuid"));
      }

      // Only URL-encoded forms are parsed here: JSON and text bodies answer 415.
      for (const [contentType, payload] of [
        ["application/json", JSON.stringify(validForm)],
        ["text/plain", formBody(validForm)],
        ["multipart/form-data; boundary=x", "--x--"],
      ] as const) {
        const response = await postForm(app, formPath, payload, contentType);
        expect(response.statusCode, contentType).toBe(415);
      }
      expect(stores.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("answers 404 for a device that it cannot see, without creating or naming it", async () => {
    const stores = new RecordingStores();
    const app = createRequestApp(stores);

    try {
      for (const runbook of [validForm.runbook, "restart"]) {
        const response = await postForm(
          app,
          `/dashboard/devices/${otherId}/request-maintenance`,
          formBody({ ...validForm, runbook }),
        );

        expect(response.statusCode, runbook).toBe(404);
        expect(response.body).toContain("This device was not found.");
        expect(response.body).not.toContain(otherId);
        expect(response.body).not.toContain("Boiler &lt;room&gt; controller");
      }
      expect(stores.requests).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("refuses a form whose device has moved to another asset, and requests nothing on the new one", async () => {
    const stores = new RecordingStores({
      creation: { outcome: "not-found" },
      device: {
        ...device,
        names: { ...device.names, asset: "Cold <storage> unit" },
        presence: { ...presence, assetId: otherId },
      },
    });
    const app = createRequestApp(stores);

    try {
      for (const runbook of [validForm.runbook, "restart"]) {
        const response = await postForm(app, formPath, formBody({ ...validForm, runbook }));

        expect(response.statusCode, runbook).toBe(409);
        expect(response.body).toContain(
          "This device has moved to another asset since the form was loaded, so nothing was requested.",
        );
        expect(response.body).toContain(
          `<a class="btn btn-primary" href="/dashboard/devices/${deviceId}">Back to the device</a>`,
        );
      }
      // The repository is asked once, with the asset that the form named, and
      // it found no target: nothing is requested on the device's current asset.
      expect(stores.requests.map(({ input }) => input.assetId)).toEqual([assetId]);
    } finally {
      await app.close();
    }
  });

  it("answers 404 when the repository finds no target on an unmoved device", async () => {
    const app = createRequestApp(new RecordingStores({ creation: { outcome: "not-found" } }));

    try {
      const response = await postForm(app, formPath, formBody(validForm));

      expect(response.statusCode).toBe(404);
      expect(response.body).toContain("This device was not found.");
      expect(response.body).not.toContain("Back to the device");
    } finally {
      await app.close();
    }
  });
});
