import { errorSummary, textAreaField } from "../console/components.js";
import { html, type Html } from "../console/html.js";
import {
  consoleDevicePath,
  consoleRecordIncidentPath,
  renderConsolePage,
  type ConsoleViewer,
} from "../console/layout.js";
import type { NamedDevice } from "../device-presence/repository.js";
import { deviceFormBreadcrumbs, deviceFormHead } from "../device-status-dashboard/device-form.js";

// Recording an incident from a device's page (ADR-008): the form, which
// carries its request identifier and the asset that the page showed.

/** The most characters that an incident's summary holds (ADR-006). */
export const INCIDENT_SUMMARY_MAXIMUM_LENGTH = 1_024;

export interface RecordIncidentForm {
  readonly device: NamedDevice;
  /** Why the summary was refused, when the form comes back. */
  readonly error?: string;
  /** A new one for each form that the page renders. */
  readonly requestId: string;
  /** What the form comes back with. */
  readonly summary?: string;
}

/**
 * The form. Its request identifier makes a repeated post find the incident
 * that the first one recorded. `autocomplete="off"` stops the browser from
 * restoring an earlier form's identifier into a new page.
 */
export function renderRecordIncidentPage(viewer: ConsoleViewer, form: RecordIncidentForm): Html {
  const { device } = form;
  const { names, presence } = device;
  const devicePath = consoleDevicePath(presence.deviceId);
  const problems =
    form.error === undefined ? html`` : errorSummary([{ fieldId: "summary", message: form.error }]);
  const summary = textAreaField({
    ...(form.error === undefined ? {} : { error: form.error }),
    hint: `What you see, since when, and its effect on the site. Up to 1,024 characters. Everyone in ${names.organization} can read it.`,
    id: "summary",
    label: "What is happening?",
    maxLength: INCIDENT_SUMMARY_MAXIMUM_LENGTH,
    name: "summary",
    required: true,
    rows: 5,
    ...(form.summary === undefined ? {} : { value: form.summary }),
  });
  const next = html`<div class="panel panel-quiet"><h2>What happens next</h2><ul class="consequences"><li>The incident opens as Open, on this device's page and on the overview of everyone in ${names.organization}.</li><li>Anyone in ${names.organization} can acknowledge it and resolve it.</li></ul></div>`;
  const title = `Record an incident on ${names.asset}`;

  return renderConsolePage({
    breadcrumbs: deviceFormBreadcrumbs("Record incident", device),
    main: html`${deviceFormHead("Record an incident", device)}${problems}<form method="post" action="${consoleRecordIncidentPath(presence.deviceId)}" class="section" autocomplete="off"><div class="form-grid"><input type="hidden" name="requestId" value="${form.requestId}"><input type="hidden" name="assetId" value="${presence.assetId}">${summary}${next}<div class="actions"><button class="btn btn-primary" type="submit">Record incident</button><a class="btn btn-secondary" href="${devicePath}">Cancel</a></div></div></form>`,
    section: "devices",
    title: form.error === undefined ? title : `Error: ${title}`,
    viewer,
  });
}
