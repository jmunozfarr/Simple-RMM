import { renderActionRefusalPage, type RefusalLink } from "../console/error-pages.js";
import { html, type Html } from "../console/html.js";
import {
  consoleDevicePath,
  consoleDevicesPath,
  type ConsoleLink,
  type ConsolePage,
  type ConsoleViewer,
} from "../console/layout.js";
import type { NamedDevice } from "../device-presence/repository.js";
import { healthBadge, presenceBadge } from "./render.js";

// What the forms that a device's page leads to share (ADR-008): their place
// in the console, the device that they act on, and the page that says why a
// post did nothing.

const deviceList: RefusalLink = {
  back: "Back to devices",
  href: consoleDevicesPath,
  label: "Devices",
};

/** The form's place, under its device's page. */
export function deviceFormBreadcrumbs(
  current: string,
  { names, presence }: NamedDevice,
): NonNullable<ConsolePage["breadcrumbs"]> {
  return {
    current,
    trail: [deviceList, { href: consoleDevicePath(presence.deviceId), label: names.asset }],
  };
}

/** What the form does and on which device, with the device's presence and health. */
export function deviceFormHead(title: string, device: NamedDevice): Html {
  const { names, presence } = device;
  const site = names.site === null ? html`` : html`<span>${names.site}</span>`;
  return html`<div class="head"><h1>${title}</h1><p class="context">on <a href="${consoleDevicePath(presence.deviceId)}">${names.asset}</a>${presenceBadge(device)}${healthBadge(device)}</p><p class="meta">${site}<span>${names.organization}</span></p></div>`;
}

/** A refused post leads back to the device's page. */
export function backToDevice(deviceId: string, name: string): RefusalLink {
  return { back: "Back to the device", href: consoleDevicePath(deviceId), label: name };
}

/** A form that was already used leads to a new one. */
export function openNewForm(form: ConsoleLink): RefusalLink {
  return { ...form, back: "Open a new form" };
}

/**
 * Why a post of the form did nothing (ADR-008). It has
 * no link for a device that the viewer may not see.
 */
export function renderDeviceFormRefusal(
  viewer: ConsoleViewer,
  status: number,
  message: string,
  link: RefusalLink | undefined,
): Html {
  return renderActionRefusalPage({
    list: deviceList,
    message,
    record: link,
    section: "devices",
    status,
    viewer,
  });
}
