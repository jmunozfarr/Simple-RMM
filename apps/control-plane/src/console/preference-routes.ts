import { z } from "zod";

import { acceptOnlyDashboardForms, readDashboardForm } from "../http/dashboard-forms.js";
import { emptyRequestSchema, type OperatorRouteScope } from "../http/operator-routes.js";
import { renderConsoleErrorPage } from "./error-pages.js";
import { consolePreferencesPath } from "./layout.js";
import { renderPreferencesPage } from "./preferences-page.js";
import { consolePreferencesCookie, isConsoleTimeZone } from "./preferences.js";
import { sendConsolePage, sendConsoleRedirect } from "./reply.js";

// The preferences page and its form (ADR-008). Both need a
// session, as every console page does, but no membership: a preference grants
// nothing and reads no organization's data. The form follows ADR-008: the
// session cookie and the exact Origin are checked before the body is read, it
// is URL-encoded with strict fields, and it answers 303.

const preferencesFormSchema = z
  .object({
    theme: z.enum(["dark", "light", "system"]),
    timeZone: z.string().refine(isConsoleTimeZone),
  })
  .strict();

const preferencesLink = { href: consolePreferencesPath, label: "Preferences" };

export function registerConsolePreferenceRoutes({
  consoleViewer,
  routes,
}: OperatorRouteScope): void {
  routes.get(consolePreferencesPath, async (request, reply) => {
    const viewer = await consoleViewer(request);
    if (!emptyRequestSchema.safeParse(request.query).success) {
      return sendConsolePage(reply, 400, renderConsoleErrorPage({ status: 400, viewer }));
    }
    return sendConsolePage(reply, 200, renderPreferencesPage(viewer));
  });

  routes.register((formRoutes, _options, done) => {
    acceptOnlyDashboardForms(formRoutes);

    formRoutes.post(consolePreferencesPath, async (request, reply) => {
      const fields = readDashboardForm(request.body, ["theme", "timeZone"]);
      const form = preferencesFormSchema.safeParse(
        fields === undefined ? null : Object.fromEntries(fields),
      );
      if (!emptyRequestSchema.safeParse(request.query).success || !form.success) {
        const viewer = await consoleViewer(request);
        return sendConsolePage(
          reply,
          400,
          renderConsoleErrorPage({ next: preferencesLink, status: 400, viewer }),
        );
      }

      reply.header(
        "Set-Cookie",
        consolePreferencesCookie({
          theme: form.data.theme === "system" ? undefined : form.data.theme,
          timeZone: form.data.timeZone,
        }),
      );
      return sendConsoleRedirect(reply, consolePreferencesPath);
    });

    done();
  });
}
