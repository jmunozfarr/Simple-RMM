import { TextDecoder } from "node:util";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import {
  isDeviceIngressUnavailable,
  sendDeviceIngressUnavailable,
} from "../device-ingress/admission.js";
import { DeviceRateLimitedError, sendDeviceRateLimited } from "../device-ingress/rate-limit.js";
import { parseDeviceHeartbeatAuthorization } from "../device-heartbeat/authorization.js";
import { disposeHighEntropySecret } from "../device-registration/validation.js";
import { describeFailure } from "../http/operator-failures.js";
import type {
  DeviceHealthCredentialInput,
  DeviceHealthService,
  DeviceHealthSnapshotInput,
} from "./service.js";

const maximumHealthPayloadBytes = 512;
const deviceHealthBodySchema = z
  .object({
    version: z.literal(1),
    service: z
      .object({
        state: z.enum(["healthy", "degraded", "unhealthy"]),
      })
      .strict(),
  })
  .strict();

class DeviceHealthAuthorizationError extends Error {}
class DeviceHealthInvalidRequestError extends Error {}
class DeviceHealthPayloadTooLargeError extends Error {}

type DeviceHealthLogger = Pick<FastifyInstance["log"], "error" | "info" | "warn">;

type DeviceHealthRouteService = Pick<DeviceHealthService, "record">;

type DeviceHealthRequestData = Readonly<{
  readonly credential: DeviceHealthCredentialInput;
}>;

function authorizationHeaders(rawHeaders: readonly string[]): readonly string[] {
  const values: string[] = [];

  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name?.toLowerCase() === "authorization" && value !== undefined) {
      values.push(value);
    }
  }

  return values;
}

function requireAuthorization(rawHeaders: readonly string[]): DeviceHealthCredentialInput {
  const authorization = parseDeviceHeartbeatAuthorization(authorizationHeaders(rawHeaders));
  if (authorization === undefined) {
    throw new DeviceHealthAuthorizationError();
  }

  return authorization;
}

function framingFailure(request: FastifyRequest): "invalid" | "too-large" | undefined {
  if (typeof request.raw.url !== "string" || request.raw.url.includes("?")) {
    return "invalid";
  }

  let contentLengthCount = 0;
  let contentLengthTooLarge = false;
  let contentTypeCount = 0;
  let exactJsonContentType = false;
  for (let index = 0; index < request.raw.rawHeaders.length; index += 2) {
    const name = request.raw.rawHeaders[index];
    const value = request.raw.rawHeaders[index + 1];
    if (name === undefined || value === undefined) {
      continue;
    }

    switch (name.toLowerCase()) {
      case "content-encoding":
        return "invalid";
      case "content-length": {
        contentLengthCount += 1;
        if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) {
          return "invalid";
        }
        if (Number(value) > maximumHealthPayloadBytes) {
          contentLengthTooLarge = true;
        }
        break;
      }
      case "content-type":
        contentTypeCount += 1;
        exactJsonContentType = value === "application/json";
        break;
      default:
        break;
    }
  }

  if (contentLengthCount > 1 || contentTypeCount !== 1 || !exactJsonContentType) {
    return "invalid";
  }

  if (contentLengthTooLarge) {
    return "too-large";
  }

  return undefined;
}

function sendAuthenticationFailure(reply: FastifyReply, logger: DeviceHealthLogger): FastifyReply {
  logger.warn(
    { event: "device-health-authentication-failed" },
    "device health authentication failed",
  );
  reply.header("WWW-Authenticate", 'Bearer realm="remoteops"');
  return reply.code(401).send({ error: "unauthenticated" });
}

function sendInvalidRequest(reply: FastifyReply, logger: DeviceHealthLogger): FastifyReply {
  logger.warn({ event: "device-health-invalid-request" }, "device health request was invalid");
  return reply.code(400).send({ error: "invalid request" });
}

function sendPayloadTooLarge(reply: FastifyReply, logger: DeviceHealthLogger): FastifyReply {
  logger.warn({ event: "device-health-payload-too-large" }, "device health payload was too large");
  return reply.code(413).send({ error: "payload too large" });
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }

  return typeof error.code === "string" ? error.code : undefined;
}

function parseBody(body: unknown): DeviceHealthSnapshotInput {
  const parsed = deviceHealthBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new DeviceHealthInvalidRequestError();
  }

  return {
    schemaVersion: parsed.data.version,
    serviceState: parsed.data.service.state,
  };
}

export function registerDeviceHealthRoutes(
  app: FastifyInstance,
  service: DeviceHealthRouteService,
): void {
  app.register((healthRoutes) => {
    const requestData = new WeakMap<FastifyRequest, DeviceHealthRequestData>();

    function discardRequestCredential(request: FastifyRequest): void {
      const data = requestData.get(request);
      requestData.delete(request);
      if (data !== undefined) {
        disposeHighEntropySecret(data.credential.secret);
      }
    }

    healthRoutes.addContentTypeParser(
      "application/json",
      { bodyLimit: maximumHealthPayloadBytes, parseAs: "buffer" },
      (_request, body, done) => {
        if (!Buffer.isBuffer(body)) {
          done(new DeviceHealthInvalidRequestError());
          return;
        }

        try {
          const decoded = new TextDecoder("utf-8", { fatal: true }).decode(body);
          done(null, JSON.parse(decoded));
        } catch {
          done(new DeviceHealthInvalidRequestError());
        }
      },
    );

    healthRoutes.setErrorHandler((error, request, reply) => {
      if (reply.sent) {
        return;
      }

      discardRequestCredential(request);
      if (isDeviceIngressUnavailable(error)) {
        return sendDeviceIngressUnavailable(reply, healthRoutes.log, error);
      }
      if (error instanceof DeviceRateLimitedError) {
        return sendDeviceRateLimited(reply, healthRoutes.log, error.retryAfterSeconds);
      }
      if (error instanceof DeviceHealthInvalidRequestError) {
        return sendInvalidRequest(reply, healthRoutes.log);
      }
      if (
        error instanceof DeviceHealthPayloadTooLargeError ||
        errorCode(error) === "FST_ERR_CTP_BODY_TOO_LARGE"
      ) {
        return sendPayloadTooLarge(reply, healthRoutes.log);
      }

      healthRoutes.log.error(
        { event: "device-health-internal-failure", ...describeFailure(error) },
        "device health internal failure",
      );
      return reply.code(500).send({ error: "internal server error" });
    });

    healthRoutes.addHook("onRequest", (request, reply, done) => {
      let credential: DeviceHealthCredentialInput;
      try {
        credential = requireAuthorization(request.raw.rawHeaders);
      } catch (error) {
        if (error instanceof DeviceHealthAuthorizationError) {
          sendAuthenticationFailure(reply, healthRoutes.log);
          return;
        }

        done(error instanceof Error ? error : new Error("device health authorization failed"));
        return;
      }

      const failure = framingFailure(request);
      if (failure === "invalid") {
        disposeHighEntropySecret(credential.secret);
        sendInvalidRequest(reply, healthRoutes.log);
        return;
      }
      if (failure === "too-large") {
        disposeHighEntropySecret(credential.secret);
        sendPayloadTooLarge(reply, healthRoutes.log);
        return;
      }

      requestData.set(request, { credential });
      done();
    });

    healthRoutes.post("/v1/device/health", async (request, reply) => {
      const data = requestData.get(request);
      requestData.delete(request);
      if (data === undefined) {
        return sendAuthenticationFailure(reply, healthRoutes.log);
      }

      let snapshot: DeviceHealthSnapshotInput;
      try {
        snapshot = parseBody(request.body);
      } catch (error) {
        disposeHighEntropySecret(data.credential.secret);
        if (error instanceof DeviceHealthInvalidRequestError) {
          return sendInvalidRequest(reply, healthRoutes.log);
        }
        throw error;
      }

      const accepted = await service.record(data.credential, snapshot);
      if (!accepted) {
        return sendAuthenticationFailure(reply, healthRoutes.log);
      }

      healthRoutes.log.info({ event: "device-health-accepted" }, "device health accepted");
      return reply.code(204).send();
    });
  });
}
