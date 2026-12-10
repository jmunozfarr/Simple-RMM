import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import {
  isDeviceIngressUnavailable,
  sendDeviceIngressUnavailable,
} from "../device-ingress/admission.js";
import { DeviceRateLimitedError, sendDeviceRateLimited } from "../device-ingress/rate-limit.js";
import type { CanonicalUuid, HighEntropySecret } from "../device-registration/validation.js";
import { describeFailure } from "../http/operator-failures.js";
import { parseDeviceHeartbeatAuthorization } from "./authorization.js";

export type DeviceHeartbeatInput = Readonly<{
  readonly credentialId: CanonicalUuid;
  readonly secret: HighEntropySecret;
}>;

export interface DeviceHeartbeatService {
  record(input: DeviceHeartbeatInput): Promise<boolean>;
}

class DeviceHeartbeatAuthorizationError extends Error {}

function deviceHeartbeatHasDisallowedFraming(request: FastifyRequest): boolean {
  if (typeof request.raw.url !== "string" || request.raw.url.includes("?")) {
    return true;
  }

  const rawHeaders = request.raw.rawHeaders;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name === undefined) {
      continue;
    }

    const normalizedName = name.toLowerCase();
    if (normalizedName === "transfer-encoding") {
      return true;
    }

    if (normalizedName === "content-length" && value !== "0") {
      return true;
    }
  }

  return false;
}

function deviceHeartbeatAuthorizationHeaders(rawHeaders: readonly string[]): readonly string[] {
  const authorizationHeaders: string[] = [];

  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name?.toLowerCase() === "authorization" && value !== undefined) {
      authorizationHeaders.push(value);
    }
  }

  return authorizationHeaders;
}

function requireDeviceHeartbeatAuthorization(rawHeaders: readonly string[]): DeviceHeartbeatInput {
  const authorization = parseDeviceHeartbeatAuthorization(
    deviceHeartbeatAuthorizationHeaders(rawHeaders),
  );
  if (authorization === undefined) {
    throw new DeviceHeartbeatAuthorizationError();
  }

  return authorization;
}

function sendDeviceHeartbeatAuthenticationFailure(
  reply: FastifyReply,
  logger: Pick<FastifyBaseLogger, "warn">,
): FastifyReply {
  logger.warn(
    { event: "device-heartbeat-authentication-failed" },
    "device heartbeat authentication failed",
  );
  reply.header("WWW-Authenticate", 'Bearer realm="remoteops"');
  return reply.code(401).send({ error: "unauthenticated" });
}

export function registerDeviceHeartbeatRoutes(
  app: FastifyInstance,
  deviceHeartbeatService: DeviceHeartbeatService,
): void {
  app.register((heartbeatRoutes) => {
    heartbeatRoutes.setErrorHandler((error, _request, reply) => {
      if (reply.sent) {
        return;
      }
      if (isDeviceIngressUnavailable(error)) {
        return sendDeviceIngressUnavailable(reply, heartbeatRoutes.log, error);
      }
      if (error instanceof DeviceRateLimitedError) {
        return sendDeviceRateLimited(reply, heartbeatRoutes.log, error.retryAfterSeconds);
      }

      heartbeatRoutes.log.error(
        { event: "device-heartbeat-internal-failure", ...describeFailure(error) },
        "device heartbeat internal failure",
      );
      return reply.code(500).send({ error: "internal server error" });
    });

    heartbeatRoutes.addHook("onRequest", (request, reply, done) => {
      if (deviceHeartbeatHasDisallowedFraming(request)) {
        sendDeviceHeartbeatAuthenticationFailure(reply, heartbeatRoutes.log);
        return;
      }

      done();
    });

    heartbeatRoutes.post("/v1/device/heartbeat", async (request, reply) => {
      let input: DeviceHeartbeatInput;
      try {
        input = requireDeviceHeartbeatAuthorization(request.raw.rawHeaders);
      } catch (error) {
        if (error instanceof DeviceHeartbeatAuthorizationError) {
          return sendDeviceHeartbeatAuthenticationFailure(reply, heartbeatRoutes.log);
        }

        throw error;
      }

      const accepted = await deviceHeartbeatService.record(input);
      if (!accepted) {
        return sendDeviceHeartbeatAuthenticationFailure(reply, heartbeatRoutes.log);
      }

      heartbeatRoutes.log.info({ event: "device-heartbeat-accepted" }, "device heartbeat accepted");
      return reply.code(204).send();
    });
  });
}
