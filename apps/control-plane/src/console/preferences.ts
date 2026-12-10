// The console's preferences (ADR-008): the theme and the time
// zone, kept in one cookie in the browser. The cookie grants nothing, so it is
// not signed; every read checks it, and a value that is not one of the choices
// is ignored.

export type ConsoleTheme = "dark" | "light";

export interface ConsolePreferences {
  /** Undefined follows the system's theme. */
  readonly theme: ConsoleTheme | undefined;
  /** An IANA time zone, or UTC. Undefined shows UTC. */
  readonly timeZone: string | undefined;
}

export const defaultConsolePreferences: ConsolePreferences = {
  theme: undefined,
  timeZone: undefined,
};

export const CONSOLE_PREFERENCES_COOKIE_NAME = "__Host-remoteops-preferences";

const COOKIE_LIFETIME_SECONDS = 365 * 24 * 60 * 60;

// A valid value is at most about 60 characters; anything longer is ignored.
const COOKIE_VALUE_LIMIT = 256;

/** The zones offered and accepted: UTC first, then those that Node.js knows. */
export const consoleTimeZones: readonly string[] = ["UTC", ...Intl.supportedValuesOf("timeZone")];

const knownTimeZones: ReadonlySet<string> = new Set(consoleTimeZones);

export function isConsoleTimeZone(value: string): boolean {
  return knownTimeZones.has(value);
}

export function isConsoleTheme(value: string): value is ConsoleTheme {
  return value === "dark" || value === "light";
}

function cookieValue(cookieHeader: string | undefined): string | undefined {
  if (cookieHeader === undefined) {
    return undefined;
  }
  const values = cookieHeader
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${CONSOLE_PREFERENCES_COOKIE_NAME}=`))
    .map((pair) => pair.slice(CONSOLE_PREFERENCES_COOKIE_NAME.length + 1));
  // Two cookies of this name make the choice ambiguous: use neither.
  return values.length === 1 ? values[0] : undefined;
}

/** Reads the preferences from a request's `Cookie` header. */
export function readConsolePreferences(cookieHeader: string | undefined): ConsolePreferences {
  const value = cookieValue(cookieHeader);
  if (value === undefined || value.length > COOKIE_VALUE_LIMIT) {
    return defaultConsolePreferences;
  }

  const fields = new URLSearchParams(value);
  const theme = onlyValue(fields, "theme");
  const timeZone = onlyValue(fields, "timeZone");
  return {
    theme: theme !== undefined && isConsoleTheme(theme) ? theme : undefined,
    timeZone: timeZone !== undefined && isConsoleTimeZone(timeZone) ? timeZone : undefined,
  };
}

function onlyValue(fields: URLSearchParams, name: string): string | undefined {
  const values = fields.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

/**
 * The `Set-Cookie` value that stores the preferences for a year, or removes
 * the cookie when they are the defaults.
 */
export function consolePreferencesCookie(preferences: ConsolePreferences): string {
  const fields = new URLSearchParams();
  if (preferences.theme !== undefined) {
    fields.set("theme", preferences.theme);
  }
  if (preferences.timeZone !== undefined && preferences.timeZone !== "UTC") {
    fields.set("timeZone", preferences.timeZone);
  }
  const value = fields.toString();
  const lifetime = value === "" ? 0 : COOKIE_LIFETIME_SECONDS;
  return `${CONSOLE_PREFERENCES_COOKIE_NAME}=${value}; Max-Age=${lifetime}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}
