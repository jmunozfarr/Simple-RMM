import { html, type Html } from "./html.js";

// Times in the console (ADR-008): in the user's time zone, as
// "5 Dec 2026, 15:03 CET · 5 min ago". The `<time>` element keeps the UTC
// value, and the relative part is computed when the page is rendered.

// The parts that each way of writing a time shows.
const dayParts = { day: "numeric", month: "short" } as const;
const timeParts = {
  hour: "2-digit",
  hourCycle: "h23",
  minute: "2-digit",
  timeZoneName: "short",
} as const;
const styles = {
  day: dayParts,
  full: { ...dayParts, ...timeParts, year: "numeric" },
  timeOfDay: timeParts,
} as const;

const formats = new Map<string, Intl.DateTimeFormat>();

function formatFor(style: keyof typeof styles, timeZone: string): Intl.DateTimeFormat {
  const key = `${style} ${timeZone}`;
  let format = formats.get(key);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-GB", { ...styles[style], timeZone });
    formats.set(key, format);
  }
  return format;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago, or how long until; nothing beyond 30 days, where the date says enough. */
export function relativeTime(value: Date, now: Date): string | undefined {
  const difference = value.getTime() - now.getTime();
  const distance = Math.abs(difference);
  let span: string;
  if (distance < MINUTE) {
    return "now";
  } else if (distance < HOUR) {
    span = `${Math.floor(distance / MINUTE)} min`;
  } else if (distance < DAY) {
    const hours = Math.floor(distance / HOUR);
    const minutes = Math.floor((distance % HOUR) / MINUTE);
    span = minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
  } else if (distance < 30 * DAY) {
    const days = Math.floor(distance / DAY);
    span = days === 1 ? "1 day" : `${days} days`;
  } else {
    return undefined;
  }
  return difference < 0 ? `${span} ago` : `in ${span}`;
}

/** Writes the times of one page, in one time zone, relative to one moment. */
export class ConsoleTimes {
  constructor(
    /** An IANA time zone or UTC, already checked. */
    readonly timeZone: string,
    readonly now: Date,
  ) {}

  /** The time as text in the page's time zone. */
  format(value: Date): string {
    return formatFor("full", this.timeZone).format(value);
  }

  /**
   * A moment close to the page's, as its time of day: "17:40 CET", and the day
   * too when it is another one: "00:40 CET, 6 Dec".
   */
  timeOfDay(value: Date): string {
    const time = formatFor("timeOfDay", this.timeZone).format(value);
    const days = formatFor("day", this.timeZone);
    const valueDay = days.format(value);
    return valueDay === days.format(this.now) ? time : `${time}, ${valueDay}`;
  }

  /** A `<time>` element carrying the UTC value, then how long ago it was. */
  element(value: Date): Html {
    const relative = relativeTime(value, this.now);
    const suffix =
      relative === undefined ? html`` : html`<span class="muted"> · ${relative}</span>`;
    return html`<time datetime="${value.toISOString()}">${this.format(value)}</time>${suffix}`;
  }
}
