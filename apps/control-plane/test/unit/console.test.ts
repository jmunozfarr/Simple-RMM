import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import type { QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import {
  createApp,
  type ControlPlaneDependencies,
  type DevicePresenceReadRepository,
} from "../../src/app.js";
import {
  choiceGroup,
  dataTable,
  errorSummary,
  textAreaField,
} from "../../src/console/components.js";
import { renderConsoleErrorPage, renderSignInRequiredPage } from "../../src/console/error-pages.js";
import { Html, html } from "../../src/console/html.js";
import {
  createConsoleViewer,
  renderConsolePage,
  type ConsolePage,
} from "../../src/console/layout.js";
import {
  consolePreferencesCookie,
  defaultConsolePreferences,
  readConsolePreferences,
} from "../../src/console/preferences.js";
import { ConsoleTimes, relativeTime } from "../../src/console/times.js";
import { CONSOLE_CONTENT_SECURITY_POLICY } from "../../src/console/reply.js";
import { consoleStylesheet } from "../../src/console/stylesheet.js";
import { UserDirectory } from "../../src/organization-membership/user-directory.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { MembershipDatabase } from "./support.js";

const principalId = "11111111-1111-4111-8111-111111111111";
const stylesheetSource = readFileSync(new URL("../../src/console/console.css", import.meta.url));

function createConsoleApp(
  options: {
    consoleSignInPath?: string;
    hasMembership?: boolean;
    presences?: DevicePresenceReadRepository;
    principal?: string;
    resolvedPrincipals?: string[];
    userDirectory?: ControlPlaneDependencies["userDirectory"];
  } = {},
) {
  return createApp({
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: createMembershipAuthorizationPolicy(
      new MembershipDatabase(options.hasMembership ?? true),
    ),
    ...(options.consoleSignInPath === undefined
      ? {}
      : { consoleSignInPath: options.consoleSignInPath }),
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    devicePresenceRepository: options.presences ?? {
      findByDeviceId: () => Promise.resolve(undefined),
      findWithNames: () => Promise.resolve(undefined),
      list: () => Promise.resolve([]),
      listViewerOrganizations: () => Promise.resolve([]),
      listWithNames: () => Promise.resolve([]),
    },
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: (request) => {
      options.resolvedPrincipals?.push(request.url);
      return options.principal;
    },
    ...(options.userDirectory === undefined ? {} : { userDirectory: options.userDirectory }),
  });
}

function countOf(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

describe("console html tag (ADR-008)", () => {
  it("escapes every interpolated text and number", () => {
    const value = `<script>alert("x")</script> & 'y'`;
    expect(html`<p title="${value}">${value} ${42}</p>`.toString()).toBe(
      '<p title="&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;">' +
        "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39; 42</p>",
    );
  });

  it("inserts fragments and lists of fragments without escaping them again", () => {
    const items = ["a&b", "<c>"].map((item) => html`<li>${item}</li>`);
    expect(html`<ul>${items}</ul>${html`<b>${"&"}</b>`}`.toString()).toBe(
      "<ul><li>a&amp;b</li><li>&lt;c&gt;</li></ul><b>&amp;</b>",
    );
  });

  it("escapes, at run time, a value that the types do not allow", () => {
    const smuggled = ["<i>", { toString: () => "<b>" }] as unknown as readonly Html[];
    expect(html`${smuggled}`.toString()).toBe("&lt;i&gt;&lt;b&gt;");
  });

  it("refuses an unquoted attribute value, which escaping cannot protect", () => {
    expect(() => html`<a href=${"x onmouseover=alert(1)"}>`).toThrow(TypeError);
    expect(() => html`<a href= ${"x"}>`).toThrow(TypeError);
    expect(() => html`<a href=/x/${"y formaction=/z"}>`).toThrow(TypeError);
    expect(() => html`<a href=${html`x`}>`).toThrow(TypeError);
  });

  it("accepts text inside a tag only in a quoted attribute value", () => {
    expect(() => html`<textarea ${"formaction=/dashboard autofocus"}></textarea>`).toThrow(
      TypeError,
    );
    expect(() => html`<p class="a" ${42}>`).toThrow(TypeError);
    expect(
      html`<p class='${"x' y"}' title="${'a"b'}"${html` hidden`}>${"don't"}</p>`.toString(),
    ).toBe("<p class='x&#39; y' title=\"a&quot;b\" hidden>don&#39;t</p>");
    // A quote in element content does not open an attribute value.
    expect(html`<p>it's</p><p class="${"<"}">${">"}</p>`.toString()).toBe(
      '<p>it\'s</p><p class="&lt;">&gt;</p>',
    );
  });

  it("creates fragments only through the tag", () => {
    const construct = Html as unknown as new (key: symbol, markup: string) => Html;
    expect(() => new construct(Symbol("console html fragment"), "<script>")).toThrow(TypeError);
  });
});

describe("console layout and components (ADR-008)", () => {
  const page: ConsolePage = {
    breadcrumbs: {
      current: "Remote job",
      trail: [{ href: "/dashboard/remote-jobs", label: "Remote jobs" }],
    },
    main: html`<div class="head"><h1>Remote job</h1></div>`,
    section: "remote-jobs",
    title: "Remote job <1>",
    viewer: createConsoleViewer("Morgan <Mixed>", defaultConsolePreferences, new Date()),
  };

  it("gives every page a skip link, landmarks, the stylesheet and one main heading", () => {
    const document = renderConsolePage(page).toString();

    expect(document.startsWith('<!doctype html>\n<html lang="en">')).toBe(true);
    expect(document).toContain("<title>Remote job &lt;1&gt; · RemoteOps</title>");
    expect(document).toContain(`<link rel="stylesheet" href="${consoleStylesheet().path}">`);
    expect(document).toMatch(/<body>\n<a class="skip" href="#main">Skip to main content<\/a>/);
    expect(document).toContain('<main id="main" class="page">');
    expect(document).toContain('<nav class="primary" aria-label="Primary">');
    expect(document).toContain('<nav class="crumbs" aria-label="Breadcrumb">');
    expect(document).toContain('<footer class="foot">');
    expect(countOf(document, /<h1\b/g)).toBe(1);
    expect(countOf(document, /<main\b/g)).toBe(1);
    expect(document).toContain('<span class="user-name">Morgan &lt;Mixed&gt;</span>');
    expect(document).toContain('<form method="post" action="/auth/logout">');
    // Nothing runs and nothing loads from elsewhere.
    expect(document).not.toMatch(/<script\b|\sstyle=|\son[a-z]+=|https?:/i);
  });

  it("marks the current page in the navigation, or its section on a record's page", () => {
    const record = renderConsolePage(page).toString();
    expect(record).toContain(
      '<a href="/dashboard/remote-jobs" aria-current="true">Remote jobs</a>',
    );
    expect(record).toContain('<span aria-current="page">Remote job</span>');

    const list = renderConsolePage({
      main: page.main,
      section: "remote-jobs",
      title: "Remote jobs",
      viewer: page.viewer,
    }).toString();
    expect(list).toContain('<a href="/dashboard/remote-jobs" aria-current="page">Remote jobs</a>');
    expect(list).toContain('<a href="/dashboard/incidents">Incidents</a>');
    expect(list).not.toContain("Breadcrumb");
  });

  it("offers the five sections of the console design, in their order, the overview first", () => {
    const overview = renderConsolePage({
      main: html`<div class="head"><h1>Overview</h1></div>`,
      section: "overview",
      title: "Overview",
      viewer: page.viewer,
    }).toString();
    expect(overview).toContain(
      '<nav class="primary" aria-label="Primary"><ul><li><a href="/dashboard" aria-current="page">Overview</a></li><li><a href="/dashboard/devices">Devices</a></li><li><a href="/dashboard/incidents">Incidents</a></li><li><a href="/dashboard/remote-jobs">Remote jobs</a></li><li><a href="/dashboard/runbooks">Runbooks</a></li></ul></nav>',
    );
    // The brand leads home too.
    expect(overview).toContain('<a class="brand" href="/dashboard">');
  });

  it("shows only the brand, without navigation, sign-out or footer, when nobody is signed in", () => {
    const document = renderConsolePage({ ...page, viewer: undefined }).toString();
    expect(document).not.toContain('aria-label="Primary"');
    expect(document).not.toContain("/auth/logout");
    expect(document).not.toContain("<footer");
    expect(document).toContain('<span class="brand">');
  });

  it("labels each table cell for the stacked layout, names each row, and lets the keyboard scroll it", () => {
    const table = dataTable({
      caption: "Jobs",
      columns: ["Job", "State"],
      rowHeader: 0,
      rows: [[html`<a href="/x">x</a>`, "ready"]],
    }).toString();
    expect(table).toContain(
      '<div class="table-scroll" role="region" aria-label="Jobs" tabindex="0"><table class="table stack"><caption class="sr-only">Jobs</caption>',
    );
    expect(table).toContain('<th scope="row" data-l="Job"><a href="/x">x</a></th>');
    expect(table).toContain('<td data-l="State">ready</td>');
  });

  it("ties each text area to its label, which says whether it is required", () => {
    const field = textAreaField({
      id: "reject-reason",
      label: "Rejection reason",
      maxLength: 1024,
      name: "reason",
      required: false,
    }).toString();
    expect(field).toContain(
      '<label class="label" for="reject-reason">Rejection reason <span class="req">(optional)</span></label>',
    );
    expect(field).toContain(
      '<textarea id="reject-reason" name="reason" rows="3" maxlength="1024">',
    );
  });

  it("ties a refused text area to its hint and its error, and shows its value again", () => {
    const field = textAreaField({
      error: "Describe <what> is happening.",
      hint: "Up to 1,024 characters.",
      id: "summary",
      label: "What is happening?",
      maxLength: 1024,
      name: "summary",
      required: true,
      rows: 5,
      value: "A </textarea> & more",
    }).toString();
    expect(field).toBe(
      '<div class="field"><label class="label" for="summary">What is happening? <span class="req">(required)</span></label><p class="hint" id="summary-hint">Up to 1,024 characters.</p><p class="error-msg" id="summary-error">Describe &lt;what&gt; is happening.</p><textarea id="summary" name="summary" rows="5" maxlength="1024" aria-describedby="summary-hint summary-error" aria-invalid="true" required>A &lt;/textarea&gt; &amp; more</textarea></div>',
    );
  });

  it("groups radio buttons under their legend, with the hint and the chosen one", () => {
    const choices = [
      { body: ["Restarts <it>.", html`Until <time>17:40</time>`], title: "A & B", value: "a:1" },
      { body: [], title: "C", value: 'c"2' },
    ];
    const group = choiceGroup({
      choices,
      error: undefined,
      hint: "Only <these>.",
      id: "runbook",
      legend: html`Runbook <span class="req">(required)</span>`,
      name: "choice",
      selected: 'c"2',
      sideBySide: false,
    }).toString();
    expect(group).toBe(
      '<fieldset aria-describedby="runbook-hint"><legend>Runbook <span class="req">(required)</span></legend><p class="hint" id="runbook-hint">Only &lt;these&gt;.</p><div class="choices">' +
        '<label class="choice"><input type="radio" id="runbook-1" name="choice" value="a:1" required><span class="choice-text"><span class="choice-title">A &amp; B</span><span class="choice-body">Restarts &lt;it&gt;.</span><span class="choice-body">Until <time>17:40</time></span></span></label>' +
        '<label class="choice"><input type="radio" id="runbook-2" name="choice" value="c&quot;2" checked required><span class="choice-text"><span class="choice-title">C</span></span></label>' +
        "</div></fieldset>",
    );

    // A refused group says why, and a value that is not a choice checks none.
    const refused = choiceGroup({
      choices,
      error: "Choose <one>.",
      hint: "Until then.",
      id: "expiry",
      legend: "Expiry",
      name: "expiry",
      selected: "withdrawn",
      sideBySide: true,
    }).toString();
    expect(refused).toContain(
      '<fieldset class="is-invalid" aria-describedby="expiry-hint expiry-error"><legend>Expiry</legend><p class="hint" id="expiry-hint">Until then.</p><p class="error-msg" id="expiry-error">Choose &lt;one&gt;.</p><div class="choices choices-2">',
    );
    expect(refused).not.toContain(" checked");
  });

  it("links each problem of a refused form to its field", () => {
    const summary = errorSummary([
      { fieldId: "summary", message: "Describe <what> is happening." },
    ]).toString();
    expect(summary).toBe(
      '<div class="notice tone-bad"><h2 class="notice-title">There is a problem</h2><ul><li><a href="#summary">Describe &lt;what&gt; is happening.</a></li></ul></div>',
    );
  });

  it("writes error pages with their status and no internal detail", () => {
    const notFound = renderConsoleErrorPage({ status: 404, viewer: undefined }).toString();
    expect(notFound).toContain("<h1>Page not found</h1>");
    expect(notFound).toContain('<p class="code">HTTP 404, Not Found</p>');
    expect(notFound).toContain('<a class="btn btn-primary" href="/dashboard">Overview</a>');

    const tooLarge = renderConsoleErrorPage({ status: 413, viewer: undefined }).toString();
    expect(tooLarge).toContain("<h1>The request was not valid</h1>");
    expect(tooLarge).toContain("HTTP 413, Payload Too Large");

    const signIn = renderSignInRequiredPage("/dev/login", defaultConsolePreferences).toString();
    expect(signIn).toContain("<h1>Sign in to continue</h1>");
    expect(signIn).toContain('<a class="btn btn-primary" href="/dev/login">Sign in</a>');
  });
});

describe("console stylesheet (ADR-008)", () => {
  it("loads nothing: no import, URL, font or other origin", () => {
    const stylesheet = stylesheetSource.toString("utf8");
    expect(stylesheet).not.toMatch(/@import|@font-face|url\(|https?:|\/\//i);
  });

  it("is served publicly from memory under its digest, with a year of immutable caching", async () => {
    const resolvedPrincipals: string[] = [];
    const app = createConsoleApp({ resolvedPrincipals });
    try {
      const { path } = consoleStylesheet();
      const digest = createHash("sha256").update(stylesheetSource).digest("hex");
      expect(path).toBe(`/static/console.${digest.slice(0, 16)}.css`);

      const response = await app.inject({ method: "GET", url: path });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("text/css; charset=utf-8");
      expect(response.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.rawPayload.equals(stylesheetSource)).toBe(true);
      // The stylesheet needs no session: the sign-in and 401 pages use it.
      expect(resolvedPrincipals).toEqual([]);

      for (const url of [
        "/static/console.0000000000000000.css",
        "/static/console.css",
        "/static/../src/console/console.css",
      ]) {
        expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(404);
      }
    } finally {
      await app.close();
    }
  });
});

describe("console answers under /dashboard (ADR-008)", () => {
  it("answers a request without a session with the 401 page and its sign-in link", async () => {
    const production = createConsoleApp();
    const development = createConsoleApp({ consoleSignInPath: "/dev/login" });
    try {
      const page = await production.inject({ method: "GET", url: "/dashboard/devices" });
      expect(page.statusCode).toBe(401);
      expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(page.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      expect(page.headers["cache-control"]).toBe("no-store");
      expect(page.headers.location).toBeUndefined();
      expect(page.body).toContain('<a class="btn btn-primary" href="/auth/login">Sign in</a>');

      const development401 = await development.inject({ method: "GET", url: "/dashboard/devices" });
      expect(development401.statusCode).toBe(401);
      expect(development401.body).toContain(
        '<a class="btn btn-primary" href="/dev/login">Sign in</a>',
      );

      // The JSON routes keep their JSON answers.
      const json = await production.inject({ method: "GET", url: "/device-presences" });
      expect(json.statusCode).toBe(401);
      expect(json.json()).toEqual({ error: "unauthenticated" });
    } finally {
      await Promise.all([production.close(), development.close()]);
    }
  });

  it("answers an unknown path under /dashboard with the console's 404 page", async () => {
    const app = createConsoleApp({ principal: principalId });
    try {
      for (const [method, url] of [
        ["GET", "/dashboard/unknown"],
        ["GET", "/dashboard/remote-jobs/22222222-2222-4222-8222-222222222222/approve"],
        ["DELETE", "/dashboard"],
      ] as const) {
        const response = await app.inject({ method, url });
        expect(response.statusCode, url).toBe(404);
        expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
        expect(response.body).toContain("<h1>Page not found</h1>");
      }
      // Elsewhere an unknown path keeps the framework's JSON answer.
      const elsewhere = await app.inject({ method: "GET", url: "/unknown" });
      expect(elsewhere.statusCode).toBe(404);
      expect(elsewhere.headers["content-type"]).toMatch(/^application\/json/);
    } finally {
      await app.close();
    }
  });

  it("shows the signed-in user's own name, escaped, in the header of pages and refusals", async () => {
    const lookups: string[] = [];
    const userDirectory = {
      findDisplayName: (userId: string) => {
        lookups.push(userId);
        return Promise.resolve("Ana <Admin>");
      },
    };
    const member = createConsoleApp({ principal: principalId, userDirectory });
    const nonMember = createConsoleApp({
      hasMembership: false,
      principal: principalId,
      userDirectory,
    });
    try {
      const page = await member.inject({ method: "GET", url: "/dashboard/devices" });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('<span class="user-name">Ana &lt;Admin&gt;</span>');

      const forbidden = await nonMember.inject({ method: "GET", url: "/dashboard/devices" });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.body).toContain("<h1>You do not have access</h1>");
      expect(forbidden.body).toContain('<span class="user-name">Ana &lt;Admin&gt;</span>');
      expect(lookups).toEqual([principalId, principalId]);
    } finally {
      await Promise.all([member.close(), nonMember.close()]);
    }
  });

  it("answers a failure with the 500 page, which reads nothing more and reveals nothing", async () => {
    const lookups: string[] = [];
    const app = createConsoleApp({
      presences: {
        findByDeviceId: () => Promise.resolve(undefined),
        findWithNames: () => Promise.resolve(undefined),
        list: () => Promise.resolve([]),
        listViewerOrganizations: () => Promise.resolve([]),
        listWithNames: () => Promise.reject(new Error("pool exhausted at db.internal:5432")),
      },
      principal: principalId,
      userDirectory: {
        findDisplayName: (userId: string) => {
          lookups.push(userId);
          return Promise.resolve("Ana Admin");
        },
      },
    });
    try {
      const response = await app.inject({ method: "GET", url: "/dashboard/devices" });
      expect(response.statusCode).toBe(500);
      expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      expect(response.body).toContain("<h1>Something went wrong</h1>");
      expect(response.body).toContain("/auth/logout");
      expect(response.body).not.toContain("pool exhausted");
      expect(response.body).not.toContain("db.internal");
      // The page's own read looked the name up once; the error page did not again.
      expect(lookups).toEqual([principalId]);
    } finally {
      await app.close();
    }
  });
});

describe("user directory", () => {
  it("reads only the requested user's display name", async () => {
    const queries: { text: string; values: unknown[] | undefined }[] = [];
    const directory = new UserDirectory({
      query<Row extends QueryResultRow>(text: string, values?: unknown[]) {
        queries.push({ text, values });
        const rows = (values?.[0] === principalId
          ? [{ display_name: "Ana Admin" }]
          : []) as unknown as Row[];
        return Promise.resolve({
          command: "SELECT",
          fields: [],
          oid: 0,
          rowCount: rows.length,
          rows,
        });
      },
    });

    await expect(directory.findDisplayName(principalId)).resolves.toBe("Ana Admin");
    await expect(
      directory.findDisplayName("22222222-2222-4222-8222-222222222222"),
    ).resolves.toBeUndefined();
    expect(queries[0]).toEqual({
      text: "SELECT display_name FROM remoteops.users WHERE id = $1",
      values: [principalId],
    });
  });
});

describe("console times (ADR-008)", () => {
  const now = new Date("2026-12-05T15:40:00Z");

  it("says how long ago or until, and nothing beyond 30 days", () => {
    const at = (offsetMinutes: number) => new Date(now.getTime() + offsetMinutes * 60_000);
    expect(relativeTime(at(0.5), now)).toBe("now");
    expect(relativeTime(at(-12), now)).toBe("12 min ago");
    expect(relativeTime(at(228), now)).toBe("in 3 h 48 min");
    expect(relativeTime(at(-120), now)).toBe("2 h ago");
    expect(relativeTime(at(-1_440), now)).toBe("1 day ago");
    expect(relativeTime(at(3 * 1_440 + 5), now)).toBe("in 3 days");
    expect(relativeTime(at(-30 * 1_440), now)).toBeUndefined();
  });

  it("writes a time in the viewer's zone and keeps the UTC value in the element", () => {
    const requested = new Date("2026-12-05T15:28:00Z");
    expect(new ConsoleTimes("Europe/Madrid", now).element(requested).toString()).toBe(
      '<time datetime="2026-12-05T15:28:00.000Z">5 Dec 2026, 16:28 CET</time>' +
        '<span class="muted"> · 12 min ago</span>',
    );
    expect(new ConsoleTimes("UTC", now).format(requested)).toBe("5 Dec 2026, 15:28 UTC");
    expect(new ConsoleTimes("Asia/Kolkata", now).format(requested)).toBe(
      "5 Dec 2026, 20:58 GMT+5:30",
    );
  });

  it("writes a moment close to the page's as its time of day, with the day when it is another", () => {
    const inHours = (hours: number) => new Date(now.getTime() + hours * 60 * 60_000);
    const madrid = new ConsoleTimes("Europe/Madrid", now);
    expect(madrid.timeOfDay(inHours(4))).toBe("20:40 CET");
    expect(madrid.timeOfDay(inHours(8))).toBe("00:40 CET, 6 Dec");
    expect(madrid.timeOfDay(inHours(24))).toBe("16:40 CET, 6 Dec");
    // The day is the viewer's: in UTC the same moment is still today.
    expect(new ConsoleTimes("UTC", now).timeOfDay(inHours(8))).toBe("23:40 UTC");
  });
});

describe("console preference cookie (ADR-008)", () => {
  const name = "__Host-remoteops-preferences";

  it("reads a valid cookie among others", () => {
    expect(readConsolePreferences(`a=1; ${name}=theme=dark&timeZone=Europe%2FMadrid; b=2`)).toEqual(
      { theme: "dark", timeZone: "Europe/Madrid" },
    );
    expect(readConsolePreferences(`${name}=timeZone=UTC`)).toEqual({
      theme: undefined,
      timeZone: "UTC",
    });
  });

  it("ignores a value that is not one of the choices, ambiguous or too long", () => {
    for (const header of [
      undefined,
      "",
      `${name}=theme=blue&timeZone=Mars%2FOlympus`,
      `${name}=theme=dark&theme=light`,
      `${name}=theme=dark; ${name}=theme=light`,
      `${name}=theme=dark&x=${"a".repeat(300)}`,
      `other-${name}=theme=dark`,
    ]) {
      expect(readConsolePreferences(header), header).toEqual(defaultConsolePreferences);
    }
    expect(readConsolePreferences(`${name}=theme=light&timeZone=Nowhere`)).toEqual({
      theme: "light",
      timeZone: undefined,
    });
  });

  it("stores the choices for a year, and removes the cookie for the defaults", () => {
    const attributes = "Path=/; Secure; HttpOnly; SameSite=Strict";
    expect(consolePreferencesCookie({ theme: "light", timeZone: "America/New_York" })).toBe(
      `${name}=theme=light&timeZone=America%2FNew_York; Max-Age=31536000; ${attributes}`,
    );
    expect(consolePreferencesCookie({ theme: undefined, timeZone: "UTC" })).toBe(
      `${name}=; Max-Age=0; ${attributes}`,
    );
  });
});

describe("console preferences page (ADR-008)", () => {
  const cookie = "__Host-remoteops-preferences=theme=dark&timeZone=Europe%2FMadrid";
  const formHeaders = { "content-type": "application/x-www-form-urlencoded" };

  it("applies the theme and the time zone to every page, with or without a session", async () => {
    const app = createConsoleApp({ principal: principalId });
    const anonymous = createConsoleApp();
    try {
      const page = await app.inject({
        headers: { cookie },
        method: "GET",
        url: "/dashboard/devices",
      });
      expect(page.body).toContain('<html lang="en" data-theme="dark">');
      expect(page.body).toContain(
        'Times are in your time zone, Europe/Madrid. Change it or the theme in <a href="/dashboard/preferences">Preferences</a>.',
      );

      const plain = await app.inject({ method: "GET", url: "/dashboard/devices" });
      expect(plain.body).toContain('<html lang="en">');
      expect(plain.body).toContain(
        'Times are in UTC. Choose your time zone and theme in <a href="/dashboard/preferences">Preferences</a>.',
      );

      for (const url of ["/dashboard/devices", "/dashboard/unknown"]) {
        const response = await anonymous.inject({ headers: { cookie }, method: "GET", url });
        expect(response.body, url).toContain('<html lang="en" data-theme="dark">');
      }
    } finally {
      await Promise.all([app.close(), anonymous.close()]);
    }
  });

  it("shows the current choices, without needing a membership", async () => {
    // A preference grants nothing and reads no organization's data.
    const app = createConsoleApp({ hasMembership: false, principal: principalId });
    try {
      const page = await app.inject({
        headers: { cookie },
        method: "GET",
        url: "/dashboard/preferences",
      });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      expect(page.body).toContain(
        '<form class="panel" method="post" action="/dashboard/preferences">',
      );
      expect(page.body).toContain('<input type="radio" name="theme" value="dark" checked>');
      expect(page.body).toContain('<input type="radio" name="theme" value="system">');
      expect(page.body).toContain('<label class="label" for="time-zone">Time zone</label>');
      expect(page.body).toContain('<option value="Europe/Madrid" selected>Europe/Madrid</option>');
      expect(page.body).toContain('<option value="UTC">UTC</option>');
      expect(countOf(page.body, /<option /g)).toBe(1 + Intl.supportedValuesOf("timeZone").length);

      const fresh = await app.inject({ method: "GET", url: "/dashboard/preferences" });
      expect(fresh.body).toContain('<input type="radio" name="theme" value="system" checked>');
      expect(fresh.body).toContain('<option value="UTC" selected>UTC</option>');
    } finally {
      await app.close();
    }
  });

  it("saves a valid form in the cookie and answers 303 to the page", async () => {
    const app = createConsoleApp({ principal: principalId });
    try {
      const saved = await app.inject({
        headers: formHeaders,
        method: "POST",
        payload: "theme=light&timeZone=America%2FNew_York",
        url: "/dashboard/preferences",
      });
      expect(saved.statusCode).toBe(303);
      expect(saved.headers.location).toBe("/dashboard/preferences");
      expect(saved.headers["cache-control"]).toBe("no-store");
      expect(saved.headers["set-cookie"]).toMatch(
        /^__Host-remoteops-preferences=theme=light&timeZone=America%2FNew_York; Max-Age=31536000;/,
      );

      const reset = await app.inject({
        headers: formHeaders,
        method: "POST",
        payload: "theme=system&timeZone=UTC",
        url: "/dashboard/preferences",
      });
      expect(reset.statusCode).toBe(303);
      expect(reset.headers["set-cookie"]).toMatch(/^__Host-remoteops-preferences=; Max-Age=0;/);
    } finally {
      await app.close();
    }
  });

  it("refuses an invalid form, or one without a session, and sets nothing", async () => {
    const app = createConsoleApp({ principal: principalId });
    const anonymous = createConsoleApp();
    try {
      for (const payload of [
        "theme=blue&timeZone=UTC",
        "theme=dark&timeZone=Mars%2FOlympus",
        "theme=dark",
        "theme=dark&theme=light&timeZone=UTC",
        "theme=dark&timeZone=UTC&extra=1",
        "",
      ]) {
        const refused = await app.inject({
          headers: formHeaders,
          method: "POST",
          payload,
          url: "/dashboard/preferences",
        });
        expect(refused.statusCode, payload).toBe(400);
        expect(refused.headers["set-cookie"], payload).toBeUndefined();
        expect(refused.body).toContain('<a class="btn btn-primary" href="/dashboard/preferences">');
      }

      const json = await app.inject({
        headers: { "content-type": "application/json" },
        method: "POST",
        payload: { theme: "dark", timeZone: "UTC" },
        url: "/dashboard/preferences?x=1",
      });
      expect(json.statusCode).toBe(415);
      expect(json.headers["set-cookie"]).toBeUndefined();

      const query = await app.inject({
        headers: formHeaders,
        method: "POST",
        payload: "theme=dark&timeZone=UTC",
        url: "/dashboard/preferences?theme=light",
      });
      expect(query.statusCode).toBe(400);

      const unauthenticated = await anonymous.inject({
        headers: formHeaders,
        method: "POST",
        payload: "theme=dark&timeZone=UTC",
        url: "/dashboard/preferences",
      });
      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.headers["set-cookie"]).toBeUndefined();
    } finally {
      await Promise.all([app.close(), anonymous.close()]);
    }
  });
});
