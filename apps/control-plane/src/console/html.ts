// Console markup (ADR-008). Pages are built only with the `html`
// tag below. Every interpolated value is escaped unless it is already an `Html`
// fragment, and only the tag creates fragments, so a missed escape is a type
// error rather than an injection.

const fragmentKey = Symbol("console html fragment");

/** Markup that the `html` tag built, with every interpolated value escaped. */
export class Html {
  readonly #markup: string;

  constructor(key: typeof fragmentKey, markup: string) {
    if (key !== fragmentKey) {
      throw new TypeError("Html fragments are created only by the html tag");
    }
    this.#markup = markup;
  }

  toString(): string {
    return this.#markup;
  }
}

/** What a template may interpolate: text and numbers are escaped, fragments are not. */
export type HtmlValue = Html | string | number | readonly Html[];

const escapes: Readonly<Record<string, string>> = {
  '"': "&quot;",
  "&": "&amp;",
  "'": "&#39;",
  "<": "&lt;",
  ">": "&gt;",
};

function escapeText(value: string): string {
  return value.replace(/[&<>"']/g, (character) => escapes[character] ?? character);
}

// The types allow only HtmlValue; at run time anything else is escaped as text.
function renderValue(value: unknown): string {
  if (value instanceof Html) {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(renderValue).join("");
  }
  return escapeText(String(value));
}

// Where an interpolated value lands, followed through the template's static
// parts: element content, inside a tag, or a quoted attribute value.
type MarkupContext = "double-quoted" | "single-quoted" | "tag" | "text";

function contextAfter(context: MarkupContext, markup: string): MarkupContext {
  let current = context;
  for (const character of markup) {
    switch (current) {
      case "text":
        if (character === "<") {
          current = "tag";
        }
        break;
      case "tag":
        if (character === '"') {
          current = "double-quoted";
        } else if (character === "'") {
          current = "single-quoted";
        } else if (character === ">") {
          current = "text";
        }
        break;
      case "double-quoted":
        if (character === '"') {
          current = "tag";
        }
        break;
      case "single-quoted":
        if (character === "'") {
          current = "tag";
        }
        break;
    }
  }
  return current;
}

/**
 * Builds a fragment from a template whose static parts are trusted markup.
 * Text goes only into element content or a quoted attribute value, where
 * escaping protects it. Inside a tag, outside quotes, escaping cannot stop a
 * value from adding attributes, so the tag accepts only a fragment there, and
 * never an unquoted attribute value.
 */
export function html(strings: TemplateStringsArray, ...values: readonly HtmlValue[]): Html {
  let markup = strings[0] ?? "";
  let context = contextAfter("text", markup);
  values.forEach((value, index) => {
    if (/=\s*$/.test(strings[index] ?? "")) {
      throw new TypeError("an interpolated attribute value must be quoted");
    }
    if (context === "tag" && !(value instanceof Html)) {
      throw new TypeError("text goes only into element content or a quoted attribute value");
    }
    const following = strings[index + 1] ?? "";
    markup += renderValue(value) + following;
    context = contextAfter(context, following);
  });
  return new Html(fragmentKey, markup);
}
