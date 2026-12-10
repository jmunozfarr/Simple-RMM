import type { FastifyReply, FastifyRequest } from "fastify";

import type { AuthorizeOperatorRequest } from "../http/operator-routes.js";
import type { AuthorizationScope } from "../tenant-authorization/policy.js";

/** The scopes for reading a device as its page shows it. */
export interface DeviceReadScopes {
  readonly health: AuthorizationScope;
  readonly presence: AuthorizationScope;
}

/**
 * Authorizes reading a device's presence and its health, each under its own
 * action. When one fails, `authorize` has replied, and this returns undefined.
 */
export async function authorizeDeviceReads(
  authorize: AuthorizeOperatorRequest,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<DeviceReadScopes | undefined> {
  const presence = await authorize(request, reply, "device-presence:read");
  if (presence === undefined) {
    return undefined;
  }
  const health = await authorize(request, reply, "device-health:read");
  return health === undefined ? undefined : { health, presence };
}
