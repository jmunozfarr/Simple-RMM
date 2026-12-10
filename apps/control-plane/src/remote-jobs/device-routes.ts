import { TextDecoder } from "node:util";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import {
  isDeviceIngressUnavailable,
  sendDeviceIngressUnavailable,
} from "../device-ingress/admission.js";
import { DeviceRateLimitedError, sendDeviceRateLimited } from "../device-ingress/rate-limit.js";
import type { DeviceCredentialInput } from "../device-authentication/credential-context.js";
import { parseDeviceHeartbeatAuthorization } from "../device-heartbeat/authorization.js";
import { disposeHighEntropySecret } from "../device-registration/validation.js";
import { describeFailure } from "../http/operator-failures.js";
import type { DeviceJobService } from "./device-service.js";

// Device-facing remote job routes (ADR-005), on the device HTTPS listener.
// They authenticate with the device credential exactly as heartbeats do.

export const DEVICE_JOB_POLL_PATH = "/v1/device/jobs/poll";

const maximumBodyBytes = 1024;
const executionAttemptIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22,128}$/u);
const jobParamsSchema = z.object({ id: z.string().uuid() }).strict();
const startBodySchema = z.object({ executionAttemptId: executionAttemptIdSchema }).strict();
// ADR-005: `succeeded` and `failed` carry the structured result, which the
// service validates against the job's own result contract. `ambiguous` and
// `declined` carry none.
const reportedResultSchema = z
  .object({
    contract: z
      .object({
        key: z.string().min(1).max(128),
        revision: z.number().int().positive().max(2_147_483_647),
      })
      .strict(),
    data: z.unknown(),
  })
  .strict();
const outcomeBodySchema = z.union([
  z
    .object({
      executionAttemptId: executionAttemptIdSchema,
      outcome: z.enum(["succeeded", "failed"]),
      result: reportedResultSchema,
    })
    .strict(),
  z
    .object({ executionAttemptId: executionAttemptIdSchema, outcome: z.literal("ambiguous") })
    .strict(),
  z.object({ outcome: z.literal("declined") }).strict(),
]);

class DeviceJobInvalidRequestError extends Error {}

type DeviceJobLogger = Pick<FastifyInstance["log"], "error" | "info" | "warn">;

function credentialFrom(request: FastifyRequest): DeviceCredentialInput | undefined {
  const values: string[] = [];
  const rawHeaders = request.raw.rawHeaders;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (name?.toLowerCase() === "authorization" && value !== undefined) {
      values.push(value);
    }
  }
  return parseDeviceHeartbeatAuthorization(values);
}

/** Rejects query strings, chunked or encoded bodies, and anything but the exact framing expected. */
function hasDisallowedFraming(request: FastifyRequest, expectsJson: boolean): boolean {
  if (typeof request.raw.url !== "string" || request.raw.url.includes("?")) {
    return true;
  }

  let contentLengths = 0;
  let contentLength: string | undefined;
  let contentTypes = 0;
  let contentType: string | undefined;
  const rawHeaders = request.raw.rawHeaders;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]?.toLowerCase();
    const value = rawHeaders[index + 1];
    if (name === "transfer-encoding" || name === "content-encoding") {
      return true;
    }
    if (name === "content-length") {
      contentLengths += 1;
      contentLength = value;
    }
    if (name === "content-type") {
      contentTypes += 1;
      contentType = value;
    }
  }

  if (!expectsJson) {
    return (
      contentTypes > 0 || contentLengths > 1 || (contentLengths === 1 && contentLength !== "0")
    );
  }
  return (
    contentLengths !== 1 ||
    contentTypes !== 1 ||
    contentType !== "application/json" ||
    contentLength === undefined ||
    !/^[1-9][0-9]{0,3}$/u.test(contentLength) ||
    Number(contentLength) > maximumBodyBytes
  );
}

function sendAuthenticationFailure(reply: FastifyReply, logger: DeviceJobLogger): FastifyReply {
  logger.warn({ event: "device-job-authentication-failed" }, "device job authentication failed");
  reply.header("WWW-Authenticate", 'Bearer realm="remoteops"');
  return reply.code(401).send({ error: "unauthenticated" });
}

function sendInvalidRequest(reply: FastifyReply): FastifyReply {
  return reply.code(400).send({ error: "invalid request" });
}

export function registerDeviceJobRoutes(app: FastifyInstance, service: DeviceJobService): void {
  app.register((routes) => {
    routes.addContentTypeParser(
      "application/json",
      { bodyLimit: maximumBodyBytes, parseAs: "buffer" },
      (_request, body, done) => {
        try {
          done(null, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body as Buffer)));
        } catch {
          done(new DeviceJobInvalidRequestError());
        }
      },
    );

    routes.setErrorHandler((error, _request, reply) => {
      if (reply.sent) {
        return;
      }
      if (isDeviceIngressUnavailable(error)) {
        return sendDeviceIngressUnavailable(reply, routes.log, error);
      }
      if (error instanceof DeviceRateLimitedError) {
        return sendDeviceRateLimited(reply, routes.log, error.retryAfterSeconds);
      }
      if (error instanceof DeviceJobInvalidRequestError) {
        return sendInvalidRequest(reply);
      }
      const statusCode = (error as { statusCode?: unknown }).statusCode;
      if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
        return sendInvalidRequest(reply);
      }
      routes.log.error(
        { event: "device-job-internal-failure", ...describeFailure(error) },
        "device job internal failure",
      );
      return reply.code(500).send({ error: "internal server error" });
    });

    routes.post(DEVICE_JOB_POLL_PATH, async (request, reply) => {
      if (hasDisallowedFraming(request, false)) {
        return sendInvalidRequest(reply);
      }
      const credential = credentialFrom(request);
      if (credential === undefined) {
        return sendAuthenticationFailure(reply, routes.log);
      }

      const jobs = await service.poll(credential);
      if (jobs === undefined) {
        return sendAuthenticationFailure(reply, routes.log);
      }
      return reply.code(200).send({ jobs });
    });

    routes.post("/v1/device/jobs/:id/start", async (request, reply) => {
      if (hasDisallowedFraming(request, true)) {
        return sendInvalidRequest(reply);
      }
      const credential = credentialFrom(request);
      if (credential === undefined) {
        return sendAuthenticationFailure(reply, routes.log);
      }

      const params = jobParamsSchema.safeParse(request.params);
      const body = startBodySchema.safeParse(request.body);
      if (!params.success || !body.success) {
        disposeHighEntropySecret(credential.secret);
        return sendInvalidRequest(reply);
      }

      const decision = await service.start(
        credential,
        params.data.id,
        body.data.executionAttemptId,
      );
      if (decision === undefined) {
        return sendAuthenticationFailure(reply, routes.log);
      }
      routes.log.info(
        { event: `device-job-start-${decision.decision}` },
        `device job start ${decision.decision}`,
      );
      return reply.code(200).send(decision);
    });

    routes.post("/v1/device/jobs/:id/outcome", async (request, reply) => {
      if (hasDisallowedFraming(request, true)) {
        return sendInvalidRequest(reply);
      }
      const credential = credentialFrom(request);
      if (credential === undefined) {
        return sendAuthenticationFailure(reply, routes.log);
      }

      const params = jobParamsSchema.safeParse(request.params);
      const body = outcomeBodySchema.safeParse(request.body);
      if (!params.success || !body.success) {
        disposeHighEntropySecret(credential.secret);
        return sendInvalidRequest(reply);
      }

      const result = await service.reportOutcome(credential, params.data.id, body.data);
      switch (result) {
        case undefined:
          return sendAuthenticationFailure(reply, routes.log);
        case "recorded":
        case "unchanged":
          return reply.code(200).send({ outcome: body.data.outcome });
        case "conflict":
          return reply.code(409).send({ error: "conflict" });
        case "invalid-result":
          return sendInvalidRequest(reply);
        case "not-found":
          return reply.code(404).send({ error: "not found" });
      }
    });
  });
}
