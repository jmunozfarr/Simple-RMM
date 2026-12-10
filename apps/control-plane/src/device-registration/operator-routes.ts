import { z } from "zod";

import { emptyRequestSchema, type OperatorRouteScope } from "../http/operator-routes.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";
import {
  CredentialRecoveryAuthorizationConflictError,
  CredentialRevocationConflictError,
  RegistrationMaterialIssuanceExpiryConflictError,
  type InitialRegistrationMaterialIssuanceResult,
} from "./service.js";

export interface RegistrationMaterialIssuanceService {
  issue(
    scope: AuthorizationScope,
    input: {
      readonly assetId: string;
      readonly expiresAt: string;
      readonly organizationId: string;
    },
  ): Promise<InitialRegistrationMaterialIssuanceResult | undefined>;
}

export interface CredentialRevocationService {
  revoke(
    scope: AuthorizationScope,
    input: {
      readonly credentialId: string;
      readonly deviceId: string;
      readonly organizationId: string;
    },
  ): Promise<"revoked" | undefined>;
}

export interface CredentialRecoveryAuthorizationService {
  authorize(
    scope: AuthorizationScope,
    input: {
      readonly credentialId: string;
      readonly deviceId: string;
      readonly expiresAt: string;
      readonly organizationId: string;
    },
  ): Promise<{ readonly materialSecret: string; readonly materialSelector: string } | undefined>;
}

export interface DeviceCredentialServices {
  readonly credentialRecoveryAuthorizationService: CredentialRecoveryAuthorizationService;
  readonly credentialRevocationService: CredentialRevocationService;
  readonly registrationMaterialIssuanceService: RegistrationMaterialIssuanceService;
}

const registrationMaterialIssueParamsSchema = z
  .object({ assetId: z.string().uuid(), organizationId: z.string().uuid() })
  .strict();
const registrationMaterialIssueBodySchema = z
  .object({ expiresAt: z.string().datetime({ offset: true, precision: 3 }) })
  .strict();
const credentialRevocationParamsSchema = z
  .object({
    credentialId: z.string().uuid(),
    deviceId: z.string().uuid(),
    organizationId: z.string().uuid(),
  })
  .strict();
const credentialRecoveryAuthorizationParamsSchema = z
  .object({
    credentialId: z.string().uuid(),
    deviceId: z.string().uuid(),
    organizationId: z.string().uuid(),
  })
  .strict();

export function registerDeviceCredentialRoutes(
  { authorize, routes }: OperatorRouteScope,
  services: DeviceCredentialServices,
): void {
  routes.post(
    "/organizations/:organizationId/assets/:assetId/device-registration-material",
    async (request, reply) => {
      const scope = await authorize(request, reply, "device-registration:issue");

      if (scope === undefined) {
        return;
      }

      const params = registrationMaterialIssueParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      const body = registrationMaterialIssueBodySchema.safeParse(request.body);

      if (!params.success || !query.success || !body.success) {
        return reply.code(400).send({ error: "invalid request" });
      }

      let issuedMaterial: InitialRegistrationMaterialIssuanceResult | undefined;
      try {
        issuedMaterial = await services.registrationMaterialIssuanceService.issue(scope, {
          assetId: params.data.assetId,
          expiresAt: body.data.expiresAt,
          organizationId: params.data.organizationId,
        });
      } catch (error) {
        if (error instanceof RegistrationMaterialIssuanceExpiryConflictError) {
          return reply.code(409).send({ error: "conflict" });
        }
        throw error;
      }

      if (issuedMaterial === undefined) {
        return reply.code(404).send({ error: "not found" });
      }

      return reply.code(201).send(issuedMaterial);
    },
  );

  routes.post(
    "/organizations/:organizationId/devices/:deviceId/credentials/:credentialId/revoke",
    async (request, reply) => {
      const scope = await authorize(request, reply, "device-credential:revoke");

      if (scope === undefined) {
        return;
      }

      const params = credentialRevocationParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      const body = emptyRequestSchema.safeParse(request.body);

      if (!params.success || !query.success || !body.success) {
        return reply.code(400).send({ error: "invalid request" });
      }

      let revocation: "revoked" | undefined;
      try {
        revocation = await services.credentialRevocationService.revoke(scope, params.data);
      } catch (error) {
        if (error instanceof CredentialRevocationConflictError) {
          return reply.code(409).send({ error: "conflict" });
        }
        throw error;
      }

      if (revocation === undefined) {
        return reply.code(404).send({ error: "not found" });
      }

      return reply.code(204).send();
    },
  );

  routes.post(
    "/organizations/:organizationId/devices/:deviceId/credentials/:credentialId/recovery-material",
    async (request, reply) => {
      const scope = await authorize(request, reply, "device-credential:authorize-recovery");

      if (scope === undefined) {
        return;
      }

      const params = credentialRecoveryAuthorizationParamsSchema.safeParse(request.params);
      const query = emptyRequestSchema.safeParse(request.query);
      const body = registrationMaterialIssueBodySchema.safeParse(request.body);

      if (!params.success || !query.success || !body.success) {
        return reply.code(400).send({ error: "invalid request" });
      }

      let authorizedMaterial:
        { readonly materialSecret: string; readonly materialSelector: string } | undefined;
      try {
        authorizedMaterial = await services.credentialRecoveryAuthorizationService.authorize(
          scope,
          {
            credentialId: params.data.credentialId,
            deviceId: params.data.deviceId,
            expiresAt: body.data.expiresAt,
            organizationId: params.data.organizationId,
          },
        );
      } catch (error) {
        if (error instanceof CredentialRecoveryAuthorizationConflictError) {
          return reply.code(409).send({ error: "conflict" });
        }
        throw error;
      }

      if (authorizedMaterial === undefined) {
        return reply.code(404).send({ error: "not found" });
      }

      return reply.code(201).send(authorizedMaterial);
    },
  );
}
