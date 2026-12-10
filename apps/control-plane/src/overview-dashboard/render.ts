import { emptyState } from "../console/components.js";
import { html, type Html } from "../console/html.js";
import { consoleDevicesPath, renderConsolePage, type ConsoleViewer } from "../console/layout.js";
import { relativeTime, type ConsoleTimes } from "../console/times.js";
import type { NamedDevice } from "../device-presence/repository.js";
import {
  deviceHealthTexts,
  devicePresenceTexts,
  deviceTable,
  noHealthReportText,
  type DeviceStateText,
} from "../device-status-dashboard/render.js";
import { incidentTable } from "../incident-dashboard/render.js";
import type { UnresolvedIncidents } from "../incidents/repository.js";
import type { ReadableOrganization } from "../organization-membership/readable-organizations.js";
import {
  remoteJobDashboardActions,
  remoteJobPath,
  remoteJobStateBadge,
  remoteJobTitle,
} from "../remote-job-dashboard/render.js";
import type { RemoteJobSlice, RemoteJobWithViewerRole } from "../remote-jobs/repository.js";

// The overview (ADR-008; console design): the
// console's home page for every role, with what needs attention in the
// viewer's organizations. The fleet's presence and health, the jobs waiting
// for the viewer's approval and those waiting for a resolution, the devices
// that are not online and the unresolved incidents, each with how many there
// are and a link onwards. Nothing here acts: reviewing and resolving happen
// on the job's page, after its details.

/** How many records each part of the overview shows. */
export const OVERVIEW_DEVICES = 10;
export const OVERVIEW_INCIDENTS = 10;
export const OVERVIEW_JOBS = 5;

/**
 * The approvals part: the jobs that the viewer may review, when they review
 * in some organization, and otherwise their own requests still waiting.
 */
export interface OverviewApprovals {
  readonly kind: "own" | "review";
  readonly slice: RemoteJobSlice;
}

export interface OverviewPage {
  readonly approvals: OverviewApprovals;
  /** Every device that the viewer may read, not online first. */
  readonly devices: readonly NamedDevice[];
  readonly incidents: UnresolvedIncidents;
  /** The organizations whose devices the viewer may read. */
  readonly organizations: readonly ReadableOrganization[];
  readonly resolutions: RemoteJobSlice;
  readonly viewerId: string;
}

/** How long ago or until, as the lists say it, and the date itself beyond 30 days. */
function when(times: ConsoleTimes, value: Date): string {
  return relativeTime(value, times.now) ?? times.format(value);
}

function shownOf(shown: number, total: number): Html {
  return total > shown ? html`<p class="muted">Showing ${shown} of ${total}.</p>` : html``;
}

// "Acme", "Acme and Borealis", "Acme, Borealis and Cobalt"; beyond three, how many.
function organizationNames(organizations: readonly ReadableOrganization[]): string {
  const names = organizations.map((organization) => organization.name);
  const last = names.at(-1);
  if (names.length > 3) {
    return `your ${String(names.length)} organizations`;
  }
  return names.length < 2 || last === undefined
    ? (last ?? "")
    : `${names.slice(0, -1).join(", ")} and ${last}`;
}

function pageHead(times: ConsoleTimes, organizations: readonly ReadableOrganization[]): Html {
  const now = html`<time datetime="${times.now.toISOString()}">${times.format(times.now)}</time>`;
  const lede =
    organizations.length === 0
      ? html`What needs attention, as of ${now}.`
      : html`What needs attention in ${organizationNames(organizations)}, as of ${now}.`;
  return html`<div class="head"><h1>Overview</h1><p class="lede">${lede}</p></div>`;
}

// ---- the fleet ----------------------------------------------------------

interface FleetPart {
  readonly count: number;
  readonly text: DeviceStateText;
}

const presenceOrder = ["online", "offline", "unknown"] as const;
const healthOrder = ["healthy", "degraded", "unhealthy"] as const;

function presenceParts(devices: readonly NamedDevice[]): readonly FleetPart[] {
  return presenceOrder.map((status) => ({
    count: devices.filter(({ presence }) => presence.status === status).length,
    text: devicePresenceTexts[status],
  }));
}

function healthParts(devices: readonly NamedDevice[]): readonly FleetPart[] {
  return [
    ...healthOrder.map((state) => ({
      count: devices.filter(({ health }) => health?.serviceState === state).length,
      text: deviceHealthTexts[state],
    })),
    { count: devices.filter(({ health }) => health === null).length, text: noHealthReportText },
  ];
}

const BAR_WIDTH = 1000;
const BAR_GAP = 6;

// One segment per part with devices, in proportion, with a gap between them.
// The bar is decoration: its legend says the same in text.
function bar(parts: readonly FleetPart[]): Html {
  const shown = parts.filter((part) => part.count > 0);
  const total = shown.reduce((sum, part) => sum + part.count, 0);
  const space = BAR_WIDTH - BAR_GAP * (shown.length - 1);
  let x = 0;
  const segments = shown.map((part) => {
    const width = (space * part.count) / total;
    const segment = html`<rect class="seg tone-${part.text.tone}" x="${x.toFixed(1)}" y="0" width="${width.toFixed(1)}" height="16"/>`;
    x += width + BAR_GAP;
    return segment;
  });
  return html`<svg class="bar" viewBox="0 0 ${BAR_WIDTH} 16" preserveAspectRatio="none" aria-hidden="true" focusable="false">${segments}</svg>`;
}

function barRow(name: string, parts: readonly FleetPart[]): Html {
  const legend = parts.map(
    (part) =>
      html`<li><span class="key tone-${part.text.tone}" aria-hidden="true"></span><strong>${part.count}</strong> ${part.text.label.toLowerCase()}</li>`,
  );
  return html`<div class="bar-row"><p class="bar-name">${name}</p>${bar(parts)}<ul class="legend">${legend}</ul></div>`;
}

function fleetSection(devices: readonly NamedDevice[]): Html {
  const count = devices.length === 1 ? "1 device" : `${String(devices.length)} devices`;
  const body =
    devices.length === 0
      ? emptyState("No devices yet.")
      : html`<div class="fleet">${barRow("Presence", presenceParts(devices))}${barRow("Health", healthParts(devices))}</div>`;
  return html`<section class="section" aria-labelledby="h-fleet"><div class="section-head"><h2 id="h-fleet">Fleet<span class="count">${count}</span></h2><p><a href="${consoleDevicesPath}">All devices</a></p></div>${body}</section>`;
}

// ---- the jobs -----------------------------------------------------------

// A button-like link to the form on the job's page; its name says which job.
function formLink(entry: RemoteJobWithViewerRole, label: string, formId: string): Html {
  return html`<div class="actions"><a class="btn btn-secondary btn-small" href="${remoteJobPath(entry.job.id)}#${formId}">${label}<span class="sr-only">: ${remoteJobTitle(entry.names)}</span></a></div>`;
}

function itemTitle({ job, names }: RemoteJobWithViewerRole): Html {
  return html`<a class="item-title" href="${remoteJobPath(job.id)}">${remoteJobTitle(names)}</a>`;
}

function approvalItem(
  times: ConsoleTimes,
  entry: RemoteJobWithViewerRole,
  kind: OverviewApprovals["kind"],
  showOrganization: boolean,
): Html {
  const { job, names } = entry;
  const requester = kind === "review" ? names.createdBy : "you";
  const requested = `requested by ${requester}, ${when(times, job.createdAt)}`;
  const meta = showOrganization
    ? `${names.organization}, ${requested}.`
    : `${requested.charAt(0).toUpperCase()}${requested.slice(1)}.`;
  const review = kind === "review" ? formLink(entry, "Review", "h-review") : html``;
  return html`<li class="item">${itemTitle(entry)}<p class="item-meta">${meta} Expires ${when(times, job.expiresAt)}.</p>${review}</li>`;
}

function resolutionItem(
  times: ConsoleTimes,
  entry: RemoteJobWithViewerRole,
  viewerId: string,
  showOrganization: boolean,
): Html {
  const { job, names } = entry;
  const happened =
    job.state === "ambiguous"
      ? `Reported ${when(times, job.completedAt ?? job.updatedAt)}.`
      : `Started ${when(times, job.executionStartedAt ?? job.updatedAt)}, expired ${when(times, job.expiresAt)}.`;
  const meta = showOrganization ? `${names.organization}. ${happened}` : happened;
  // The job page's own rule decides whether it offers the form (ADR-005).
  const next = remoteJobDashboardActions(job, entry.viewerRole, viewerId).resolve
    ? formLink(entry, "Resolve", "h-resolve")
    : html`<p class="item-meta">An administrator of ${names.organization} resolves it.</p>`;
  return html`<li class="item">${itemTitle(entry)}<p class="status-line">${remoteJobStateBadge(job.state)}<span class="item-meta">${meta}</span></p>${next}</li>`;
}

function jobPanel(
  id: string,
  heading: string,
  slice: RemoteJobSlice,
  items: readonly Html[],
  empty: string,
): Html {
  const body =
    items.length === 0
      ? emptyState(empty)
      : html`<ul class="items">${items}</ul>${shownOf(items.length, slice.total)}`;
  return html`<section class="panel" aria-labelledby="${id}"><h2 id="${id}">${heading}<span class="count">${slice.total}</span></h2>${body}</section>`;
}

function approvalsPanel(
  times: ConsoleTimes,
  approvals: OverviewApprovals,
  showOrganization: boolean,
): Html {
  const items = approvals.slice.jobs.map((entry) =>
    approvalItem(times, entry, approvals.kind, showOrganization),
  );
  return approvals.kind === "review"
    ? jobPanel(
        "h-approvals",
        "Waiting for your approval",
        approvals.slice,
        items,
        "No job is waiting for your approval.",
      )
    : jobPanel(
        "h-approvals",
        "Your requests waiting for approval",
        approvals.slice,
        items,
        "None of your requests is waiting for approval.",
      );
}

function resolutionsPanel(
  times: ConsoleTimes,
  resolutions: RemoteJobSlice,
  viewerId: string,
  showOrganization: boolean,
): Html {
  const items = resolutions.jobs.map((entry) =>
    resolutionItem(times, entry, viewerId, showOrganization),
  );
  return jobPanel(
    "h-resolutions",
    "Waiting for a resolution",
    resolutions,
    items,
    "No job is waiting for a resolution.",
  );
}

// ---- devices and incidents ----------------------------------------------

function notOnlineSection(
  times: ConsoleTimes,
  devices: readonly NamedDevice[],
  showOrganization: boolean,
): Html {
  // The devices come not online first, so the first ones are those to show.
  const notOnline = devices.filter(({ presence }) => presence.status !== "online");
  const shown = notOnline.slice(0, OVERVIEW_DEVICES);
  const body =
    shown.length === 0
      ? emptyState("No device is offline or unknown.")
      : html`${deviceTable(times, shown, {
          caption: "Devices that are not online, offline first",
          showOrganization,
        })}${shownOf(shown.length, notOnline.length)}`;
  return html`<section class="section" aria-labelledby="h-not-online"><div class="section-head"><h2 id="h-not-online">Not online<span class="count">${notOnline.length}</span></h2><p><a href="${consoleDevicesPath}">All devices</a></p></div>${body}</section>`;
}

function incidentsSection(
  times: ConsoleTimes,
  found: UnresolvedIncidents,
  showOrganization: boolean,
): Html {
  const shown = found.incidents.length;
  const body =
    shown === 0
      ? emptyState("No unresolved incidents.")
      : html`${incidentTable(times, found.incidents, {
          caption: "Unresolved incidents, open first",
          showAsset: true,
          showOrganization,
        })}${shownOf(shown, found.unresolved)}`;
  return html`<section class="section" aria-labelledby="h-unresolved"><div class="section-head"><h2 id="h-unresolved">Unresolved incidents<span class="count">${found.unresolved}</span></h2><p><a href="/dashboard/incidents">All incidents</a></p></div>${body}</section>`;
}

export function renderOverviewDashboard(viewer: ConsoleViewer, page: OverviewPage): Html {
  const { times } = viewer;
  // A record shows its organization whenever the viewer has more than one.
  const showOrganization = page.organizations.length > 1;

  return renderConsolePage({
    main: html`${pageHead(times, page.organizations)}${fleetSection(page.devices)}<div class="grid-2 section">${approvalsPanel(times, page.approvals, showOrganization)}${resolutionsPanel(times, page.resolutions, page.viewerId, showOrganization)}</div>${notOnlineSection(times, page.devices, showOrganization)}${incidentsSection(times, page.incidents, showOrganization)}`,
    section: "overview",
    title: "Overview",
    viewer,
  });
}
