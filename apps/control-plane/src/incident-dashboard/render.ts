import {
  actionNotice,
  badge,
  dataTable,
  definitionList,
  emptyState,
  type BadgeTone,
  type DefinitionItem,
} from "../console/components.js";
import { renderActionRefusalPage, type RefusalLink } from "../console/error-pages.js";
import { html, type Html } from "../console/html.js";
import { consoleDevicePath, renderConsolePage, type ConsoleViewer } from "../console/layout.js";
import {
  organizationFilterLinks,
  showsOrganization,
  type OrganizationFilter,
} from "../console/organization-filter.js";
import { relativeTime, type ConsoleTimes } from "../console/times.js";
import { canTransition, type IncidentState } from "../incidents/lifecycle.js";
import type { IncidentNames, NamedIncident, NamedIncidentDetail } from "../incidents/repository.js";

// Incident pages (ADR-006) in the console design (ADR-008
// and 9): names before identifiers, the state with its meaning, the summary,
// one form for the transitions that the lifecycle allows (ADR-008), and the
// history.

const incidentsPath = "/dashboard/incidents";

const incidentList: RefusalLink = {
  back: "Back to incidents",
  href: incidentsPath,
  label: "Incidents",
};

function incidentPath(incidentId: string): string {
  return `${incidentsPath}/${encodeURIComponent(incidentId)}`;
}

interface StateText {
  readonly label: string;
  readonly meaning: string;
  readonly tone: BadgeTone;
}

// The console design's state labels and meanings (docs/product/console-design.md).
const stateTexts: Readonly<Record<IncidentState, StateText>> = {
  acknowledged: { label: "Acknowledged", meaning: "Someone is working on it.", tone: "warn" },
  open: { label: "Open", meaning: "Incident recorded, nobody has taken it.", tone: "bad" },
  resolved: { label: "Resolved", meaning: "Closed.", tone: "ok" },
};

function stateBadge(state: IncidentState): Html {
  const text = stateTexts[state];
  return badge(text.tone, text.label);
}

/** An incident's name: the asset it concerns. */
export function incidentTitle(names: IncidentNames): string {
  return `Incident on ${names.asset}`;
}

function withNote(main: Html | string, note: string | null): Html {
  return note === null ? html`${main}` : html`${main}<span class="sub">${note}</span>`;
}

// No transition leads back to open.
type IncidentTransitionTarget = Exclude<IncidentState, "open">;

/**
 * The states that the page offers to move the incident to: those that the
 * lifecycle allows from its state. Every member may transition an incident
 * (incident:transition), so the role does not narrow them. The server still
 * decides every post.
 */
export function incidentDashboardTransitions(
  state: IncidentState,
): readonly IncidentTransitionTarget[] {
  return (["acknowledged", "resolved"] as const).filter((target) => canTransition(state, target));
}

/** The page a refused transition answers with (ADR-008). */
export function renderIncidentActionRefusal(
  viewer: ConsoleViewer,
  status: number,
  message: string,
  incidentId: string | undefined,
): Html {
  return renderActionRefusalPage({
    list: incidentList,
    message,
    record:
      incidentId === undefined
        ? undefined
        : { back: "Back to the incident", href: incidentPath(incidentId), label: "Incident" },
    section: "incidents",
    status,
    viewer,
  });
}

// ---- the list ----------------------------------------------------------

export interface IncidentTableOptions {
  readonly caption: string;
  /** A device's page leaves out the asset: it is the page's own. */
  readonly showAsset: boolean;
  readonly showOrganization: boolean;
}

function listRow(
  times: ConsoleTimes,
  { incident, names }: NamedIncident,
  options: IncidentTableOptions,
): readonly (Html | string)[] {
  const cells: (Html | string)[] = [
    stateBadge(incident.state),
    html`<a class="clamp" href="${incidentPath(incident.id)}">${incident.summary}</a>`,
  ];
  if (options.showAsset) {
    cells.push(withNote(names.asset, names.site));
  }
  cells.push(names.createdBy, times.element(incident.updatedAt));
  if (options.showOrganization) {
    cells.push(names.organization);
  }
  return cells;
}

/** A table of incidents, newest change first, as the incident list and a device's page show them. */
export function incidentTable(
  times: ConsoleTimes,
  entries: readonly NamedIncident[],
  options: IncidentTableOptions,
): Html {
  const columns = ["State", "Incident"];
  if (options.showAsset) {
    columns.push("Asset");
  }
  columns.push("Recorded by", "Last change");
  if (options.showOrganization) {
    columns.push("Organization");
  }
  return dataTable({
    caption: options.caption,
    columns,
    rowHeader: 1,
    rows: entries.map((entry) => listRow(times, entry, options)),
  });
}

export function renderIncidentDashboard(
  viewer: ConsoleViewer,
  page: OrganizationFilter<NamedIncident>,
): Html {
  const list =
    page.items.length === 0
      ? emptyState(
          page.selected === undefined
            ? "No incidents yet."
            : `No incidents in ${page.selected.name}.`,
        )
      : incidentTable(viewer.times, page.items, {
          caption:
            page.selected === undefined
              ? "Incidents, newest change first"
              : `Incidents in ${page.selected.name}, newest change first`,
          showAsset: true,
          // A record shows its organization whenever the viewer has more than
          // one, unless the list is already narrowed to one.
          showOrganization: showsOrganization(page),
        });

  return renderConsolePage({
    main: html`<div class="head"><h1>Incidents</h1><p class="lede">Newest change first. Acknowledging and resolving happen on each incident's page, after its details.</p></div>${organizationFilterLinks(incidentsPath, page)}${list}`,
    section: "incidents",
    title: page.selected === undefined ? "Incidents" : `Incidents in ${page.selected.name}`,
    viewer,
  });
}

// ---- the incident's page ------------------------------------------------

function fullTime(times: ConsoleTimes, value: Date): Html {
  return html`<time datetime="${value.toISOString()}">${times.format(value)}</time>`;
}

function pageHead({ incident, names }: NamedIncident): Html {
  const site = names.site === null ? html`` : html`<span>${names.site}</span>`;
  const state = stateTexts[incident.state];
  return html`<div class="head"><div class="head-title"><h1>${incidentTitle(names)}</h1><p class="meta"><span>${names.organization}</span>${site}</p></div><p class="status-line">${stateBadge(incident.state)}<span class="meaning">${state.meaning}</span></p></div>`;
}

function summary(times: ConsoleTimes, { incident, names }: NamedIncident): Html {
  return html`<figure class="stackv"><blockquote class="quote"><p>${incident.summary}</p></blockquote><figcaption class="muted small">Recorded by ${names.createdBy}, ${fullTime(times, incident.createdAt)}</figcaption></figure>`;
}

function details(times: ConsoleTimes, { incident, names }: NamedIncident): Html {
  // An incident recorded with a device names it, with a link to its page.
  const target: DefinitionItem =
    incident.deviceId === undefined
      ? ["Asset", names.asset]
      : [
          "Device",
          names.devicePage
            ? html`<a href="${consoleDevicePath(incident.deviceId)}">${names.asset}</a>`
            : names.asset,
        ];
  const items: DefinitionItem[] = [
    target,
    ["Site", names.site ?? "No site"],
    ["Organization", names.organization],
    ["Recorded by", names.createdBy],
    ["Recorded", times.element(incident.createdAt)],
    ["Last change", times.element(incident.updatedAt)],
  ];
  return html`<section class="section" aria-labelledby="h-details"><div class="section-head"><h2 id="h-details">Details</h2></div>${definitionList(items)}</section>`;
}

const transitionTexts: Readonly<Record<IncidentTransitionTarget, { readonly button: string }>> = {
  acknowledged: { button: "Acknowledge" },
  resolved: { button: "Resolve" },
};

// ADR-008: one form, whose buttons each carry their target state.
// The form carries the state that the page shows, as the JSON route's
// expectedState, so a form from a page that is out of date changes nothing.
function transitionPanel({ incident, names }: NamedIncident): Html {
  const targets = incidentDashboardTransitions(incident.state);
  if (targets.length === 0) {
    return html``;
  }
  const consequences = targets.map((target) => {
    const consequence =
      target === "acknowledged"
        ? `tells everyone in ${names.organization} that someone is working on it.`
        : "closes it. It cannot be reopened: record a new incident if the problem returns.";
    return html`<li><strong>${transitionTexts[target].button}:</strong> ${consequence}</li>`;
  });
  const buttons = targets.map(
    (target, index) =>
      html`<button class="btn ${index === 0 ? "btn-primary" : "btn-secondary"}" type="submit" name="state" value="${target}">${transitionTexts[target].button}</button>`,
  );
  return html`<section class="section" aria-labelledby="h-next"><div class="panel panel-quiet"><h2 id="h-next">Next step</h2><form method="post" action="${incidentPath(incident.id)}/transitions"><div class="form-grid"><input type="hidden" name="expectedState" value="${incident.state}"><ul class="consequences">${consequences}</ul><div class="actions">${buttons}</div></div></form></div></section>`;
}

interface HistoryEntry {
  readonly actorId: string;
  readonly actorName: string;
  readonly at: Date;
  readonly change: string;
  readonly label: string;
  readonly tone: BadgeTone;
}

/** The incident's history, oldest first: its recording, then each transition. */
function historyEntries({ history, incident, names }: NamedIncidentDetail): HistoryEntry[] {
  return [
    {
      actorId: incident.createdByUserId,
      actorName: names.createdBy,
      at: incident.createdAt,
      change: "Created as Open.",
      label: "Recorded",
      tone: stateTexts.open.tone,
    },
    ...history.map(({ actorName, event }) => ({
      actorId: event.actorUserId,
      actorName,
      at: event.occurredAt,
      change: `Moved to ${stateTexts[event.toState].label} from ${stateTexts[event.fromState].label}.`,
      label: stateTexts[event.toState].label,
      tone: stateTexts[event.toState].tone,
    })),
  ];
}

function historyItem(times: ConsoleTimes, entry: HistoryEntry): Html {
  const relative = relativeTime(entry.at, times.now);
  const when = relative === undefined ? html`` : html`<span class="sub">${relative}</span>`;
  return html`<li class="log-item tone-${entry.tone}"><p class="log-when">${fullTime(times, entry.at)}${when}</p><span class="log-dot" aria-hidden="true"></span><div class="log-body"><p><strong>${entry.label}</strong> by ${entry.actorName}</p><p class="log-change">${entry.change}</p></div></li>`;
}

function historySection(times: ConsoleTimes, entries: readonly HistoryEntry[]): Html {
  return html`<section class="section" aria-labelledby="h-history"><div class="section-head"><h2 id="h-history">History</h2></div><ol class="log">${entries.map((entry) => historyItem(times, entry))}</ol></section>`;
}

function identifiers({ incident }: NamedIncident): Html {
  const items: DefinitionItem[] = [
    ["Incident", incident.id],
    ["Organization", incident.organizationId],
    ["Asset", incident.assetId],
  ];
  if (incident.deviceId !== undefined && incident.deviceAssetBindingId !== undefined) {
    items.push(["Device", incident.deviceId]);
    items.push(["Device-asset binding", incident.deviceAssetBindingId]);
  }
  return html`<details class="ids"><summary>Identifiers</summary>${definitionList(items)}</details>`;
}

const noticeTexts: Readonly<Record<string, string>> = {
  Acknowledged: "You acknowledged this incident.",
  Recorded: "You recorded this incident.",
  Resolved: "You resolved this incident.",
};

/**
 * ADR-008: the viewer's latest action in the incident's history,
 * when it is less than two minutes old, confirmed at the top of the page.
 */
function incidentNotice(
  times: ConsoleTimes,
  viewerId: string,
  entries: readonly HistoryEntry[],
): Html {
  const latest = entries.filter((entry) => entry.actorId === viewerId).at(-1);
  const text = latest === undefined ? undefined : noticeTexts[latest.label];
  return latest === undefined || text === undefined
    ? html``
    : actionNotice(times, latest.at, "ok", text);
}

export function renderIncidentDetailDashboard(
  viewer: ConsoleViewer,
  viewerId: string,
  entry: NamedIncidentDetail,
): Html {
  const { times } = viewer;
  const title = incidentTitle(entry.names);
  const entries = historyEntries(entry);

  return renderConsolePage({
    breadcrumbs: { current: title, trail: [incidentList] },
    main: html`${incidentNotice(times, viewerId, entries)}${pageHead(entry)}${summary(times, entry)}${details(times, entry)}${transitionPanel(entry)}${historySection(times, entries)}${identifiers(entry)}`,
    section: "incidents",
    title,
    viewer,
  });
}
