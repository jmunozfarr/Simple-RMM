import { dataTable, emptyState } from "../console/components.js";
import { html, type Html } from "../console/html.js";
import { renderConsolePage, runbookAnchor, type ConsoleViewer } from "../console/layout.js";
import type { ConsoleTimes } from "../console/times.js";
import type { RunbookCatalogEntry } from "../runbooks/repository.js";

// The runbook catalogue (ADR-005) in the console design (ADR-008):
// read-only, and the same for every organization. Each version has its own
// row, which a job's page links to by its identifiers, so a withdrawn version
// stays listed.

function availability(times: ConsoleTimes, { eligibility }: RunbookCatalogEntry): Html | string {
  if (eligibility.state === "active") {
    return "Available";
  }
  const withdrawnAt = new Date(eligibility.withdrawnAt);
  return html`Withdrawn <time datetime="${withdrawnAt.toISOString()}">${times.format(withdrawnAt)}</time><span class="sub">${eligibility.reason}</span>`;
}

function row(times: ConsoleTimes, entry: RunbookCatalogEntry): readonly (Html | string)[] {
  return [
    html`<span id="${runbookAnchor(entry.runbookId, entry.version)}">${entry.title}</span><span class="sub">${entry.summary}</span>`,
    html`<span class="num">${entry.version}</span>`,
    entry.approvalRequired ? "Required" : "Not required",
    availability(times, entry),
  ];
}

export function renderRunbookDashboard(
  viewer: ConsoleViewer,
  entries: readonly RunbookCatalogEntry[],
): Html {
  const list =
    entries.length === 0
      ? emptyState("The catalogue has no runbooks yet.")
      : dataTable({
          caption: "Runbook catalogue",
          columns: ["Runbook", "Version", "Approval", "Availability"],
          rowHeader: 0,
          rows: entries.map((entry) => row(viewer.times, entry)),
        });

  return renderConsolePage({
    main: html`<div class="head"><h1>Runbooks</h1><p class="lede">The platform's catalogue of allowlisted maintenance, the same for every organization. Each runbook is versioned, and a job keeps the version it was requested with. A withdrawn version can no longer be requested. Nothing outside this catalogue runs on a device.</p></div>${list}`,
    section: "runbooks",
    title: "Runbooks",
    viewer,
  });
}
