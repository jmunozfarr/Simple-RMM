import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import type { ConsoleViewer } from "../console/layout.js";
import type {
  AuthorizationScope,
  MembershipAuthorizationAction,
} from "../tenant-authorization/policy.js";

/**
 * Authorizes one action for the request's operator principal. When it fails it
 * replies 401 or 403 itself and returns undefined.
 */
export type AuthorizeOperatorRequest = (
  request: FastifyRequest,
  reply: FastifyReply,
  action: MembershipAuthorizationAction,
) => Promise<AuthorizationScope | undefined>;

/**
 * Authorizes one action for the request's operator principal without
 * replying: undefined when none of their memberships allows it. A page uses it
 * for a part that only some roles see; the page itself is authorized with
 * `authorize` (ADR-008).
 */
export type AuthorizeOperatorRequestIfPermitted = (
  request: FastifyRequest,
  action: MembershipAuthorizationAction,
) => Promise<AuthorizationScope | undefined>;

/**
 * The protected scope that operator routes register in. Its hooks resolve the
 * principal and its error handler hides internal failures, so every route
 * registered here inherits them. Under `/dashboard` they answer console pages
 * (ADR-008).
 */
export interface OperatorRouteScope {
  readonly authorize: AuthorizeOperatorRequest;
  readonly authorizeIfPermitted: AuthorizeOperatorRequestIfPermitted;
  /** The request's operator, as the console's header shows them. */
  readonly consoleViewer: (request: FastifyRequest) => Promise<ConsoleViewer>;
  readonly routes: FastifyInstance;
}

export const emptyRequestSchema = z.object({}).strict();
export const organizationParamsSchema = z.object({ organizationId: z.string().uuid() }).strict();

/** PostgreSQL cannot store U+0000, so no request may have it in a text. */
export const storableTextSchema = z.string().refine((text) => !text.includes("\0"));

/** What an operator writes: a name, a summary or a reason. */
export const operatorTextSchema = storableTextSchema.trim().min(1).max(1_024);
