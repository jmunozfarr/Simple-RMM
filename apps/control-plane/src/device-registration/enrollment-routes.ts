import { TextDecoder } from "node:util";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import {
  isDeviceIngressUnavailable,
  sendDeviceIngressUnavailable,
} from "../device-ingress/admission.js";
import { parseDeviceHeartbeatAuthorization } from "../device-heartbeat/authorization.js";
import { describeFailure } from "../http/operator-failures.js";
import {
  InitialDeviceEnrollmentDeniedError,
  type DeviceEnrollmentCompletion,
  type InitialDeviceEnrollmentInput,
} from "./enroll-device.js";
import {
  disposeHighEntropySecret,
  parseCanonicalUuid,
  parseEnrollmentAttemptId,
  parseHighEntropySecret,
  type CanonicalUuid,
  type EnrollmentAttemptId,
  type HighEntropySecret,
} from "./validation.js";

export const DEVICE_ENROLLMENT_PATH = "/v1/device/enrollment";

const maximumEnrollmentPayloadBytes = 1024;
const base64UrlSecretPattern = /^[A-Za-z0-9_-]{43,171}$/u;

const enrollmentBodySchema = z
  .object({
    enrollmentAttemptId: z.string(),
    deviceCredentialSecret: z.string(),
    assetId: z.string().optional(),
  })
  .strict();

class DeviceEnrollmentAuthorizationError extends Error {}
class DeviceEnrollmentInvalidRequestError extends Error {}

type DeviceEnrollmentLogger = Pick<FastifyInstance["log"], "error" | "info" | "warn">;

export interface DeviceEnrollmentRouteService {
  completeWithOutcome(input: InitialDeviceEnrollmentInput): Promise<DeviceEnrollmentCompletion>;
}

type EnrollmentMaterial = Readonly<{
  readonly materialSelector: CanonicalUuid;
  readonly registrationSecret: HighEntropySecret;
}>;

type EnrollmentBody = Readonly<{
  readonly assetIdHint?: CanonicalUuid;
  readonly deviceCredentialSecret: HighEntropySecret;
  readonly enrollmentAttemptId: EnrollmentAttemptId;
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

// Registration material shares the device credential grammar:
// `Bearer <material selector UUID>.<base64url secret of 32-128 bytes>`.
function requireMaterial(rawHeaders: readonly string[]): EnrollmentMaterial {
  const authorization = parseDeviceHeartbeatAuthorization(authorizationHeaders(rawHeaders));
  if (authorization === undefined) {
    throw new DeviceEnrollmentAuthorizationError();
  }

  return {
    materialSelector: authorization.credentialId,
    registrationSecret: authorization.secret,
  };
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
      case "transfer-encoding":
        return "invalid";
      case "content-length": {
        contentLengthCount += 1;
        if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) {
          return "invalid";
        }
        if (Number(value) > maximumEnrollmentPayloadBytes) {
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

  if (contentLengthCount !== 1 || contentTypeCount !== 1 || !exactJsonContentType) {
    return "invalid";
  }
  if (contentLengthTooLarge) {
    return "too-large";
  }
  return undefined;
}

function decodeDeviceCredentialSecret(value: string): HighEntropySecret {
  if (!base64UrlSecretPattern.test(value)) {
    throw new DeviceEnrollmentInvalidRequestError();
  }

  const decoded = Buffer.from(value, "base64url");
  try {
    if (decoded.toString("base64url") !== value) {
      throw new DeviceEnrollmentInvalidRequestError();
    }
    return parseHighEntropySecret(decoded);
  } catch {
    throw new DeviceEnrollmentInvalidRequestError();
  } finally {
    decoded.fill(0);
  }
}

function parseBody(body: unknown): EnrollmentBody {
  const parsed = enrollmentBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new DeviceEnrollmentInvalidRequestError();
  }

  let enrollmentAttemptId: EnrollmentAttemptId;
  let assetIdHint: CanonicalUuid | undefined;
  try {
    enrollmentAttemptId = parseEnrollmentAttemptId(parsed.data.enrollmentAttemptId);
    assetIdHint =
      parsed.data.assetId === undefined ? undefined : parseCanonicalUuid(parsed.data.assetId);
  } catch {
    throw new DeviceEnrollmentInvalidRequestError();
  }

  // Decode the secret last, so earlier validation failures never hold secret material.
  const deviceCredentialSecret = decodeDeviceCredentialSecret(parsed.data.deviceCredentialSecret);
  return assetIdHint === undefined
    ? { deviceCredentialSecret, enrollmentAttemptId }
    : { assetIdHint, deviceCredentialSecret, enrollmentAttemptId };
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }

  const { code } = error;
  return typeof code === "string" ? code : undefined;
}

function sendAuthenticationFailure(
  reply: FastifyReply,
  logger: DeviceEnrollmentLogger,
): FastifyReply {
  logger.warn(
    { event: "device-enrollment-authentication-failed" },
    "device enrollment authentication failed",
  );
  reply.header("WWW-Authenticate", 'Bearer realm="remoteops"');
  return reply.code(401).send({ error: "unauthenticated" });
}

function sendInvalidRequest(reply: FastifyReply, logger: DeviceEnrollmentLogger): FastifyReply {
  logger.warn(
    { event: "device-enrollment-invalid-request" },
    "device enrollment request was invalid",
  );
  return reply.code(400).send({ error: "invalid request" });
}

function sendPayloadTooLarge(reply: FastifyReply, logger: DeviceEnrollmentLogger): FastifyReply {
  logger.warn(
    { event: "device-enrollment-payload-too-large" },
    "device enrollment payload was too large",
  );
  return reply.code(413).send({ error: "payload too large" });
}

export function registerDeviceEnrollmentRoutes(
  app: FastifyInstance,
  service: DeviceEnrollmentRouteService,
): void {
  app.register((enrollmentRoutes) => {
    const requestMaterial = new WeakMap<FastifyRequest, EnrollmentMaterial>();

    function discardRequestMaterial(request: FastifyRequest): void {
      const material = requestMaterial.get(request);
      requestMaterial.delete(request);
      if (material !== undefined) {
        disposeHighEntropySecret(material.registrationSecret);
      }
    }

    enrollmentRoutes.addContentTypeParser(
      "application/json",
      { bodyLimit: maximumEnrollmentPayloadBytes, parseAs: "buffer" },
      (_request, body, done) => {
        if (!Buffer.isBuffer(body)) {
          done(new DeviceEnrollmentInvalidRequestError());
          return;
        }

        try {
          const decoded = new TextDecoder("utf-8", { fatal: true }).decode(body);
          done(null, JSON.parse(decoded));
        } catch {
          done(new DeviceEnrollmentInvalidRequestError());
        } finally {
          body.fill(0);
        }
      },
    );

    enrollmentRoutes.setErrorHandler((error, request, reply) => {
      if (reply.sent) {
        return;
      }

      discardRequestMaterial(request);
      if (isDeviceIngressUnavailable(error)) {
        return sendDeviceIngressUnavailable(reply, enrollmentRoutes.log, error);
      }
      if (error instanceof DeviceEnrollmentInvalidRequestError) {
        return sendInvalidRequest(reply, enrollmentRoutes.log);
      }
      if (errorCode(error) === "FST_ERR_CTP_BODY_TOO_LARGE") {
        return sendPayloadTooLarge(reply, enrollmentRoutes.log);
      }

      enrollmentRoutes.log.error(
        { event: "device-enrollment-internal-failure", ...describeFailure(error) },
        "device enrollment internal failure",
      );
      return reply.code(500).send({ error: "internal server error" });
    });

    enrollmentRoutes.addHook("onRequest", (request, reply, done) => {
      let material: EnrollmentMaterial;
      try {
        material = requireMaterial(request.raw.rawHeaders);
      } catch (error) {
        if (error instanceof DeviceEnrollmentAuthorizationError) {
          sendAuthenticationFailure(reply, enrollmentRoutes.log);
          return;
        }

        done(error instanceof Error ? error : new Error("device enrollment authorization failed"));
        return;
      }

      const failure = framingFailure(request);
      if (failure !== undefined) {
        disposeHighEntropySecret(material.registrationSecret);
        if (failure === "too-large") {
          sendPayloadTooLarge(reply, enrollmentRoutes.log);
        } else {
          sendInvalidRequest(reply, enrollmentRoutes.log);
        }
        return;
      }

      requestMaterial.set(request, material);
      done();
    });

    enrollmentRoutes.post(DEVICE_ENROLLMENT_PATH, async (request, reply) => {
      const material = requestMaterial.get(request);
      requestMaterial.delete(request);
      if (material === undefined) {
        return sendAuthenticationFailure(reply, enrollmentRoutes.log);
      }

      let body: EnrollmentBody;
      try {
        body = parseBody(request.body);
      } catch (error) {
        disposeHighEntropySecret(material.registrationSecret);
        if (error instanceof DeviceEnrollmentInvalidRequestError) {
          return sendInvalidRequest(reply, enrollmentRoutes.log);
        }
        throw error;
      }

      // From here on the service owns, and always disposes, both secrets.
      let completion: DeviceEnrollmentCompletion;
      try {
        completion = await service.completeWithOutcome({
          ...body,
          materialSelector: material.materialSelector,
          registrationSecret: material.registrationSecret,
        });
      } catch (error) {
        if (error instanceof InitialDeviceEnrollmentDeniedError) {
          return sendAuthenticationFailure(reply, enrollmentRoutes.log);
        }
        throw error;
      }

      const created = completion.outcome === "completed";
      enrollmentRoutes.log.info(
        { event: created ? "device-enrollment-completed" : "device-enrollment-retrieved" },
        created ? "device enrollment completed" : "device enrollment retrieved",
      );
      return reply.code(created ? 201 : 200).send({
        credentialId: completion.result.credentialId,
        deviceId: completion.result.deviceId,
      });
    });
  });
}
