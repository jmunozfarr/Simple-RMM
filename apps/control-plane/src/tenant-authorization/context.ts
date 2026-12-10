import type { FastifyRequest } from "fastify";
import { z } from "zod";

const globalUserIdSchema = z.string().uuid();

export interface OperatorPrincipal {
  readonly kind: "operator";
  readonly userId: string;
}

export type TrustedPrincipalResolver = (
  request: FastifyRequest,
) => string | undefined | Promise<string | undefined>;

/**
 * A resolver that fails leaves the request without a principal, like one that
 * finds none, after `onFailure` has received its error.
 */
export async function resolveTrustedOperatorPrincipal(
  resolver: TrustedPrincipalResolver,
  request: FastifyRequest,
  onFailure: (error: unknown) => void,
): Promise<OperatorPrincipal | undefined> {
  try {
    const resolvedUserId = globalUserIdSchema.safeParse(await resolver(request));

    if (!resolvedUserId.success) {
      return undefined;
    }

    return {
      kind: "operator",
      userId: resolvedUserId.data,
    };
  } catch (error) {
    onFailure(error);
    return undefined;
  }
}
