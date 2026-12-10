import { pageHead } from "./components.js";
import { html, type Html } from "./html.js";
import { consolePreferencesPath, renderConsolePage, type ConsoleViewer } from "./layout.js";
import { consoleTimeZones } from "./preferences.js";

// The preferences page (ADR-008): the theme and the time
// zone, saved in this browser by one form.

const themeChoices = [
  { body: "Follow this device's light or dark setting.", title: "System", value: "system" },
  { body: "Dark text on a light background.", title: "Light", value: "light" },
  { body: "Light text on a dark background.", title: "Dark", value: "dark" },
] as const;

function themeFieldset(viewer: ConsoleViewer): Html {
  const current = viewer.preferences.theme ?? "system";
  const choices = themeChoices.map((choice) => {
    const checked = choice.value === current ? html` checked` : html``;
    return html`<label class="choice"><input type="radio" name="theme" value="${choice.value}"${checked}><span class="choice-text"><span class="choice-title">${choice.title}</span><span class="choice-body">${choice.body}</span></span></label>`;
  });
  return html`<fieldset><legend>Theme</legend><div class="choices">${choices}</div></fieldset>`;
}

function timeZoneField(viewer: ConsoleViewer): Html {
  const current = viewer.times.timeZone;
  const options = consoleTimeZones.map((zone) => {
    const selected = zone === current ? html` selected` : html``;
    return html`<option value="${zone}"${selected}>${zone}</option>`;
  });
  return html`<div class="field"><label class="label" for="time-zone">Time zone</label><p class="hint" id="time-zone-hint">Every time in the console is shown in this zone, for example ${viewer.times.format(viewer.times.now)} now.</p><select id="time-zone" name="timeZone" aria-describedby="time-zone-hint">${options}</select></div>`;
}

export function renderPreferencesPage(viewer: ConsoleViewer): Html {
  return renderConsolePage({
    main: html`${pageHead(
      "Preferences",
      "They apply in this browser only. Signing out keeps them.",
    )}<form class="panel" method="post" action="${consolePreferencesPath}"><div class="form-grid">${themeFieldset(viewer)}${timeZoneField(viewer)}<div class="actions"><button class="btn btn-primary" type="submit">Save preferences</button></div></div></form>`,
    title: "Preferences",
    viewer,
  });
}
