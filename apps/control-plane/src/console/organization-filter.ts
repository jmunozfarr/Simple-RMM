import { z } from "zod";

import type { ReadableOrganization } from "../organization-membership/readable-organizations.js";
import { html, type Html } from "./html.js";

// A list narrowed to one of the viewer's organizations (ADR-008; console
// design): `?organization=<id>`, offered as links only to
// members of several organizations. The server reads the list with the
// membership predicate, then keeps the chosen organization's records.

/** A list's query: nothing, or one organization. */
export const organizationFilterQuerySchema = z
  .object({ organization: z.string().uuid().optional() })
  .strict();

export interface OrganizationFilter<Item> {
  /** How many records each organization has, by organization identifier. */
  readonly counts: ReadonlyMap<string, number>;
  /** The records shown: all of them, or the chosen organization's. */
  readonly items: readonly Item[];
  readonly organizations: readonly ReadableOrganization[];
  readonly selected: ReadableOrganization | undefined;
  readonly total: number;
}

/**
 * The organization that the query chose, among the viewer's: `selected` is
 * undefined for all of them. Undefined when it is not one of the viewer's;
 * the caller then answers 404, as for an organization that does not exist,
 * before reading any record.
 */
export function chooseOrganization(
  organizations: readonly ReadableOrganization[],
  organizationId: string | undefined,
): { readonly selected: ReadableOrganization | undefined } | undefined {
  if (organizationId === undefined) {
    return { selected: undefined };
  }
  const selected = organizations.find((organization) => organization.id === organizationId);
  return selected === undefined ? undefined : { selected };
}

/** The records of the chosen organization, or all of them, with each organization's count. */
export function narrowToOrganization<Item>(
  all: readonly Item[],
  organizationOf: (item: Item) => string,
  organizations: readonly ReadableOrganization[],
  selected: ReadableOrganization | undefined,
): OrganizationFilter<Item> {
  const counts = new Map<string, number>();
  for (const item of all) {
    const organizationId = organizationOf(item);
    counts.set(organizationId, (counts.get(organizationId) ?? 0) + 1);
  }
  return {
    counts,
    items:
      selected === undefined ? all : all.filter((item) => organizationOf(item) === selected.id),
    organizations,
    selected,
    total: all.length,
  };
}

/** Whether the list's rows show their organization: the viewer has several, and none is chosen. */
export function showsOrganization(filter: OrganizationFilter<unknown>): boolean {
  return filter.organizations.length > 1 && filter.selected === undefined;
}

export function organizationFilterPath(path: string, organizationId: string): string {
  return `${path}?organization=${encodeURIComponent(organizationId)}`;
}

function filterLink(href: string, label: string, count: number, current: boolean): Html {
  const currentAttribute = current ? html` aria-current="page"` : html``;
  return html`<li><a href="${href}"${currentAttribute}>${label} <span class="n">${count}</span></a></li>`;
}

/** The filter's links, with counts; nothing for a member of one organization. */
export function organizationFilterLinks(path: string, filter: OrganizationFilter<unknown>): Html {
  if (filter.organizations.length < 2) {
    return html``;
  }
  const links = [
    filterLink(path, "All organizations", filter.total, filter.selected === undefined),
    ...filter.organizations.map((organization) =>
      filterLink(
        organizationFilterPath(path, organization.id),
        organization.name,
        filter.counts.get(organization.id) ?? 0,
        filter.selected?.id === organization.id,
      ),
    ),
  ];
  return html`<nav class="filter" aria-label="Organization"><span class="filter-label">Organization</span><ul>${links}</ul></nav>`;
}
