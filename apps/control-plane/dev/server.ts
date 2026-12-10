import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { FastifyInstance } from "fastify";

import { createApp } from "../src/app.js";
import {
  CONTROL_PLANE_TLS_CERTIFICATE_PATH,
  startControlPlaneServer,
  type StartControlPlaneServerOverrides,
} from "../src/server.js";
import {
  createDevelopmentSessions,
  DEVELOPMENT_SIGN_IN_PATH,
  registerDevelopmentSignInRoutes,
} from "./sign-in.js";

// Development entrypoint (ADR-011). It is compiled into dist-dev/ only. It reuses
// the production server wiring and replaces only the trusted principal resolver,
// and the console's sign-in link (ADR-008).

export class DevelopmentStartupRefusedError extends Error {}

export interface DevelopmentConfiguration {
  readonly origin: string;
}

export function loadDevelopmentConfiguration(
  environment: NodeJS.ProcessEnv,
): DevelopmentConfiguration {
  if (environment.REMOTEOPS_DEVELOPMENT_ENVIRONMENT !== "local") {
    throw new DevelopmentStartupRefusedError(
      "development sign-in requires REMOTEOPS_DEVELOPMENT_ENVIRONMENT=local",
    );
  }
  if (Object.keys(environment).some((name) => name.startsWith("REMOTEOPS_OPERATOR_"))) {
    throw new DevelopmentStartupRefusedError(
      "development sign-in refuses to start with operator OIDC configuration",
    );
  }

  const origin = environment.REMOTEOPS_DEVELOPMENT_ORIGIN;
  const port = /^https:\/\/localhost:([1-9][0-9]{0,4})$/.exec(origin ?? "")?.[1];
  if (origin === undefined || port === undefined || Number(port) > 65_535) {
    throw new DevelopmentStartupRefusedError(
      "REMOTEOPS_DEVELOPMENT_ORIGIN must be https://localhost:<port>",
    );
  }

  return { origin };
}

export function requireUnexpiredCertificate(certificate: Buffer, now: Date): void {
  if (new X509Certificate(certificate).validToDate.getTime() <= now.getTime()) {
    throw new DevelopmentStartupRefusedError(
      "the development TLS certificate has expired; run ./scripts/control-plane rotate-heartbeat-certificates",
    );
  }
}

export async function startDevelopmentControlPlaneServer(
  overrides: StartControlPlaneServerOverrides = {},
): Promise<FastifyInstance> {
  const configuration = loadDevelopmentConfiguration(overrides.environment ?? process.env);
  const readFile = overrides.readFile ?? ((path: string): Buffer => readFileSync(path));
  requireUnexpiredCertificate(readFile(CONTROL_PLANE_TLS_CERTIFICATE_PATH), new Date());

  const sessions = createDevelopmentSessions(configuration.origin);
  const appFactory = overrides.appFactory ?? createApp;

  return startControlPlaneServer({
    ...overrides,
    appFactory: (dependencies, options) => {
      const app = appFactory(
        {
          ...dependencies,
          consoleSignInPath: DEVELOPMENT_SIGN_IN_PATH,
          trustedPrincipalResolver: sessions.resolvePrincipal,
        },
        options,
      );
      registerDevelopmentSignInRoutes(app, { origin: configuration.origin, sessions });
      return app;
    },
    // Operator OIDC stays disabled: development sign-in is the only way in.
    environment: {},
    readFile,
  });
}

async function startAsMainModule(): Promise<void> {
  try {
    const app = await startDevelopmentControlPlaneServer();
    let close: Promise<void> | undefined;
    const closeSafely = (): Promise<void> => {
      close ??= app.close().catch(() => undefined);
      return close;
    };

    process.once("SIGINT", () => {
      void closeSafely();
    });
    process.once("SIGTERM", () => {
      void closeSafely();
    });
  } catch (error) {
    process.stderr.write(
      error instanceof DevelopmentStartupRefusedError
        ? `development control-plane startup refused: ${error.message}\n`
        : "development control-plane startup failed\n",
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  void startAsMainModule();
}
