import {
  createOpaqueAuthenticationBearer,
  digestOpaqueAuthenticationBearer,
  disposeOpaqueAuthenticationBearer,
  encodeOpaqueAuthenticationBearer,
  extractOpaqueAuthenticationCookie,
  opaqueAuthenticationBearersMatch,
  operatorSessionCookie,
  operatorTransactionCookie,
  parseOpaqueAuthenticationBearer,
  requireTrustedOriginForUnsafeRequest,
  type OperatorAuthenticationCookieDescriptor,
  type OpaqueAuthenticationBearer,
} from "./boundary.js";
import type { OperatorOidcClient } from "./oidc-client.js";
import type { OperatorAuthenticationRepository } from "./repository.js";

export interface OperatorLoginInitiation {
  readonly authorizationUrl: URL;
  readonly transactionCookie: OperatorAuthenticationCookieDescriptor;
}

export interface OperatorLoginCompletionInput {
  readonly callbackUrl: URL;
  readonly rawHeaders: readonly string[];
}

export interface OperatorLoginCompletion {
  readonly sessionCookie: OperatorAuthenticationCookieDescriptor;
}

export interface OperatorSessionRequest {
  readonly method: string;
  readonly origin: unknown;
  readonly rawHeaders: readonly string[];
}

export interface OperatorLogoutRequest {
  readonly origin: unknown;
  readonly rawHeaders: readonly string[];
}

type AuthenticationRepository = Pick<
  OperatorAuthenticationRepository,
  "consumeTransaction" | "createSession" | "resolveSession" | "revokeSession" | "storeTransaction"
>;

type RandomBytesFactory = (size: number) => Uint8Array;

export class OperatorAuthenticationService {
  constructor(
    private readonly repository: AuthenticationRepository,
    private readonly oidcClient: OperatorOidcClient,
    private readonly externalOrigin: string,
    private readonly randomBytesFactory?: RandomBytesFactory,
  ) {}

  async beginLogin(): Promise<OperatorLoginInitiation> {
    const stateBearer = createOpaqueAuthenticationBearer(this.randomBytesFactory);
    let stateDigest: Buffer | undefined;

    try {
      const state = encodeOpaqueAuthenticationBearer(stateBearer);
      const authorization = await this.oidcClient.beginAuthorization(state);
      stateDigest = digestOpaqueAuthenticationBearer(stateBearer);
      await this.repository.storeTransaction({
        nonce: authorization.nonce,
        pkceVerifier: authorization.pkceVerifier,
        stateDigest,
      });

      return {
        authorizationUrl: new URL(authorization.authorizationUrl.href),
        transactionCookie: operatorTransactionCookie(stateBearer),
      };
    } finally {
      stateDigest?.fill(0);
      disposeOpaqueAuthenticationBearer(stateBearer);
    }
  }

  async completeLogin(input: OperatorLoginCompletionInput): Promise<OperatorLoginCompletion> {
    let transactionBearer: OpaqueAuthenticationBearer | undefined;
    let callbackStateBearer: OpaqueAuthenticationBearer | undefined;
    let sessionBearer: OpaqueAuthenticationBearer | undefined;
    let stateDigest: Buffer | undefined;
    let sessionDigest: Buffer | undefined;

    try {
      transactionBearer = extractOpaqueAuthenticationCookie(
        input.rawHeaders,
        "__Host-remoteops-oidc-transaction",
      );
      const callbackStates = input.callbackUrl.searchParams.getAll("state");
      if (transactionBearer === undefined || callbackStates.length !== 1) {
        throw new Error("invalid operator authentication callback");
      }

      callbackStateBearer = parseOpaqueAuthenticationBearer(callbackStates[0]);
      if (!opaqueAuthenticationBearersMatch(transactionBearer, callbackStateBearer)) {
        throw new Error("invalid operator authentication callback");
      }

      stateDigest = digestOpaqueAuthenticationBearer(transactionBearer);
      const transaction = await this.repository.consumeTransaction(stateDigest);
      if (transaction === undefined) {
        throw new Error("invalid operator authentication callback");
      }

      const state = encodeOpaqueAuthenticationBearer(transactionBearer);
      const identity = await this.oidcClient.completeAuthorization({
        callbackUrl: input.callbackUrl,
        nonce: transaction.nonce,
        pkceVerifier: transaction.pkceVerifier,
        state,
      });

      sessionBearer = createOpaqueAuthenticationBearer(this.randomBytesFactory);
      sessionDigest = digestOpaqueAuthenticationBearer(sessionBearer);
      const created = await this.repository.createSession({
        authenticatedAt: identity.authenticatedAt,
        issuer: identity.issuer,
        subject: identity.subject,
        tokenDigest: sessionDigest,
      });
      if (!created) {
        throw new Error("operator identity is not provisioned");
      }

      return {
        sessionCookie: operatorSessionCookie(sessionBearer),
      };
    } catch {
      throw new Error("operator authentication failed");
    } finally {
      stateDigest?.fill(0);
      sessionDigest?.fill(0);
      if (transactionBearer !== undefined) {
        disposeOpaqueAuthenticationBearer(transactionBearer);
      }
      if (callbackStateBearer !== undefined) {
        disposeOpaqueAuthenticationBearer(callbackStateBearer);
      }
      if (sessionBearer !== undefined) {
        disposeOpaqueAuthenticationBearer(sessionBearer);
      }
    }
  }

  async resolvePrincipal(request: OperatorSessionRequest): Promise<string | undefined> {
    let sessionBearer: OpaqueAuthenticationBearer | undefined;
    try {
      requireTrustedOriginForUnsafeRequest(
        request.method,
        request.origin,
        this.externalOrigin,
        request.rawHeaders,
      );
      sessionBearer = extractOpaqueAuthenticationCookie(
        request.rawHeaders,
        "__Host-remoteops-session",
      );
    } catch {
      return undefined;
    }

    if (sessionBearer === undefined) {
      return undefined;
    }

    const sessionDigest = digestOpaqueAuthenticationBearer(sessionBearer);
    try {
      return await this.repository.resolveSession(sessionDigest);
    } finally {
      sessionDigest.fill(0);
      disposeOpaqueAuthenticationBearer(sessionBearer);
    }
  }

  async logout(request: OperatorLogoutRequest): Promise<void> {
    requireTrustedOriginForUnsafeRequest(
      "POST",
      request.origin,
      this.externalOrigin,
      request.rawHeaders,
    );

    let sessionBearer: OpaqueAuthenticationBearer | undefined;
    try {
      sessionBearer = extractOpaqueAuthenticationCookie(
        request.rawHeaders,
        "__Host-remoteops-session",
      );
    } catch {
      throw new Error("operator logout request is invalid");
    }

    if (sessionBearer === undefined) {
      return;
    }

    const sessionDigest = digestOpaqueAuthenticationBearer(sessionBearer);
    try {
      await this.repository.revokeSession(sessionDigest);
    } finally {
      sessionDigest.fill(0);
      disposeOpaqueAuthenticationBearer(sessionBearer);
    }
  }
}
