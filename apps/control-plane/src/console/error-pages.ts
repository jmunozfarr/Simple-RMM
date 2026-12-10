import { STATUS_CODES } from "node:http";

import { notice } from "./components.js";
import { html, type Html } from "./html.js";
import {
  consoleHome,
  renderConsolePage,
  type ConsoleLink,
  type ConsoleSection,
  type ConsoleViewer,
} from "./layout.js";
import type { ConsolePreferences } from "./preferences.js";

// Console refusal and error pages (ADR-008). They carry no
// internal detail: the status, what it means and where to go next. A failure's
// page also shows the reference that finds it in the log.

interface ErrorText {
  readonly message: string;
  readonly next: string;
  readonly title: string;
}

const clientErrorText: ErrorText = {
  message: "RemoteOps could not accept this request.",
  next: "Check the address, or start again from the console.",
  title: "The request was not valid",
};

const errorTexts: Readonly<Partial<Record<number, ErrorText>>> = {
  403: {
    message: "Your memberships do not allow this page or action.",
    next: "If you need it, ask an administrator of your organization.",
    title: "You do not have access",
  },
  404: {
    message: "It may not exist, or it may belong to an organization that you are not a member of.",
    next: "Check the link, or find the record in its list.",
    title: "Page not found",
  },
};

const serverErrorText: ErrorText = {
  message:
    "RemoteOps could not complete the request because of an error on its side. If you sent a form, its action may or may not have been recorded.",
  next: "Open the record and check its state before you try again.",
  title: "Something went wrong",
};

function head(title: string, status: number): Html {
  return html`<div class="head"><h1>${title}</h1><p class="code">HTTP ${status}, ${STATUS_CODES[status] ?? "Error"}</p></div>`;
}

export interface ConsoleErrorPage {
  readonly status: number;
  /** The signed-in user, when the request had one. */
  readonly viewer: ConsoleViewer | undefined;
  /** Where to go next; the console's home page by default. */
  readonly next?: ConsoleLink;
  /** Without a viewer, the browser's preferences still set the theme. */
  readonly preferences?: ConsolePreferences;
  /** A logged failure's reference. */
  readonly reference?: string | undefined;
}

/** The page for a `4xx` or `5xx` answer under `/dashboard`, other than `401`. */
export function renderConsoleErrorPage(page: ConsoleErrorPage): Html {
  const serverError = page.status >= 500;
  const text = serverError ? serverErrorText : (errorTexts[page.status] ?? clientErrorText);
  const next = page.next ?? consoleHome;
  const advice =
    page.reference === undefined
      ? text.next
      : html`${text.next} If you report the problem, include its reference: <code>${page.reference}</code>`;
  return renderConsolePage({
    main: html`${head(text.title, page.status)}${notice(serverError ? "bad" : "warn", text.message, advice)}<div class="actions section"><a class="btn btn-primary" href="${next.href}">${next.label}</a></div>`,
    title: text.title,
    viewer: page.viewer,
    ...(page.preferences === undefined ? {} : { preferences: page.preferences }),
  });
}

/**
 * The `401` page: a link to the sign-in, never a redirect, so the
 * authentication flows stay as they are.
 */
export function renderSignInRequiredPage(
  signInPath: string,
  preferences: ConsolePreferences,
): Html {
  return renderConsolePage({
    main: html`${head("Sign in to continue", 401)}${notice("info", "You are not signed in, or your session has ended.", "Sign in, then open the page again.")}<div class="actions section"><a class="btn btn-primary" href="${signInPath}">Sign in</a></div>`,
    preferences,
    title: "Sign in to continue",
    viewer: undefined,
  });
}

/** A page that a refused form leads back to. */
export interface RefusalLink extends ConsoleLink {
  /** The button's text, for example "Back to the remote job". */
  readonly back: string;
}

export interface ActionRefusalPage {
  /** The record's list. */
  readonly list: RefusalLink;
  readonly message: string;
  /** The record, when the viewer may see it. */
  readonly record: RefusalLink | undefined;
  readonly section: ConsoleSection;
  readonly status: number;
  readonly viewer: ConsoleViewer;
}

/** The page that a refused form answers with (ADR-008): why nothing was done. */
export function renderActionRefusalPage(page: ActionRefusalPage): Html {
  const title = "The action was not completed";
  const links =
    page.record === undefined
      ? html`<a class="btn btn-primary" href="${page.list.href}">${page.list.back}</a>`
      : html`<a class="btn btn-primary" href="${page.record.href}">${page.record.back}</a><a class="btn btn-secondary" href="${page.list.href}">${page.list.back}</a>`;
  const trail = page.record === undefined ? [page.list] : [page.list, page.record];
  return renderConsolePage({
    breadcrumbs: { current: "Action not completed", trail },
    main: html`${head(title, page.status)}${notice("warn", page.message)}<div class="actions section">${links}</div>`,
    section: page.section,
    title,
    viewer: page.viewer,
  });
}
