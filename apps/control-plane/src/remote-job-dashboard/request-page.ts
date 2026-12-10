import { choiceGroup, errorSummary, type FieldError } from "../console/components.js";
import { html, type Html } from "../console/html.js";
import {
  consoleDevicePath,
  consoleRequestMaintenancePath,
  renderConsolePage,
  type ConsoleViewer,
} from "../console/layout.js";
import type { ConsoleTimes } from "../console/times.js";
import type { NamedDevice } from "../device-presence/repository.js";
import { deviceFormBreadcrumbs, deviceFormHead } from "../device-status-dashboard/device-form.js";
import type { RemoteJobLifetimeHours } from "../remote-jobs/repository.js";
import type { RunbookCatalogEntry } from "../runbooks/repository.js";

// Requesting maintenance from a device's page (ADR-008): the catalogue's
// available versions as one group of choices and the expiry as another. The
// form takes nothing else, since a job carries no input (ADR-005).

export interface JobLifetime {
  readonly hours: RemoteJobLifetimeHours;
  readonly title: string;
  /** The form's value, an ISO 8601 duration. */
  readonly value: string;
}

/** How long the job may wait to start. */
export const jobLifetimes: readonly JobLifetime[] = [
  { hours: 1, title: "1 hour", value: "PT1H" },
  { hours: 4, title: "4 hours", value: "PT4H" },
  { hours: 8, title: "8 hours", value: "PT8H" },
  { hours: 24, title: "24 hours (the longest)", value: "PT24H" },
];

/** What a new form shows chosen: 4 hours. */
export const DEFAULT_JOB_LIFETIME = "PT4H";

/** A runbook version as the form's value. */
function runbookChoice(runbookId: string, version: number): string {
  return `${runbookId}:${String(version)}`;
}

/** Why each choice was refused. */
export interface RequestMaintenanceErrors {
  readonly expiry?: string;
  readonly runbook?: string;
}

export interface RequestMaintenanceForm {
  readonly device: NamedDevice;
  readonly errors: RequestMaintenanceErrors;
  /** The chosen expiry, as the form's value. */
  readonly expiry: string | undefined;
  /** A new one for each form that the page renders. */
  readonly requestId: string;
  /** The chosen runbook version, as the form's value. */
  readonly runbook: string | undefined;
  /** The catalogue's available versions, in its page's order. */
  readonly versions: readonly RunbookCatalogEntry[];
}

function runbookGroup(form: RequestMaintenanceForm): Html {
  return choiceGroup({
    choices: form.versions.map((entry) => ({
      body: [
        entry.summary,
        `Version ${String(entry.version)}. ${entry.approvalRequired ? "Needs approval by another administrator." : "No approval needed."}`,
      ],
      title: entry.title,
      value: runbookChoice(entry.runbookId, entry.version),
    })),
    error: form.errors.runbook,
    hint: "Only runbooks from the platform catalogue can run. The job keeps the version you choose.",
    id: "runbook",
    legend: html`Runbook <span class="req">(required)</span>`,
    name: "runbook",
    selected: form.runbook,
    sideBySide: false,
  });
}

// Each time is from when the page was rendered; the job's own expiry counts
// from when the form is posted.
function expiryGroup(times: ConsoleTimes, form: RequestMaintenanceForm): Html {
  return choiceGroup({
    choices: jobLifetimes.map(({ hours, title, value }) => {
      const until = new Date(times.now.getTime() + hours * 60 * 60 * 1000);
      return {
        body: [
          html`Until <time datetime="${until.toISOString()}">${times.timeOfDay(until)}</time>`,
        ],
        title,
        value,
      };
    }),
    error: form.errors.expiry,
    hint: "If the device has not started the job by then, it never runs.",
    id: "expiry",
    legend: "Expiry",
    name: "expiry",
    selected: form.expiry,
    sideBySide: true,
  });
}

/** The form's problems, each linked to its group's first choice. */
function problems({ expiry, runbook }: RequestMaintenanceErrors): readonly FieldError[] {
  return [
    ...(runbook === undefined ? [] : [{ fieldId: "runbook-1", message: runbook }]),
    ...(expiry === undefined ? [] : [{ fieldId: "expiry-1", message: expiry }]),
  ];
}

/**
 * The form. Its request identifier makes a repeated post find the job that the
 * first one created. `autocomplete="off"` stops the browser from restoring an
 * earlier form's identifier into a new page. Without an available runbook
 * there is nothing to request, and the page says so in place of the form.
 */
export function renderRequestMaintenancePage(
  viewer: ConsoleViewer,
  form: RequestMaintenanceForm,
): Html {
  const { device } = form;
  const { names, presence } = device;
  const devicePath = consoleDevicePath(presence.deviceId);
  const head = deviceFormHead("Request maintenance", device);
  const title = `Request maintenance on ${names.asset}`;
  const errors = problems(form.errors);
  const page = {
    breadcrumbs: deviceFormBreadcrumbs("Request maintenance", device),
    section: "devices",
    viewer,
  } as const;

  if (form.versions.length === 0) {
    return renderConsolePage({
      ...page,
      main: html`${head}<div class="section"><div class="empty"><strong>No runbook is available.</strong><span>Only runbooks from the platform catalogue can run, and it has none available now.</span></div></div><div class="actions section"><a class="btn btn-secondary" href="${devicePath}">Back to the device</a></div>`,
      title,
    });
  }

  const next = html`<div class="panel panel-quiet"><h2>What happens next</h2><ul class="consequences"><li>The job is created in ${names.organization}, with you as the requester.</li><li>If the runbook needs approval, the job waits until another administrator of ${names.organization} approves it.</li><li>Otherwise the device runs it the next time it polls. Once it starts, it cannot be revoked.</li></ul></div>`;
  return renderConsolePage({
    ...page,
    main: html`${head}${errors.length === 0 ? html`` : errorSummary(errors)}<form method="post" action="${consoleRequestMaintenancePath(presence.deviceId)}" class="section" autocomplete="off"><div class="form-grid"><input type="hidden" name="requestId" value="${form.requestId}"><input type="hidden" name="assetId" value="${presence.assetId}">${runbookGroup(form)}${expiryGroup(viewer.times, form)}${next}<div class="actions"><button class="btn btn-primary" type="submit">Request maintenance</button><a class="btn btn-secondary" href="${devicePath}">Cancel</a></div></div></form>`,
    title: errors.length === 0 ? title : `Error: ${title}`,
  });
}
