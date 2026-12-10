import {
  actionNotice,
  badge,
  dataTable,
  definitionList,
  emptyState,
  textAreaField,
  type BadgeTone,
  type DefinitionItem,
} from "../console/components.js";
import { renderActionRefusalPage, type RefusalLink } from "../console/error-pages.js";
import { html, type Html } from "../console/html.js";
import {
  consoleDevicePath,
  consoleRunbookPath,
  renderConsolePage,
  type ConsoleViewer,
} from "../console/layout.js";
import {
  organizationFilterLinks,
  showsOrganization,
  type OrganizationFilter,
} from "../console/organization-filter.js";
import { relativeTime, type ConsoleTimes } from "../console/times.js";
import {
  remoteJobResolutions,
  type NamedRemoteJob,
  type NamedRemoteJobAuditEvent,
  type RemoteJob,
  type RemoteJobNames,
  type RemoteJobResolution,
  type RemoteJobState,
} from "../remote-jobs/repository.js";
import type { MembershipRole } from "../tenant-authorization/policy.js";

// Remote job pages (ADR-005) in the console design
// (ADR-008): names before identifiers, the state with
// its meaning, the job's progress and history, and the forms that its state and
// the viewer's role allow (ADR-008) after its details.

const remoteJobsPath = "/dashboard/remote-jobs";

const remoteJobList: RefusalLink = {
  back: "Back to remote jobs",
  href: remoteJobsPath,
  label: "Remote jobs",
};

/** A job's page. */
export function remoteJobPath(jobId: string): string {
  return `${remoteJobsPath}/${encodeURIComponent(jobId)}`;
}

interface StateText {
  readonly label: string;
  readonly meaning: string;
  readonly tone: BadgeTone;
}

// The console design's state labels and meanings (docs/product/console-design.md).
const stateTexts: Readonly<Record<RemoteJobState, StateText>> = {
  ambiguous: {
    label: "Outcome unknown",
    meaning:
      "The device could not tell whether it took effect. An administrator checks the asset and records what was found.",
    tone: "warn",
  },
  claimed: {
    label: "Picked up",
    meaning: "The device has it and has not started.",
    tone: "info",
  },
  declined: {
    label: "Declined",
    meaning: "The device has no adapter for this runbook.",
    tone: "neutral",
  },
  eligible: {
    label: "Ready",
    meaning: "The device picks it up the next time it polls.",
    tone: "info",
  },
  execution_started: {
    label: "Running",
    meaning: "The device started it; it can no longer be revoked.",
    tone: "info",
  },
  failed: {
    label: "Failed",
    meaning: "The device reported failure and a result.",
    tone: "bad",
  },
  pending_approval: {
    label: "Waiting for approval",
    meaning: "Another administrator must approve it.",
    tone: "warn",
  },
  rejected: {
    label: "Rejected",
    meaning: "An administrator did not approve it.",
    tone: "neutral",
  },
  resolved: {
    label: "Resolved",
    meaning: "An administrator recorded what was found on the asset.",
    tone: "neutral",
  },
  revoked: {
    label: "Revoked",
    meaning: "Withdrawn before it started.",
    tone: "neutral",
  },
  succeeded: {
    label: "Succeeded",
    meaning: "The device reported success and a result.",
    tone: "ok",
  },
};

/** The states in which a job can still be started, until it expires. */
const waitingStates: ReadonlySet<RemoteJobState> = new Set([
  "claimed",
  "eligible",
  "pending_approval",
]);

const roleNames: Readonly<Record<MembershipRole, string>> = {
  administrator: "administrator",
  operator: "operator",
};

/** A job's name: what it does, on which asset. */
export function remoteJobTitle(names: RemoteJobNames): string {
  return `${names.runbookTitle} on ${names.asset}`;
}

/** A job's state as a badge, with the console design's label. */
export function remoteJobStateBadge(state: RemoteJobState): Html {
  const text = stateTexts[state];
  return badge(text.tone, text.label);
}

/** The line under a state in the list: how long it may still wait, or since when it runs. */
function stateNote(times: ConsoleTimes, job: RemoteJob): string | undefined {
  if (waitingStates.has(job.state)) {
    return job.expired ? "Expired" : `Expires ${relativeTime(job.expiresAt, times.now) ?? "later"}`;
  }
  if (job.state === "execution_started" && job.executionStartedAt !== null) {
    return `Started ${relativeTime(job.executionStartedAt, times.now) ?? "earlier"}`;
  }
  return undefined;
}

function withNote(main: Html | string, note: string | undefined): Html {
  return note === undefined ? html`${main}` : html`${main}<span class="sub">${note}</span>`;
}

// ---- the list ----------------------------------------------------------

export interface RemoteJobTableOptions {
  readonly caption: string;
  /** On a device's page a job is named by its runbook and version; elsewhere by what it does on which asset. */
  readonly onDevice: boolean;
  readonly showOrganization: boolean;
}

function listRow(
  times: ConsoleTimes,
  { job, names }: NamedRemoteJob,
  options: RemoteJobTableOptions,
): readonly (Html | string)[] {
  const link = options.onDevice
    ? withNote(
        html`<a href="${remoteJobPath(job.id)}">${names.runbookTitle}</a>`,
        `Version ${String(job.runbookVersion)}`,
      )
    : withNote(
        html`<a href="${remoteJobPath(job.id)}">${remoteJobTitle(names)}</a>`,
        names.site ?? undefined,
      );
  const cells: (Html | string)[] = [
    withNote(remoteJobStateBadge(job.state), stateNote(times, job)),
    link,
    withNote(names.createdBy, roleNames[job.createdWithRole]),
    times.element(job.createdAt),
  ];
  if (options.showOrganization) {
    cells.push(names.organization);
  }
  return cells;
}

/** A table of jobs, newest first, as the job list and a device's page show them. */
export function remoteJobTable(
  times: ConsoleTimes,
  entries: readonly NamedRemoteJob[],
  options: RemoteJobTableOptions,
): Html {
  const columns = ["State", "Job", "Requested by", "Requested"];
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

export function renderRemoteJobDashboard(
  viewer: ConsoleViewer,
  page: OrganizationFilter<NamedRemoteJob>,
): Html {
  const list =
    page.items.length === 0
      ? emptyState(
          page.selected === undefined
            ? "No remote jobs yet."
            : `No remote jobs in ${page.selected.name}.`,
        )
      : remoteJobTable(viewer.times, page.items, {
          caption:
            page.selected === undefined
              ? "Remote jobs, newest first"
              : `Remote jobs in ${page.selected.name}, newest first`,
          onDevice: false,
          // A record shows its organization whenever the viewer has more than
          // one, unless the list is already narrowed to one.
          showOrganization: showsOrganization(page),
        });

  return renderConsolePage({
    main: html`<div class="head"><h1>Remote jobs</h1><p class="lede">Newest first. Approving, rejecting, revoking and resolving happen on each job's page, after its details.</p></div>${organizationFilterLinks(remoteJobsPath, page)}${list}`,
    section: "remote-jobs",
    title: page.selected === undefined ? "Remote jobs" : `Remote jobs in ${page.selected.name}`,
    viewer,
  });
}

// ---- the actions --------------------------------------------------------

/** The forms a job's page shows. The repository still decides each action. */
export interface RemoteJobDashboardActions {
  readonly resolve: boolean;
  readonly review: boolean;
  readonly revoke: boolean;
}

// The repository's conditions, so that a page offers only what can succeed.
const revocableStates: ReadonlySet<RemoteJobState> = new Set([
  "claimed",
  "eligible",
  "pending_approval",
]);

export function remoteJobDashboardActions(
  job: RemoteJob,
  viewerRole: MembershipRole,
  viewerId: string,
): RemoteJobDashboardActions {
  const administrator = viewerRole === "administrator";
  const creator = job.createdByUserId === viewerId;
  return {
    // ADR-005: a device left it ambiguous, or started and past its expiry.
    resolve:
      administrator &&
      (job.state === "ambiguous" || (job.state === "execution_started" && job.expired)),
    // ADR-005: another administrator reviews it before it expires.
    review: administrator && !creator && job.state === "pending_approval" && !job.expired,
    // Administrators revoke any job, operators only their own.
    revoke: (administrator || creator) && revocableStates.has(job.state),
  };
}

const resolutionTexts: Readonly<Record<RemoteJobResolution, { body: string; title: string }>> = {
  "effect-applied": { body: "The runbook's effect was applied.", title: "Applied" },
  "effect-not-applied": { body: "The runbook's effect was not applied.", title: "Not applied" },
  unverified: { body: "The effect could not be verified.", title: "Unverified" },
};

const reasonHint = "Recorded in the history. Up to 1,024 characters.";

function reasonField(id: string, required: boolean): Html {
  return textAreaField({
    hint: reasonHint,
    id,
    label: "Reason",
    maxLength: 1024,
    name: "reason",
    required,
  });
}

function actionPanel(id: string, heading: string, quiet: boolean, body: Html): Html {
  const panel = quiet ? "panel panel-quiet" : "panel";
  return html`<section class="section" aria-labelledby="${id}"><div class="${panel}"><h2 id="${id}">${heading}</h2>${body}</div></section>`;
}

// ADR-008: one review form; Reject posts to its own route.
function reviewPanel({ job, names }: NamedRemoteJob): Html {
  return actionPanel(
    "h-review",
    "Review",
    true,
    html`<p>You are an administrator of ${names.organization} and did not request this job, so you can approve or reject it.</p><form method="post" action="${remoteJobPath(job.id)}/approve"><div class="form-grid">${reasonField("review-reason", false)}<ul class="consequences"><li><strong>Approve:</strong> the job becomes Ready, and the device runs it the next time it polls. Once it starts, it cannot be revoked.</li><li><strong>Reject:</strong> the job closes and never runs.</li></ul><div class="actions"><button class="btn btn-primary" type="submit">Approve</button><button class="btn btn-secondary" type="submit" formaction="${remoteJobPath(job.id)}/reject">Reject</button></div></div></form>`,
  );
}

function revokePanel({ job, names }: NamedRemoteJob, viewerRole: MembershipRole): Html {
  const who =
    viewerRole === "administrator"
      ? `As an administrator of ${names.organization}, you can revoke any of its jobs.`
      : "You requested this job, so you can revoke it.";
  return actionPanel(
    "h-revoke",
    "Revoke",
    false,
    html`<p>${who} Revoking withdraws the job: it never runs. It is possible only until the device starts it.</p><form method="post" action="${remoteJobPath(job.id)}/revoke"><div class="form-grid">${reasonField("revoke-reason", false)}<div class="actions"><button class="btn btn-danger" type="submit">Revoke</button></div></div></form>`,
  );
}

function resolvePanel(job: RemoteJob): Html {
  const situation =
    job.state === "ambiguous"
      ? "The device could not tell whether the runbook took effect."
      : "The device started this job and has not reported how it ended, and the job has expired.";
  const choices = remoteJobResolutions.map((resolution) => {
    const text = resolutionTexts[resolution];
    return html`<label class="choice"><input type="radio" name="resolution" value="${resolution}" required><span class="choice-text"><span class="choice-title">${text.title}</span><span class="choice-body">${text.body}</span></span></label>`;
  });
  return actionPanel(
    "h-resolve",
    "Resolve",
    true,
    html`<p>${situation} Check the asset, then record what you found. The job closes with your resolution, which cannot be changed. A later report from the device is refused and recorded.</p><form method="post" action="${remoteJobPath(job.id)}/resolve"><div class="form-grid"><fieldset><legend>What did you find on the asset? <span class="req">(required)</span></legend><div class="choices">${choices}</div></fieldset>${reasonField("resolve-reason", true)}<div class="actions"><button class="btn btn-primary" type="submit">Resolve</button></div></div></form>`,
  );
}

/** The page a refused form action answers with (ADR-008). */
export function renderRemoteJobActionRefusal(
  viewer: ConsoleViewer,
  status: number,
  message: string,
  jobId: string | undefined,
): Html {
  return renderActionRefusalPage({
    list: remoteJobList,
    message,
    record:
      jobId === undefined
        ? undefined
        : { back: "Back to the remote job", href: remoteJobPath(jobId), label: "Remote job" },
    section: "remote-jobs",
    status,
    viewer,
  });
}

// ---- the job's page -----------------------------------------------------

function fullTime(times: ConsoleTimes, value: Date): Html {
  return html`<time datetime="${value.toISOString()}">${times.format(value)}</time>`;
}

function stateMeaning({ job, names }: NamedRemoteJob): string {
  if (job.state === "pending_approval") {
    return `An administrator other than ${names.createdBy} must approve it before it can run.`;
  }
  if (job.state === "execution_started" && job.expired) {
    return "The device started it and has not reported how it ended, and the job has expired. An administrator checks the asset and records what was found.";
  }
  return stateTexts[job.state].meaning;
}

function expiryLine(times: ConsoleTimes, job: RemoteJob): Html {
  if (!waitingStates.has(job.state)) {
    return html``;
  }
  const relative = relativeTime(job.expiresAt, times.now);
  const when = relative === undefined ? html`` : html`, ${relative}`;
  return job.expired
    ? html`<p class="muted">Expired ${fullTime(times, job.expiresAt)}${when}. It never runs.</p>`
    : html`<p class="muted">Expires ${fullTime(times, job.expiresAt)}${when}. If the device has not started it by then, it never runs.</p>`;
}

function pageHead(times: ConsoleTimes, entry: NamedRemoteJob): Html {
  const { job, names } = entry;
  const site = names.site === null ? html`` : html`<span>${names.site}</span>`;
  return html`<div class="head"><div class="head-title"><h1>${remoteJobTitle(names)}</h1><p class="meta"><span>${names.organization}</span>${site}</p></div><p class="status-line">${remoteJobStateBadge(job.state)}<span class="meaning">${stateMeaning(entry)}</span></p>${expiryLine(times, job)}</div>`;
}

type StepEnd = "bad" | "neutral" | "ok" | "warn";

type Step =
  | { readonly kind: "done"; readonly label: string; readonly at: Date | null }
  | {
      readonly kind: "end";
      readonly label: string;
      readonly at: Date | null;
      readonly tone: StepEnd;
    }
  | {
      readonly kind: "current";
      readonly label: string;
      readonly note: string;
      readonly tone: "info" | "warn";
    }
  | { readonly kind: "todo"; readonly label: string };

function todo(...labels: string[]): Step[] {
  return labels.map((label) => ({ kind: "todo", label }));
}

/** The job's progress from its timestamps and state. */
export function remoteJobSteps(job: RemoteJob): readonly Step[] {
  const steps: Step[] = [{ at: job.createdAt, kind: "done", label: "Requested" }];
  const waitingNote = job.expired ? "Expired" : "Waiting for the device";

  if (job.approvalRequired) {
    if (job.state === "pending_approval") {
      return [
        ...steps,
        {
          kind: "current",
          label: "Approval",
          note: job.expired ? "Expired" : "Waiting for approval",
          tone: "warn",
        },
        ...todo("Picked up", "Started", "Finished"),
      ];
    }
    if (job.state === "rejected") {
      return [...steps, { at: job.reviewedAt, kind: "end", label: "Rejected", tone: "neutral" }];
    }
    if (job.reviewedAt !== null) {
      steps.push({ at: job.reviewedAt, kind: "done", label: "Approved" });
    }
  }
  if (job.claimedAt !== null) {
    steps.push({ at: job.claimedAt, kind: "done", label: "Picked up" });
  }
  if (job.state === "revoked") {
    return [...steps, { at: job.revokedAt, kind: "end", label: "Revoked", tone: "neutral" }];
  }
  if (job.state === "eligible") {
    return [
      ...steps,
      {
        kind: "current",
        label: "Picked up",
        note: waitingNote,
        tone: job.expired ? "warn" : "info",
      },
      ...todo("Started", "Finished"),
    ];
  }
  if (job.state === "declined") {
    return [...steps, { at: job.completedAt, kind: "end", label: "Declined", tone: "neutral" }];
  }
  if (job.executionStartedAt !== null) {
    steps.push({ at: job.executionStartedAt, kind: "done", label: "Started" });
  }
  switch (job.state) {
    case "claimed":
      return [
        ...steps,
        {
          kind: "current",
          label: "Started",
          note: waitingNote,
          tone: job.expired ? "warn" : "info",
        },
        ...todo("Finished"),
      ];
    case "execution_started":
      return job.expired
        ? [
            ...steps,
            { kind: "current", label: "Resolution", note: "Needs an administrator", tone: "warn" },
          ]
        : [...steps, { kind: "current", label: "Finished", note: "Running", tone: "info" }];
    case "succeeded":
      return [...steps, { at: job.completedAt, kind: "end", label: "Succeeded", tone: "ok" }];
    case "failed":
      return [...steps, { at: job.completedAt, kind: "end", label: "Failed", tone: "bad" }];
    case "ambiguous":
      return [
        ...steps,
        { at: job.completedAt, kind: "end", label: "Outcome unknown", tone: "warn" },
        { kind: "current", label: "Resolution", note: "Needs an administrator", tone: "warn" },
      ];
    case "resolved": {
      const unknown: Step[] =
        job.completedAt === null
          ? []
          : [{ at: job.completedAt, kind: "end", label: "Outcome unknown", tone: "warn" }];
      return [
        ...steps,
        ...unknown,
        { at: job.resolvedAt, kind: "end", label: "Resolved", tone: "neutral" },
      ];
    }
    default:
      return steps;
  }
}

function stepNoteTime(times: ConsoleTimes, at: Date | null): Html {
  return at === null ? html`` : html`<span class="step-note">${fullTime(times, at)}</span>`;
}

function stepItem(times: ConsoleTimes, step: Step): Html {
  const mark = html`<span class="step-mark" aria-hidden="true"></span>`;
  switch (step.kind) {
    case "done":
      return html`<li class="step is-done">${mark}<span class="step-label"><span class="sr-only">Done: </span>${step.label}</span>${stepNoteTime(times, step.at)}</li>`;
    case "end":
      return html`<li class="step end-${step.tone}">${mark}<span class="step-label"><span class="sr-only">Done: </span>${step.label}</span>${stepNoteTime(times, step.at)}</li>`;
    case "current":
      return html`<li class="step is-current tone-${step.tone}" aria-current="step">${mark}<span class="step-label"><span class="sr-only">Current step: </span>${step.label}</span><span class="step-note">${step.note}</span></li>`;
    case "todo":
      return html`<li class="step is-todo">${mark}<span class="step-label"><span class="sr-only">Not reached: </span>${step.label}</span></li>`;
  }
}

function track(times: ConsoleTimes, job: RemoteJob): Html {
  const items = remoteJobSteps(job).map((step) => stepItem(times, step));
  return html`<ol class="track" aria-label="Progress of this job">${items}</ol>`;
}

function personAt(times: ConsoleTimes, name: string | null, at: Date | null): Html {
  const time = at === null ? html`` : html`<span class="sub">${times.element(at)}</span>`;
  return html`${name ?? "Unknown"}${time}`;
}

function details(times: ConsoleTimes, { job, names }: NamedRemoteJob): Html {
  const items: DefinitionItem[] = [
    // ADR-008: the version that the job keeps, in the catalogue.
    [
      "Runbook",
      html`<a href="${consoleRunbookPath(job.runbookId, job.runbookVersion)}">${names.runbookTitle}, version ${job.runbookVersion}</a>`,
    ],
    ["Approval", job.approvalRequired ? "Required" : "Not required"],
    [
      "Device",
      names.devicePage
        ? html`<a href="${consoleDevicePath(job.deviceId)}">${names.asset}</a>`
        : names.asset,
    ],
    ["Site", names.site ?? "No site"],
    ["Organization", names.organization],
    ["Requested by", withNote(names.createdBy, roleNames[job.createdWithRole])],
    ["Requested", times.element(job.createdAt)],
    [job.expired ? "Expired" : "Expires", times.element(job.expiresAt)],
  ];
  if (job.reviewedAt !== null) {
    items.push([
      job.state === "rejected" ? "Rejected by" : "Approved by",
      personAt(times, names.reviewedBy, job.reviewedAt),
    ]);
  }
  if (job.revokedAt !== null) {
    items.push(["Revoked by", personAt(times, names.revokedBy, job.revokedAt)]);
  }
  if (job.claimedAt !== null) {
    items.push(["Picked up", times.element(job.claimedAt)]);
  }
  if (job.executionStartedAt !== null) {
    items.push(["Started", times.element(job.executionStartedAt)]);
  }
  if (job.completedAt !== null) {
    items.push(["Finished", times.element(job.completedAt)]);
  }
  return html`<section class="section" aria-labelledby="h-details"><div class="section-head"><h2 id="h-details">Details</h2></div>${definitionList(items)}</section>`;
}

// A result field's name, from the contract's camelCase key.
function fieldLabel(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function fieldValue(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : JSON.stringify(value);
}

function resultSection(times: ConsoleTimes, job: RemoteJob): Html {
  const heading = (recorded: Html): Html =>
    html`<div class="section-head"><h2 id="h-result">Result</h2>${recorded}</div>`;
  if (job.result !== null) {
    const { data, outcome, recordedAt } = job.result;
    const fields = Object.entries(data).map(([key, value]): DefinitionItem => [
      fieldLabel(key),
      fieldValue(value),
    ]);
    const said =
      outcome === "succeeded"
        ? "The device reported success and a result."
        : "The device reported failure and a result.";
    const body =
      fields.length === 0 ? html`<p>The result has no fields.</p>` : definitionList(fields);
    return html`<section class="section" aria-labelledby="h-result">${heading(html`<p>Recorded ${fullTime(times, recordedAt)}</p>`)}<div class="panel result"><p class="status-line">${remoteJobStateBadge(outcome)}<span>${said} Only the fields of the runbook's result contract are kept, never free text or logs.</span></p>${body}</div></section>`;
  }
  if (job.state === "ambiguous" || (job.state === "resolved" && job.completedAt !== null)) {
    return html`<section class="section" aria-labelledby="h-result">${heading(html``)}<div class="empty"><strong>No result.</strong><span>A device that cannot tell whether the runbook took effect reports no result.</span></div></section>`;
  }
  if (job.state === "succeeded" || job.state === "failed") {
    return html`<section class="section" aria-labelledby="h-result">${heading(html``)}<div class="empty"><strong>No result.</strong><span>This job finished before results were recorded.</span></div></section>`;
  }
  return html``;
}

function resolutionSection(times: ConsoleTimes, { job, names }: NamedRemoteJob): Html {
  if (job.resolution === null) {
    return html``;
  }
  const found = resolutionTexts[job.resolution];
  return html`<section class="section" aria-labelledby="h-resolution"><div class="section-head"><h2 id="h-resolution">Resolution</h2></div><div class="panel"><dl class="dl"><div class="wide"><dt>What was found on the asset</dt><dd><strong>${found.title}</strong>. ${found.body}</dd></div><div class="wide"><dt>Reason</dt><dd>${job.resolutionReason ?? "No reason"}</dd></div><div><dt>Resolved by</dt><dd>${names.resolvedBy ?? "Unknown"}<span class="sub">administrator</span></dd></div><div><dt>Resolved</dt><dd>${job.resolvedAt === null ? "Unknown" : times.element(job.resolvedAt)}</dd></div></dl></div></section>`;
}

interface EventText {
  readonly label: string;
  readonly tone: BadgeTone;
}

const eventTexts: Readonly<Record<string, EventText>> = {
  ambiguous: { label: "Reported an unknown outcome", tone: "warn" },
  approved: { label: "Approved", tone: "info" },
  claimed: { label: "Picked up", tone: "info" },
  created: { label: "Requested", tone: "neutral" },
  declined: { label: "Declined", tone: "neutral" },
  "execution-start-refused": { label: "Start refused", tone: "warn" },
  "execution-started": { label: "Started", tone: "info" },
  failed: { label: "Reported failure", tone: "bad" },
  rejected: { label: "Rejected", tone: "neutral" },
  resolved: { label: "Resolved", tone: "neutral" },
  "revocation-requested-late": { label: "Revocation refused", tone: "warn" },
  revoked: { label: "Revoked", tone: "neutral" },
  succeeded: { label: "Reported success", tone: "ok" },
};

function eventChange({ event }: NamedRemoteJobAuditEvent): string {
  const to = stateTexts[event.toState].label;
  if (event.fromState === null) {
    return `Created as ${to}.`;
  }
  if (event.eventType === "revocation-requested-late") {
    return `Too late: the device had already started it. It stayed ${to}.`;
  }
  if (event.outcome === "refused") {
    return `Refused; it stayed ${to}.`;
  }
  return `Moved to ${to} from ${stateTexts[event.fromState].label}.`;
}

function historyItem(times: ConsoleTimes, entry: NamedRemoteJobAuditEvent): Html {
  const { event } = entry;
  const text = eventTexts[event.eventType] ?? { label: event.eventType, tone: "neutral" };
  const actor =
    event.actor.type === "device"
      ? html`<span class="role">by the device</span>`
      : html`by ${entry.actorName ?? "an unknown user"} <span class="role">${roleNames[event.actor.role]}</span>`;
  const relative = relativeTime(event.occurredAt, times.now);
  const when = relative === undefined ? html`` : html`<span class="sub">${relative}</span>`;
  const reason =
    event.reason === null
      ? html``
      : html`<blockquote class="log-reason"><p>${event.reason}</p></blockquote>`;
  return html`<li class="log-item tone-${text.tone}"><p class="log-when">${fullTime(times, event.occurredAt)}${when}</p><span class="log-dot" aria-hidden="true"></span><div class="log-body"><p><strong>${text.label}</strong> ${actor}</p><p class="log-change">${eventChange(entry)}</p>${reason}</div></li>`;
}

function history(times: ConsoleTimes, events: readonly NamedRemoteJobAuditEvent[]): Html {
  const body =
    events.length === 0
      ? emptyState("No history has been recorded.")
      : html`<ol class="log">${events.map((event) => historyItem(times, event))}</ol>`;
  return html`<section class="section" aria-labelledby="h-history"><div class="section-head"><h2 id="h-history">History</h2></div>${body}</section>`;
}

function identifiers(job: RemoteJob): Html {
  const items: DefinitionItem[] = [
    ["Remote job", job.id],
    ["Organization", job.organizationId],
    ["Asset", job.assetId],
    ["Device", job.deviceId],
    ["Device-asset binding", job.deviceAssetBindingId],
    ["Runbook", `${job.runbookId}, version ${job.runbookVersion}`],
  ];
  if (job.result !== null) {
    items.push([
      "Result contract",
      `${job.result.contract.key}, revision ${job.result.contract.revision}`,
    ]);
  }
  items.push(["Correlation", job.correlationId]);
  return html`<details class="ids"><summary>Identifiers</summary>${definitionList(items)}</details>`;
}

const noticeTexts: Readonly<
  Record<string, { readonly text: string; readonly tone: "ok" | "warn" }>
> = {
  approved: { text: "You approved this job.", tone: "ok" },
  created: { text: "You requested this job.", tone: "ok" },
  rejected: { text: "You rejected this job.", tone: "ok" },
  resolved: { text: "You resolved this job.", tone: "ok" },
  "revocation-requested-late": {
    text: "Your revocation came too late: the device had already started the job.",
    tone: "warn",
  },
  revoked: { text: "You revoked this job.", tone: "ok" },
};

/**
 * ADR-008: the viewer's latest action in the job's history, when
 * it is less than two minutes old, confirmed at the top of the page. It comes
 * from the history, so no link can show a notice for an action that did not
 * happen.
 */
function remoteJobNotice(
  times: ConsoleTimes,
  viewerId: string,
  events: readonly NamedRemoteJobAuditEvent[],
): Html {
  const latest = events
    .filter(({ event }) => event.actor.type === "user" && event.actor.userId === viewerId)
    .at(-1)?.event;
  const text = latest === undefined ? undefined : noticeTexts[latest.eventType];
  return latest === undefined || text === undefined
    ? html``
    : actionNotice(times, latest.occurredAt, text.tone, text.text);
}

export interface RemoteJobPage {
  readonly actions: RemoteJobDashboardActions;
  readonly entry: NamedRemoteJob;
  readonly events: readonly NamedRemoteJobAuditEvent[];
  readonly viewerId: string;
  readonly viewerRole: MembershipRole;
}

export function renderRemoteJobDetailDashboard(viewer: ConsoleViewer, page: RemoteJobPage): Html {
  const { actions, entry, events } = page;
  const { times } = viewer;
  const title = remoteJobTitle(entry.names);
  const forms = html`${actions.review ? reviewPanel(entry) : html``}${actions.resolve ? resolvePanel(entry.job) : html``}${actions.revoke ? revokePanel(entry, page.viewerRole) : html``}`;

  return renderConsolePage({
    breadcrumbs: { current: title, trail: [remoteJobList] },
    main: html`${remoteJobNotice(times, page.viewerId, events)}${pageHead(times, entry)}${track(times, entry.job)}${details(times, entry)}${forms}${resultSection(times, entry.job)}${resolutionSection(times, entry)}${history(times, events)}${identifiers(entry.job)}`,
    section: "remote-jobs",
    title,
    viewer,
  });
}
