import { html, type Html } from "./html.js";
import type { ConsoleTimes } from "./times.js";

// Console components (ADR-008). Each returns escaped
// markup that uses the console stylesheet's classes.

/** The page's `h1`, with an optional sentence under it. */
export function pageHead(title: string, lede?: string): Html {
  return lede === undefined
    ? html`<div class="head"><h1>${title}</h1></div>`
    : html`<div class="head"><h1>${title}</h1><p class="lede">${lede}</p></div>`;
}

/** A part of a page under an `h2`, which names the section for assistive technology. */
export function pageSection(id: string, heading: string, body: Html): Html {
  return html`<section class="section" aria-labelledby="${id}"><div class="section-head"><h2 id="${id}">${heading}</h2></div>${body}</section>`;
}

export type DefinitionItem = readonly [term: string, description: Html | string];

export function definitionList(items: readonly DefinitionItem[]): Html {
  const entries = items.map(
    ([term, description]) => html`<div><dt>${term}</dt><dd>${description}</dd></div>`,
  );
  return html`<dl class="dl">${entries}</dl>`;
}

export interface DataTable {
  /** What the table lists, read only by assistive technology. */
  readonly caption: string;
  readonly columns: readonly string[];
  /** The column whose cell names the row. */
  readonly rowHeader: number;
  readonly rows: readonly (readonly (Html | string)[])[];
}

/**
 * A table whose rows stack into labelled lines on narrow screens. When it is
 * wider than the page, its container scrolls; the container is a named region
 * that takes the focus, so the keyboard can scroll it too (WCAG 2.1.1).
 */
export function dataTable(table: DataTable): Html {
  const head = table.columns.map((column) => html`<th scope="col">${column}</th>`);
  const rows = table.rows.map((cells) => {
    const rendered = cells.map((cell, index) => {
      const label = table.columns[index] ?? "";
      return index === table.rowHeader
        ? html`<th scope="row" data-l="${label}">${cell}</th>`
        : html`<td data-l="${label}">${cell}</td>`;
    });
    return html`<tr>${rendered}</tr>`;
  });
  return html`<div class="table-scroll" role="region" aria-label="${table.caption}" tabindex="0"><table class="table stack"><caption class="sr-only">${table.caption}</caption><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** What a list or section shows when it has nothing to show. */
export function emptyState(text: string): Html {
  return html`<div class="empty"><strong>${text}</strong></div>`;
}

export type NoticeTone = "bad" | "info" | "ok" | "warn";

/** A message in a tone; its shape, not only its colour, tells the tone. */
export function notice(tone: NoticeTone, title: string, text?: Html | string): Html {
  const detail = text === undefined ? html`` : html`<p>${text}</p>`;
  return html`<div class="notice tone-${tone}"><p class="notice-title">${title}</p>${detail}</div>`;
}

/** How recent the viewer's own action must be for its record's page to confirm it. */
export const ACTION_NOTICE_MILLISECONDS = 2 * 60 * 1000;

/**
 * ADR-008: a short notice of what the viewer did, with its time,
 * while the action is less than two minutes old. Callers take the action from
 * the record's history, so no link can show a notice for an action that did
 * not happen.
 */
export function actionNotice(times: ConsoleTimes, at: Date, tone: NoticeTone, text: string): Html {
  const age = times.now.getTime() - at.getTime();
  return age < 0 || age >= ACTION_NOTICE_MILLISECONDS
    ? html``
    : notice(tone, text, times.element(at));
}

export interface TextAreaField {
  readonly id: string;
  readonly label: string;
  readonly maxLength: number;
  readonly name: string;
  readonly required: boolean;
  /** Why the submitted value was refused, under the hint (ADR-008). */
  readonly error?: string;
  /** A sentence under the label, which the field refers to. */
  readonly hint?: string;
  /** Three when absent. */
  readonly rows?: number;
  /** The value to show again, after a refused form. */
  readonly value?: string;
}

/**
 * A labelled text area; the label says whether it is required. The field
 * refers to its hint and to its error, and an error marks it invalid.
 */
export function textAreaField(field: TextAreaField): Html {
  const requirement = field.required ? "(required)" : "(optional)";
  const required = field.required ? html` required` : html``;
  const label = html`<label class="label" for="${field.id}">${field.label} <span class="req">${requirement}</span></label>`;
  const hintId = `${field.id}-hint`;
  const errorId = `${field.id}-error`;
  const hint =
    field.hint === undefined ? html`` : html`<p class="hint" id="${hintId}">${field.hint}</p>`;
  const error =
    field.error === undefined
      ? html``
      : html`<p class="error-msg" id="${errorId}">${field.error}</p>`;
  const describedBy = [
    ...(field.hint === undefined ? [] : [hintId]),
    ...(field.error === undefined ? [] : [errorId]),
  ].join(" ");
  const description = describedBy === "" ? html`` : html` aria-describedby="${describedBy}"`;
  const invalid = field.error === undefined ? html`` : html` aria-invalid="true"`;
  return html`<div class="field">${label}${hint}${error}<textarea id="${field.id}" name="${field.name}" rows="${field.rows ?? 3}" maxlength="${field.maxLength}"${description}${invalid}${required}>${field.value ?? ""}</textarea></div>`;
}

export interface Choice {
  /** The lines under the title. */
  readonly body: readonly (Html | string)[];
  readonly title: string;
  readonly value: string;
}

export interface ChoiceGroup {
  readonly choices: readonly Choice[];
  /** Why the submitted choice was refused, under the hint (ADR-008). */
  readonly error: string | undefined;
  /** A sentence under the legend, which the group refers to. */
  readonly hint: string;
  /** Names the group's parts: its first choice is `<id>-1`. */
  readonly id: string;
  readonly legend: Html | string;
  readonly name: string;
  /** The value of the choice to show checked; none when it matches no choice. */
  readonly selected: string | undefined;
  /** Short choices go side by side where they fit. */
  readonly sideBySide: boolean;
}

/**
 * Radio buttons of which one must be chosen, each with a title and its
 * details. The group refers to its hint and to its error.
 */
export function choiceGroup(group: ChoiceGroup): Html {
  const hintId = `${group.id}-hint`;
  const errorId = `${group.id}-error`;
  const error =
    group.error === undefined
      ? html``
      : html`<p class="error-msg" id="${errorId}">${group.error}</p>`;
  const invalid = group.error === undefined ? html`` : html` class="is-invalid"`;
  const describedBy = group.error === undefined ? hintId : `${hintId} ${errorId}`;
  const choices = group.choices.map((choice, index) => {
    const checked = choice.value === group.selected ? html` checked` : html``;
    const body = choice.body.map((line) => html`<span class="choice-body">${line}</span>`);
    return html`<label class="choice"><input type="radio" id="${group.id}-${index + 1}" name="${group.name}" value="${choice.value}"${checked} required><span class="choice-text"><span class="choice-title">${choice.title}</span>${body}</span></label>`;
  });
  const layout = group.sideBySide ? "choices choices-2" : "choices";
  return html`<fieldset${invalid} aria-describedby="${describedBy}"><legend>${group.legend}</legend><p class="hint" id="${hintId}">${group.hint}</p>${error}<div class="${layout}">${choices}</div></fieldset>`;
}

export interface FieldError {
  /** The field that the link moves to: its id, or its group's first choice's id. */
  readonly fieldId: string;
  readonly message: string;
}

/**
 * The top of a refused form (ADR-008): what to fix, each linked
 * to its field, whose own message repeats it.
 */
export function errorSummary(errors: readonly FieldError[]): Html {
  const items = errors.map(
    (error) => html`<li><a href="#${error.fieldId}">${error.message}</a></li>`,
  );
  return html`<div class="notice tone-bad"><h2 class="notice-title">There is a problem</h2><ul>${items}</ul></div>`;
}

/** A state shown as text with a shape and a colour, never colour alone. */
export function badge(tone: BadgeTone, label: string): Html {
  return html`<span class="badge tone-${tone}">${label}</span>`;
}

export type BadgeTone = "bad" | "info" | "neutral" | "ok" | "warn";
