import { html, type Html } from "./html.js";
import { defaultConsolePreferences, type ConsolePreferences } from "./preferences.js";
import { consoleStylesheet } from "./stylesheet.js";
import { ConsoleTimes } from "./times.js";

// The page layout of the console (ADR-008): a skip link,
// a header with the primary navigation and the signed-in user, breadcrumbs on
// a record's page, one main landmark and a footer.

/** The signed-in user that a page is rendered for. */
export interface ConsoleViewer {
  /** The user's display name; the header shows only "Sign out" without it. */
  readonly displayName: string | undefined;
  readonly preferences: ConsolePreferences;
  /** The page's times, in the viewer's time zone. */
  readonly times: ConsoleTimes;
}

export function createConsoleViewer(
  displayName: string | undefined,
  preferences: ConsolePreferences,
  now: Date,
): ConsoleViewer {
  return { displayName, preferences, times: new ConsoleTimes(preferences.timeZone ?? "UTC", now) };
}

/** Where the viewer chooses the theme and the time zone. */
export const consolePreferencesPath = "/dashboard/preferences";

export type ConsoleSection = "devices" | "incidents" | "overview" | "remote-jobs" | "runbooks";

export interface ConsoleLink {
  readonly href: string;
  readonly label: string;
}

/** The console's home page, the overview, where sign-in lands and the brand links. */
export const consoleHome: ConsoleLink = { href: "/dashboard", label: "Overview" };

/** The device list (ADR-008). */
export const consoleDevicesPath = "/dashboard/devices";

/** A device's page (ADR-008). */
export function consoleDevicePath(deviceId: string): string {
  return `${consoleDevicesPath}/${encodeURIComponent(deviceId)}`;
}

/** The form that records an incident on a device (ADR-008). */
export function consoleRecordIncidentPath(deviceId: string): string {
  return `${consoleDevicePath(deviceId)}/record-incident`;
}

/** The form that requests maintenance on a device (ADR-008). */
export function consoleRequestMaintenancePath(deviceId: string): string {
  return `${consoleDevicePath(deviceId)}/request-maintenance`;
}

/** The runbook catalogue (ADR-008). */
export const consoleRunbooksPath = "/dashboard/runbooks";

/** A runbook version's row in the catalogue, by identifiers only. */
export function consoleRunbookPath(runbookId: string, version: number): string {
  return `${consoleRunbooksPath}#${runbookAnchor(runbookId, version)}`;
}

/** The `id` of a runbook version's row, which `consoleRunbookPath` links to. */
export function runbookAnchor(runbookId: string, version: number): string {
  return `runbook-${encodeURIComponent(runbookId)}-v${String(version)}`;
}

const navigation: readonly (ConsoleLink & { readonly section: ConsoleSection })[] = [
  { ...consoleHome, section: "overview" },
  { href: consoleDevicesPath, label: "Devices", section: "devices" },
  { href: "/dashboard/incidents", label: "Incidents", section: "incidents" },
  { href: "/dashboard/remote-jobs", label: "Remote jobs", section: "remote-jobs" },
  { href: consoleRunbooksPath, label: "Runbooks", section: "runbooks" },
];

export interface ConsolePage {
  /** Shown before " · RemoteOps" in the window title. */
  readonly title: string;
  /** Without a viewer the page has no navigation, sign-out or footer: sign-in and `401`. */
  readonly viewer: ConsoleViewer | undefined;
  /** A page without a viewer still follows the browser's theme preference. */
  readonly preferences?: ConsolePreferences;
  /** The navigation entry that the page belongs to. */
  readonly section?: ConsoleSection;
  /** A record's page: the links back to its list, then the page's own name. */
  readonly breadcrumbs?: Readonly<{ trail: readonly ConsoleLink[]; current: string }>;
  readonly main: Html;
}

const noMarkup = html``;

const mark = html`<svg class="mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect class="mark-bg" x="1" y="1" width="22" height="22" rx="5"/><path class="mark-line" d="M5 13h3.2l2.1-5.2 3.4 9.4 2.2-4.2H19"/></svg>`;

// The section's own page is the current page; a record's page is inside it.
function renderNavigation(page: ConsolePage): Html {
  const items = navigation.map((item) => {
    if (item.section !== page.section) {
      return html`<li><a href="${item.href}">${item.label}</a></li>`;
    }
    const current = page.breadcrumbs === undefined ? "page" : "true";
    return html`<li><a href="${item.href}" aria-current="${current}">${item.label}</a></li>`;
  });
  return html`<nav class="primary" aria-label="Primary"><ul>${items}</ul></nav>`;
}

function renderHeader(page: ConsolePage): Html {
  if (page.viewer === undefined) {
    return html`<header class="top"><div class="wrap top-in"><span class="brand">${mark}<span>RemoteOps</span></span></div></header>`;
  }

  const name =
    page.viewer.displayName === undefined
      ? noMarkup
      : html`<span class="user-name">${page.viewer.displayName}</span>`;
  return html`<header class="top"><div class="wrap top-in"><a class="brand" href="${consoleHome.href}">${mark}<span>RemoteOps</span></a>${renderNavigation(page)}<div class="user">${name}<form method="post" action="/auth/logout"><button class="btn btn-quiet btn-small" type="submit">Sign out</button></form></div></div></header>`;
}

function renderBreadcrumbs(page: ConsolePage): Html {
  if (page.breadcrumbs === undefined) {
    return noMarkup;
  }
  const trail = page.breadcrumbs.trail.map(
    (link) => html`<li><a href="${link.href}">${link.label}</a></li>`,
  );
  return html`<nav class="crumbs" aria-label="Breadcrumb"><ol>${trail}<li><span aria-current="page">${page.breadcrumbs.current}</span></li></ol></nav>`;
}

function renderFooter(page: ConsolePage): Html {
  if (page.viewer === undefined) {
    return noMarkup;
  }
  const zone = page.viewer.times.timeZone;
  const link = html`<a href="${consolePreferencesPath}">Preferences</a>`;
  const text =
    page.viewer.preferences.timeZone === undefined
      ? html`Times are in UTC. Choose your time zone and theme in ${link}.`
      : html`Times are in your time zone, ${zone}. Change it or the theme in ${link}.`;
  return html`<footer class="foot"><div class="wrap"><p>${text}</p></div></footer>`;
}

function themeAttribute(page: ConsolePage): Html {
  const theme = (page.viewer?.preferences ?? page.preferences ?? defaultConsolePreferences).theme;
  return theme === undefined ? noMarkup : html` data-theme="${theme}"`;
}

/** A complete console document. Every page has one `h1`, inside `main`. */
export function renderConsolePage(page: ConsolePage): Html {
  return html`<!doctype html>
<html lang="en"${themeAttribute(page)}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title} · RemoteOps</title>
<link rel="stylesheet" href="${consoleStylesheet().path}">
</head>
<body>
<a class="skip" href="#main">Skip to main content</a>
${renderHeader(page)}
<main id="main" class="page"><div class="wrap">
${renderBreadcrumbs(page)}${page.main}
</div></main>
${renderFooter(page)}
</body>
</html>
`;
}
