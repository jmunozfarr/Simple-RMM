import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import {
  createApp,
  type ControlPlaneDependencies,
  type DevicePresenceReadRepository,
  type IncidentLifecycleService,
} from "../../src/app.js";
import { type ConsoleViewer, createConsoleViewer } from "../../src/console/layout.js";
import { defaultConsolePreferences } from "../../src/console/preferences.js";
import { CONSOLE_CONTENT_SECURITY_POLICY } from "../../src/console/reply.js";
import type { DevicePresence, NamedDevice } from "../../src/device-presence/repository.js";
import {
  backToDevice,
  openNewForm,
  renderDeviceFormRefusal,
} from "../../src/device-status-dashboard/device-form.js";
import { renderRecordIncidentPage } from "../../src/incident-dashboard/record-page.js";
import type {
  CreateIncidentInput,
  IncidentCreation,
  IncidentSummary,
} from "../../src/incidents/service.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { formBody, MembershipDatabase, postForm, requestIdOf } from "./support.js";

// ADR-008: recording an incident from a device's page.

const principalId = "11111111-1111-4111-8111-111111111111";
const deviceId = "22222222-2222-4222-8222-222222222222";
const assetId = "33333333-3333-4333-8333-333333333333";
const organizationId = "44444444-4444-4444-8444-444444444444";
const requestId = "77777777-7777-4777-8777-777777777777";
const otherId = "99999999-9999-4999-8999-999999999999";
const formPath = `/dashboard/devices/${deviceId}/record-incident`;
const viewer: ConsoleViewer = createConsoleViewer(
  "Morgan Mixed",
  defaultConsolePreferences,
  new Date("2026-08-05T12:00:00.000Z"),
);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const presence: DevicePresence = {
  assetId,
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
  presence,
};

const recorded: IncidentSummary = {
  assetId,
  createdAt: new Date("2026-08-05T12:00:00.000Z"),
  createdByUserId: principalId,
  deviceAssetBindingId: device.bindingId,
  deviceId,
  id: requestId,
  organizationId,
  state: "open",
  summary: "The display is blank.",
  updatedAt: new Date("2026-08-05T12:00:00.000Z"),
};

class RecordingDeviceRepository implements DevicePresenceReadRepository {
  readonly calls: string[] = [];

  // The device as the next read finds it.
  constructor(public current: NamedDevice = device) {}

  findWithNames(
    presenceScope: AuthorizationScope,
    healthScope: AuthorizationScope,
    id: string,
  ): Promise<NamedDevice | undefined> {
    this.calls.push(`device:${presenceScope.principalId}:${healthScope.principalId}:${id}`);
    return Promise.resolve(id === deviceId ? this.current : undefined);
  }

  findByDeviceId(): Promise<undefined> {
    return Promise.reject(new Error("the form read the JSON presence"));
  }

  list(): Promise<DevicePresence[]> {
    return Promise.reject(new Error("the form read the JSON presence list"));
  }

  listViewerOrganizations(): Promise<[]> {
    return Promise.reject(new Error("the form read the device list's organizations"));
  }

  listWithNames(): Promise<NamedDevice[]> {
    return Promise.reject(new Error("the form read the device list"));
  }
}

class RecordingService implements IncidentLifecycleService {
  readonly calls: Array<{
    readonly input: CreateIncidentInput;
    readonly principalId: string;
    readonly requestId: string;
  }> = [];

  constructor(
    private readonly result: IncidentCreation = { incident: recorded, outcome: "created" },
  ) {}

  create(): Promise<never> {
    return Promise.reject(new Error("the form recorded without its request identifier"));
  }

  createOnce(
    scope: AuthorizationScope,
    input: CreateIncidentInput,
    id: string,
  ): Promise<IncidentCreation> {
    this.calls.push({ input, principalId: scope.principalId, requestId: id });
    return Promise.resolve(this.result);
  }

  transition(): Promise<never> {
    return Promise.reject(new Error("the form transitioned an incident"));
  }
}

function createRecordingApp(
  options: {
    readonly actions?: string[];
    readonly devices?: RecordingDeviceRepository;
    readonly hasMembership?: boolean;
    readonly principal?: string | undefined;
    readonly service?: RecordingService;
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
    devicePresenceRepository: options.devices ?? new RecordingDeviceRepository(),
    incidentService: options.service ?? new RecordingService(),
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => ("principal" in options ? options.principal : principalId),
  });
}

const validForm = { assetId, requestId, summary: "The display is blank." };

describe("recording an incident from a device's page (ADR-008)", () => {
  it("renders the form with the device's context, its request identifier and its asset", () => {
    const page = renderRecordIncidentPage(viewer, { device, requestId }).toString();

    expect(page).toContain(
      "<title>Record an incident on Cold &lt;storage&gt; unit · RemoteOps</title>",
    );
    expect(page).toContain(
      `<li><a href="/dashboard/devices">Devices</a></li><li><a href="/dashboard/devices/${deviceId}">Cold &lt;storage&gt; unit</a></li><li><span aria-current="page">Record incident</span></li>`,
    );
    expect(page).toContain(
      `<div class="head"><h1>Record an incident</h1><p class="context">on <a href="/dashboard/devices/${deviceId}">Cold &lt;storage&gt; unit</a><span class="badge tone-ok">Online</span><span class="badge tone-bad">Unhealthy</span></p><p class="meta"><span>Madrid &amp; warehouse</span><span>Acme &lt;Field&gt; Services</span></p></div>`,
    );
    expect(page).toContain(
      `<form method="post" action="${formPath}" class="section" autocomplete="off"><div class="form-grid"><input type="hidden" name="requestId" value="${requestId}"><input type="hidden" name="assetId" value="${assetId}">`,
    );
    expect(page).toContain(
      '<label class="label" for="summary">What is happening? <span class="req">(required)</span></label><p class="hint" id="summary-hint">What you see, since when, and its effect on the site. Up to 1,024 characters. Everyone in Acme &lt;Field&gt; Services can read it.</p><textarea id="summary" name="summary" rows="5" maxlength="1024" aria-describedby="summary-hint" required></textarea>',
    );
    expect(page).toContain(
      "<li>The incident opens as Open, on this device's page and on the overview of everyone in Acme &lt;Field&gt; Services.</li><li>Anyone in Acme &lt;Field&gt; Services can acknowledge it and resolve it.</li>",
    );
    expect(page).toContain(
      `<div class="actions"><button class="btn btn-primary" type="submit">Record incident</button><a class="btn btn-secondary" href="/dashboard/devices/${deviceId}">Cancel</a></div>`,
    );
    expect(page).not.toContain("There is a problem");
    expect(page).not.toContain("aria-invalid");
    expect(page).not.toMatch(/<script\b/i);
  });

  it("comes back with the summary's error, the summary and the same request identifier", () => {
    const page = renderRecordIncidentPage(viewer, {
      device: { ...device, health: null, names: { ...device.names, site: null } },
      error: "Describe what is happening in 1,024 characters or fewer.",
      requestId,
      summary: "Too long </textarea> & more",
    }).toString();

    expect(page).toContain(
      "<title>Error: Record an incident on Cold &lt;storage&gt; unit · RemoteOps</title>",
    );
    expect(page).toContain(
      '<span class="badge tone-ok">Online</span><span class="badge tone-neutral">No report</span></p><p class="meta"><span>Acme &lt;Field&gt; Services</span></p>',
    );
    expect(page).toContain(
      '</div><div class="notice tone-bad"><h2 class="notice-title">There is a problem</h2><ul><li><a href="#summary">Describe what is happening in 1,024 characters or fewer.</a></li></ul></div><form method="post"',
    );
    expect(page).toContain(
      '<p class="error-msg" id="summary-error">Describe what is happening in 1,024 characters or fewer.</p><textarea id="summary" name="summary" rows="5" maxlength="1024" aria-describedby="summary-hint summary-error" aria-invalid="true" required>Too long &lt;/textarea&gt; &amp; more</textarea>',
    );
    expect(requestIdOf(page)).toBe(requestId);
  });

  it("renders a refusal that links only to a visible device or to a new form", () => {
    const toDevice = renderDeviceFormRefusal(
      viewer,
      409,
      "Moved <away> & 'gone'",
      backToDevice(deviceId, "Cold <storage> unit"),
    ).toString();
    const toForm = renderDeviceFormRefusal(
      viewer,
      409,
      "Already used.",
      openNewForm({ href: formPath, label: "Record incident" }),
    ).toString();
    const hidden = renderDeviceFormRefusal(viewer, 404, "Not found.", undefined).toString();

    expect(toDevice).toContain("<h1>The action was not completed</h1>");
    expect(toDevice).toContain('<p class="code">HTTP 409, Conflict</p>');
    expect(toDevice).toContain("Moved &lt;away&gt; &amp; &#39;gone&#39;");
    expect(toDevice).toContain(
      `<li><a href="/dashboard/devices">Devices</a></li><li><a href="/dashboard/devices/${deviceId}">Cold &lt;storage&gt; unit</a></li>`,
    );
    expect(toDevice).toContain(
      `<a class="btn btn-primary" href="/dashboard/devices/${deviceId}">Back to the device</a><a class="btn btn-secondary" href="/dashboard/devices">Back to devices</a>`,
    );
    expect(toForm).toContain(
      `<a class="btn btn-primary" href="${formPath}">Open a new form</a><a class="btn btn-secondary" href="/dashboard/devices">Back to devices</a>`,
    );
    expect(hidden).toContain(
      '<a class="btn btn-primary" href="/dashboard/devices">Back to devices</a>',
    );
    expect(hidden).not.toContain(deviceId);
  });

  it("serves the form under the create action and the device's reads, with a new request identifier each time", async () => {
    const actions: string[] = [];
    const devices = new RecordingDeviceRepository();
    const app = createRecordingApp({ actions, devices });

    try {
      const first = await app.inject({ method: "GET", url: formPath });
      const second = await app.inject({ method: "GET", url: formPath });

      for (const response of [first, second]) {
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
        expect(response.headers["referrer-policy"]).toBe("same-origin");
        expect(response.headers["x-frame-options"]).toBe("DENY");
        expect(response.body).toContain("<h1>Record an incident</h1>");
      }
      const firstId = requestIdOf(first.body);
      expect(firstId).toMatch(uuidPattern);
      expect(requestIdOf(second.body)).toMatch(uuidPattern);
      expect(requestIdOf(second.body)).not.toBe(firstId);
      expect(actions).toEqual([
        "incident:create",
        "device-presence:read",
        "device-health:read",
        "incident:create",
        "device-presence:read",
        "device-health:read",
      ]);
      expect(devices.calls).toEqual([
        `device:${principalId}:${principalId}:${deviceId}`,
        `device:${principalId}:${principalId}:${deviceId}`,
      ]);
    } finally {
      await app.close();
    }
  });

  it("answers 404 for a device it cannot see, and 400 for a malformed request before reading", async () => {
    const devices = new RecordingDeviceRepository();
    const app = createRecordingApp({ devices });

    try {
      const hidden = await app.inject({
        method: "GET",
        url: `/dashboard/devices/${otherId}/record-incident`,
      });
      expect(hidden.statusCode).toBe(404);
      expect(hidden.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(hidden.body).toContain(
        '<a class="btn btn-primary" href="/dashboard/devices">Devices</a>',
      );
      expect(hidden.body).not.toContain("requestId");

      devices.calls.length = 0;
      for (const url of [
        "/dashboard/devices/not-a-uuid/record-incident",
        `${formPath}?summary=x`,
      ]) {
        const malformed = await app.inject({ method: "GET", url });
        expect(malformed.statusCode, url).toBe(400);
        expect(malformed.headers["content-type"]).toBe("text/html; charset=utf-8");
      }
      expect(devices.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("denies unauthenticated and non-member requests before reading or recording", async () => {
    const devices = new RecordingDeviceRepository();
    const service = new RecordingService();
    const anonymous = createRecordingApp({ devices, principal: undefined, service });
    const nonMember = createRecordingApp({ devices, hasMembership: false, service });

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
      expect(devices.calls).toEqual([]);
      expect(service.calls).toEqual([]);
    } finally {
      await Promise.all([anonymous.close(), nonMember.close()]);
    }
  });

  it("records through the service with the form's request identifier, then redirects to the incident", async () => {
    const actions: string[] = [];
    const service = new RecordingService();
    const app = createRecordingApp({ actions, service });

    try {
      const response = await postForm(
        app,
        formPath,
        formBody({
          assetId: assetId.toUpperCase(),
          requestId: requestId.toUpperCase(),
          summary: "  The display is blank.\r\nThe alarm sounds.  ",
        }),
      );

      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toBe(`/dashboard/incidents/${requestId}`);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body).toBe("");
      expect(actions).toEqual(["incident:create", "device-presence:read", "device-health:read"]);
      // The organization comes from the device; the identifiers in lower case,
      // the summary trimmed and with LF line breaks, as the JSON route stores it.
      expect(service.calls).toEqual([
        {
          input: {
            assetId,
            deviceId,
            organizationId,
            summary: "The display is blank.\nThe alarm sounds.",
          },
          principalId,
          requestId,
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it("answers a repeated post with the incident that the first one recorded", async () => {
    const earlier = { ...recorded, id: "88888888-8888-4888-8888-888888888888" };
    const service = new RecordingService({ incident: earlier, outcome: "repeated" });
    const app = createRecordingApp({ service });

    try {
      const response = await postForm(app, formPath, formBody(validForm));

      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toBe(`/dashboard/incidents/${earlier.id}`);
      expect(service.calls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("refuses a form that was already used, without the record that has its identifier", async () => {
    const service = new RecordingService({ outcome: "taken" });
    const app = createRecordingApp({ service });

    try {
      const response = await postForm(app, formPath, formBody(validForm));

      expect(response.statusCode).toBe(409);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      expect(response.body).toContain(
        "This form was already used, so nothing was recorded. To record another incident, open a new form.",
      );
      expect(response.body).toContain(
        `<a class="btn btn-primary" href="${formPath}">Open a new form</a>`,
      );
      expect(response.body).not.toContain(requestId);
    } finally {
      await app.close();
    }
  });

  it("brings the form back with the summary's error and the same request identifier, recording nothing", async () => {
    const service = new RecordingService();
    const app = createRecordingApp({ service });

    try {
      for (const [summary, error, shown] of [
        ["  \r\n\t ", "Describe what is happening.", ""],
        [`${"x".repeat(1_024)}\r\n`, undefined, undefined],
        [
          `  ${"y".repeat(1_025)}  `,
          "Describe what is happening in 1,024 characters or fewer.",
          "y".repeat(1_025),
        ],
      ] as const) {
        const response = await postForm(app, formPath, formBody({ ...validForm, summary }));
        if (error === undefined) {
          // At the limit once its line break is trimmed: recorded.
          expect(response.statusCode).toBe(303);
          continue;
        }
        expect(response.statusCode, error).toBe(400);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.body).toContain("<title>Error: Record an incident on");
        expect(response.body).toContain(`<li><a href="#summary">${error}</a></li>`);
        expect(response.body).toContain(`<p class="error-msg" id="summary-error">${error}</p>`);
        expect(response.body).toContain(`required>${shown}</textarea>`);
        expect(requestIdOf(response.body)).toBe(requestId);
      }
      expect(service.calls.map((call) => call.input.summary)).toEqual(["x".repeat(1_024)]);
    } finally {
      await app.close();
    }
  });

  it("refuses malformed forms and other content types before reading or recording", async () => {
    const devices = new RecordingDeviceRepository();
    const service = new RecordingService();
    const app = createRecordingApp({ devices, service });

    try {
      for (const [url, payload] of [
        [formPath, ""],
        [formPath, formBody({ assetId, requestId })],
        [formPath, formBody({ assetId, summary: "x" })],
        [formPath, formBody({ requestId, summary: "x" })],
        [formPath, formBody({ ...validForm, requestId: "not-a-uuid" })],
        [formPath, formBody({ ...validForm, assetId: "not-a-uuid" })],
        // PostgreSQL cannot store a null character.
        [formPath, formBody({ ...validForm, summary: "Blank\0display" })],
        [formPath, `${formBody(validForm)}&deviceId=${deviceId}`],
        [formPath, `${formBody(validForm)}&summary=again`],
        [`${formPath}?summary=x`, formBody(validForm)],
        ["/dashboard/devices/not-a-uuid/record-incident", formBody(validForm)],
      ] as const) {
        const response = await postForm(app, url, payload);
        expect(response.statusCode, `${url} ${payload}`).toBe(400);
        expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(response.headers["x-frame-options"]).toBe("DENY");
        expect(response.body).toContain(
          "The form was not valid. Open the form again from the device&#39;s page.",
        );
      }
      const validDevice = await postForm(app, formPath, "");
      expect(validDevice.body).toContain(
        `<a class="btn btn-primary" href="/dashboard/devices/${deviceId}">Back to the device</a>`,
      );
      const invalidDevice = await postForm(
        app,
        "/dashboard/devices/not-a-uuid/record-incident",
        formBody(validForm),
      );
      expect(invalidDevice.body).not.toContain("Back to the device");

      // Only URL-encoded forms are parsed here: JSON and text bodies answer 415.
      for (const [contentType, payload] of [
        ["application/json", JSON.stringify(validForm)],
        ["text/plain", formBody(validForm)],
        ["multipart/form-data; boundary=x", "--x--"],
      ] as const) {
        const response = await postForm(app, formPath, payload, contentType);
        expect(response.statusCode, contentType).toBe(415);
      }
      expect(devices.calls).toEqual([]);
      expect(service.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("answers 404 for a device that it cannot see, without recording or naming it", async () => {
    const service = new RecordingService();
    const app = createRecordingApp({ service });

    try {
      const response = await postForm(
        app,
        `/dashboard/devices/${otherId}/record-incident`,
        formBody(validForm),
      );

      expect(response.statusCode).toBe(404);
      expect(response.body).toContain("This device was not found.");
      expect(response.body).not.toContain(otherId);
      expect(response.body).not.toContain("Cold &lt;storage&gt; unit");
      expect(service.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("refuses a form whose device has moved to another asset, and records nothing on the new one", async () => {
    const moved: NamedDevice = {
      ...device,
      names: { ...device.names, asset: "Boiler <room> controller" },
      presence: { ...presence, assetId: otherId },
    };
    const service = new RecordingService({ outcome: "not-found" });
    const app = createRecordingApp({ devices: new RecordingDeviceRepository(moved), service });

    try {
      for (const summary of ["The display is blank.", "   "]) {
        const response = await postForm(app, formPath, formBody({ ...validForm, summary }));

        expect(response.statusCode, summary).toBe(409);
        expect(response.body).toContain(
          "This device has moved to another asset since the form was loaded, so nothing was recorded.",
        );
        expect(response.body).toContain(
          `<a class="btn btn-primary" href="/dashboard/devices/${deviceId}">Back to the device</a>`,
        );
      }
      // The service is asked once, with the asset that the form named, and it
      // found no target: the device's current asset is not recorded on.
      expect(service.calls).toEqual([
        {
          input: { assetId, deviceId, organizationId, summary: "The display is blank." },
          principalId,
          requestId,
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it("answers 404 when the service finds no target on an unmoved device", async () => {
    const service = new RecordingService({ outcome: "not-found" });
    const app = createRecordingApp({ service });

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
