import {
  badge,
  dataTable,
  definitionList,
  emptyState,
  type BadgeTone,
  type DefinitionItem,
} from "../console/components.js";
import { html, type Html } from "../console/html.js";
import {
  consoleDevicePath,
  consoleDevicesPath,
  consoleRecordIncidentPath,
  consoleRequestMaintenancePath,
  renderConsolePage,
  type ConsoleLink,
  type ConsoleViewer,
} from "../console/layout.js";
import {
  organizationFilterLinks,
  showsOrganization,
  type OrganizationFilter,
} from "../console/organization-filter.js";
import type { ConsoleTimes } from "../console/times.js";
import type { DeviceHealthReport, NamedDevice } from "../device-presence/repository.js";
import { incidentTable } from "../incident-dashboard/render.js";
import type { UnresolvedIncidents } from "../incidents/repository.js";
import { remoteJobTable } from "../remote-job-dashboard/render.js";
import type { NamedRemoteJob } from "../remote-jobs/repository.js";

// Device pages (ADR-004) in the console design (ADR-008):
// a device is known by the asset it is bound to. The list leads
// with the devices that are not online; a device's page shows its presence and
// health, its asset's unresolved incidents and its recent jobs, and leads to
// requesting maintenance and recording an incident on it (ADR-008).

const deviceList: ConsoleLink = { href: consoleDevicesPath, label: "Devices" };

/** How many unresolved incidents and recent jobs a device's page shows. */
export const DEVICE_PAGE_INCIDENTS = 10;
export const DEVICE_PAGE_JOBS = 5;

export interface DeviceStateText {
  readonly label: string;
  readonly tone: BadgeTone;
}

// The console design's presence and health labels
// (docs/product/console-design.md), which the overview's fleet counts also use.
export const devicePresenceTexts: Readonly<
  Record<NamedDevice["presence"]["status"], DeviceStateText>
> = {
  offline: { label: "Offline", tone: "bad" },
  online: { label: "Online", tone: "ok" },
  unknown: { label: "Unknown", tone: "neutral" },
};

export const deviceHealthTexts: Readonly<
  Record<DeviceHealthReport["serviceState"], DeviceStateText>
> = {
  degraded: { label: "Degraded", tone: "warn" },
  healthy: { label: "Healthy", tone: "ok" },
  unhealthy: { label: "Unhealthy", tone: "bad" },
};

/** A device without a health snapshot that the viewer may read. */
export const noHealthReportText: DeviceStateText = { label: "No report", tone: "neutral" };

export function presenceBadge({ presence }: NamedDevice): Html {
  const text = devicePresenceTexts[presence.status];
  return badge(text.tone, text.label);
}

export function healthBadge({ health }: NamedDevice): Html {
  const text = health === null ? noHealthReportText : deviceHealthTexts[health.serviceState];
  return badge(text.tone, text.label);
}

/** What the presence means, as the device's page says it (ADR-004, ADR-009). */
function presenceMeaning({ presence }: NamedDevice): string {
  switch (presence.status) {
    case "online":
      return "An authenticated heartbeat in the last 5 minutes.";
    case "offline":
      return "No heartbeat in the last 5 minutes, so its health may be out of date.";
    case "unknown":
      if (presence.statusReason === "control-plane-started") {
        return "No heartbeat in the last 5 minutes, but the control plane started in that time, so it cannot tell yet whether the device is offline.";
      }
      if (presence.statusReason === "control-plane-refused-traffic") {
        return "No heartbeat in the last 5 minutes, but the control plane refused device traffic in that time, so it cannot tell yet whether the device is offline.";
      }
      return "No heartbeat yet: the device has not reported since it was registered.";
  }
}

function withNote(main: Html | string, note: string | null): Html {
  return note === null ? html`${main}` : html`${main}<span class="sub">${note}</span>`;
}

// ---- the list ----------------------------------------------------------

function listRow(
  times: ConsoleTimes,
  device: NamedDevice,
  showOrganization: boolean,
): readonly (Html | string)[] {
  const { names, presence } = device;
  const cells: (Html | string)[] = [
    presenceBadge(device),
    withNote(
      html`<a href="${consoleDevicePath(presence.deviceId)}">${names.asset}</a>`,
      names.site,
    ),
    healthBadge(device),
    presence.lastHeartbeatReceivedAt === null
      ? html`<span class="muted">Never</span>`
      : times.element(presence.lastHeartbeatReceivedAt),
  ];
  if (showOrganization) {
    cells.push(names.organization);
  }
  return cells;
}

export interface DeviceTableOptions {
  readonly caption: string;
  readonly showOrganization: boolean;
}

/** A table of devices, in the order given, as the device list and the overview show them. */
export function deviceTable(
  times: ConsoleTimes,
  devices: readonly NamedDevice[],
  options: DeviceTableOptions,
): Html {
  const columns = ["Presence", "Device", "Health", "Last heartbeat"];
  if (options.showOrganization) {
    columns.push("Organization");
  }
  return dataTable({
    caption: options.caption,
    columns,
    rowHeader: 1,
    rows: devices.map((device) => listRow(times, device, options.showOrganization)),
  });
}

export function renderDeviceDashboard(
  viewer: ConsoleViewer,
  page: OrganizationFilter<NamedDevice>,
): Html {
  const list =
    page.items.length === 0
      ? emptyState(
          page.selected === undefined ? "No devices yet." : `No devices in ${page.selected.name}.`,
        )
      : deviceTable(viewer.times, page.items, {
          caption:
            page.selected === undefined
              ? "Devices, not online first"
              : `Devices in ${page.selected.name}, not online first`,
          // A record shows its organization whenever the viewer has more than
          // one, unless the list is already narrowed to one.
          showOrganization: showsOrganization(page),
        });

  return renderConsolePage({
    main: html`<div class="head"><h1>Devices</h1><p class="lede">Not online first. A device is named after the asset it is bound to.</p></div>${organizationFilterLinks(consoleDevicesPath, page)}${list}`,
    section: "devices",
    title: page.selected === undefined ? "Devices" : `Devices in ${page.selected.name}`,
    viewer,
  });
}

// ---- the device's page --------------------------------------------------

function pageHead(device: NamedDevice, actions: DevicePageActions): Html {
  const { names } = device;
  const site = names.site === null ? html`` : html`<span>${names.site}</span>`;
  const title = html`<div class="head-title"><h1>${names.asset}</h1><p class="meta">${site}<span>${names.organization}</span></p></div>`;
  const { deviceId } = device.presence;
  const request = actions.requestMaintenance
    ? html`<a class="btn btn-primary" href="${consoleRequestMaintenancePath(deviceId)}">Request maintenance</a>`
    : html``;
  const record = actions.recordIncident
    ? html`<a class="btn btn-secondary" href="${consoleRecordIncidentPath(deviceId)}">Record incident</a>`
    : html``;
  const top =
    actions.requestMaintenance || actions.recordIncident
      ? html`<div class="head-row">${title}<div class="actions">${request}${record}</div></div>`
      : title;
  return html`<div class="head">${top}<p class="status-line">${presenceBadge(device)}${healthBadge(device)}<span class="meaning">${presenceMeaning(device)}</span></p></div>`;
}

function details(times: ConsoleTimes, { health, names, presence }: NamedDevice): Html {
  const items: DefinitionItem[] = [
    [
      "Last authenticated heartbeat",
      presence.lastHeartbeatReceivedAt === null
        ? "Never"
        : times.element(presence.lastHeartbeatReceivedAt),
    ],
    [
      "Last health snapshot",
      health === null
        ? html`None<span class="sub">The device has not sent a health snapshot.</span>`
        : times.element(health.receivedAt),
    ],
    ["Site", names.site ?? "No site"],
    ["Organization", names.organization],
  ];
  return html`<section class="section" aria-labelledby="h-details"><div class="section-head"><h2 id="h-details">Details</h2></div>${definitionList(items)}</section>`;
}

function incidentsSection(
  times: ConsoleTimes,
  device: NamedDevice,
  found: UnresolvedIncidents,
): Html {
  const shown = found.incidents.length;
  const body =
    shown === 0
      ? emptyState("No unresolved incidents on this device.")
      : html`${incidentTable(times, found.incidents, {
          caption: `Unresolved incidents on ${device.names.asset}, newest change first`,
          showAsset: false,
          showOrganization: false,
        })}${
          found.unresolved > shown
            ? html`<p class="muted">The ${shown} most recently changed of ${found.unresolved}.</p>`
            : html``
        }`;
  return html`<section class="section" aria-labelledby="h-incidents"><div class="section-head"><h2 id="h-incidents">Incidents<span class="count">${found.unresolved} unresolved</span></h2><p><a href="/dashboard/incidents">All incidents</a></p></div>${body}</section>`;
}

function jobsSection(
  times: ConsoleTimes,
  device: NamedDevice,
  jobs: readonly NamedRemoteJob[],
): Html {
  const body =
    jobs.length === 0
      ? emptyState("No remote jobs on this device yet.")
      : remoteJobTable(times, jobs, {
          caption: `Recent remote jobs on ${device.names.asset}, newest first`,
          onDevice: true,
          showOrganization: false,
        });
  return html`<section class="section" aria-labelledby="h-jobs"><div class="section-head"><h2 id="h-jobs">Recent remote jobs</h2><p><a href="/dashboard/remote-jobs">All remote jobs</a></p></div>${body}</section>`;
}

function identifiers({ bindingId, presence }: NamedDevice): Html {
  const items: DefinitionItem[] = [
    ["Device", presence.deviceId],
    ["Asset", presence.assetId],
    ["Device-asset binding", bindingId],
    ["Organization", presence.organizationId],
  ];
  return html`<details class="ids"><summary>Identifiers</summary>${definitionList(items)}</details>`;
}

/**
 * What a device's page leads to doing (ADR-008). Every member of the device's
 * organization may do both.
 */
export interface DevicePageActions {
  readonly recordIncident: boolean;
  readonly requestMaintenance: boolean;
}

export interface DevicePage {
  readonly actions: DevicePageActions;
  readonly device: NamedDevice;
  readonly incidents: UnresolvedIncidents;
  readonly jobs: readonly NamedRemoteJob[];
}

export function renderDeviceDetailDashboard(viewer: ConsoleViewer, page: DevicePage): Html {
  const { device } = page;
  const { times } = viewer;

  return renderConsolePage({
    breadcrumbs: { current: device.names.asset, trail: [deviceList] },
    main: html`${pageHead(device, page.actions)}${details(times, device)}${incidentsSection(times, device, page.incidents)}${jobsSection(times, device, page.jobs)}${identifiers(device)}`,
    section: "devices",
    title: device.names.asset,
    viewer,
  });
}
