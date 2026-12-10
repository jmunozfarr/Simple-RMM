# Operator console design

The operator console is the browser interface of RemoteOps. It answers the
three questions of a technical service team (`vision.md`): which device is
affected, whether it is reachable, and which bounded maintenance can fix it,
with evidence of what was done. Who may do what is in
`personas-and-permissions.md`. How the console is built, secured and tested,
accessibility included, is in ADR-008.

## Context of use

Operators and administrators work mostly at a desk. In the field, a
technician checks a device or a job from a tablet or a phone. The console is
designed for the desktop first and works at tablet and phone widths. It is in
English only.

## Key journeys

1. **Check the fleet.** Which devices are offline, unknown or unhealthy,
   across my organizations? A device's page shows its asset and site, its
   last heartbeat, its health, its asset's unresolved incidents and its
   recent jobs.
2. **Handle an incident.** Record one from the device's page, acknowledge it,
   resolve it, and read its history.
3. **Request maintenance.** From a device's page, choose a runbook, seeing its
   summary and whether it needs approval, and how long the job may wait to
   start: 1, 4, 8 or 24 hours, 4 by default. Confirm, and land on the new job.
4. **Review.** An administrator finds the jobs waiting for their approval on
   the overview, opens one, and approves or rejects it.
5. **Follow a job to its end.** Its states over time, its result and, if its
   outcome is unknown or it expired after starting, its resolution with what
   was found on the asset.
6. **Look back.** The history of a job or an incident: who did what, and
   when.

Onboarding (sites, assets, registration material) and credential revocation
and recovery are JSON routes for administrators, outside the console.
Membership administration does not exist yet.

## Navigation

- Every page has a skip link, a header and a footer. The header holds the
  product name, which leads to the overview, the primary navigation, and the
  signed-in user's name with "Sign out".
- The primary navigation is **Overview**, **Devices**, **Incidents**,
  **Remote jobs** and **Runbooks**. The overview is the home page for every
  role, and where sign-in lands.
- A record's page has breadcrumbs back to its list.
- A member of several organizations can narrow each list to one of them,
  with links. It is a view filter: the server decides what is listed.
- The footer says which time zone the times are in and links to
  **Preferences**, where the viewer chooses the theme (System, Light or Dark)
  and the time zone. The choices live in a cookie in that browser.

The overview shows what needs attention in the viewer's organizations: the
fleet's presence and health, as bars with their counts in text; the jobs
waiting for the viewer's approval, or, for someone who reviews nowhere, their
own requests still waiting; the jobs waiting for a resolution; the devices
that are not online; and the unresolved incidents. Each part says how many
there are and links onwards. Nothing on it acts.

## Wording

- **Names before identifiers.** Lists and headings show names, and a device
  is known by its asset. Identifiers appear only on a record's page, in a
  collapsed "Identifiers" section at its end.
- **Times** are in the viewer's time zone, UTC until they choose one, with how
  long ago or until, for example "5 Dec 2026, 15:03 CET · 5 min ago". The
  `<time>` element keeps the exact UTC value.
- **Consequences before buttons.** A form says what happens before its
  buttons, for example: "Otherwise the device runs it the next time it polls.
  Once it starts, it cannot be revoked."
- **After an action,** the record's page opens with a notice of what the
  viewer did, such as "You approved this job."
- **States** have plain labels. A job's or an incident's page also shows
  what its state means.

| Stored state | Label | Meaning |
| --- | --- | --- |
| `pending_approval` | Waiting for approval | Another administrator must approve it |
| `eligible` | Ready | The device picks it up the next time it polls |
| `claimed` | Picked up | The device has it and has not started |
| `execution_started` | Running | The device started it; it can no longer be revoked |
| `succeeded` | Succeeded | The device reported success and a result |
| `failed` | Failed | The device reported failure and a result |
| `ambiguous` | Outcome unknown | The device could not tell whether it took effect |
| `declined` | Declined | The device has no adapter for this runbook |
| `rejected` | Rejected | An administrator did not approve it |
| `revoked` | Revoked | Withdrawn before it started |
| `resolved` | Resolved | An administrator recorded what was found on the asset |
| `open` (incident) | Open | Recorded, nobody has taken it |
| `acknowledged` (incident) | Acknowledged | Someone is working on it |
| `resolved` (incident) | Resolved | Closed |
| `online`, `offline`, `unknown` | Online, Offline, Unknown | The device's presence (ADR-004) |
| `healthy`, `degraded`, `unhealthy` | Healthy, Degraded, Unhealthy | The device's last health report; "No report" without one |

## Principles

1. **Status first.** Lists and pages lead with state, in text and colour
   together, never colour alone.
2. **Tenancy visible.** A list shows each row's organization when the viewer
   belongs to several and has not narrowed it to one. A record's page names
   its organization.
3. **Care with consequential actions.** Approve, reject, revoke and resolve
   live on the record's page, after its details, never as one click in a
   list. Reviewing is one form, with Approve, Reject and an optional reason.
   Revoking has its own form, with an optional reason, and resolving its own,
   with a required one. An incident's transitions are the buttons of one form.
4. **Server-rendered, without JavaScript.** Every page and form works without
   script, behind a strict Content Security Policy (ADR-008).
5. **Quiet.** A sober, neutral look for operational work, in a light and a
   dark theme, with colour kept for states.
6. **Accessible.** WCAG 2.2 level AA in both themes, with the keyboard alone
   and at phone widths. ADR-008 says how it is checked.
