# ADR-007: Operators sign in through OpenID Connect, with revocable server-side sessions

- Status: Accepted
- Date: 2026-08-05

## Context

Operators reach the control plane from a browser. The service must know who
they are without trusting request headers, and a browser credential must
grant no more than the person's memberships do (ADR-002). Passwords, MFA
enrollment and account recovery are better left to an identity provider that
the customer already runs.

Cookie authentication brings cross-site request forgery. A browser session
must also end at once when a person signs out or loses access.

## Decision

### Sign-in

- The control plane is a confidential OpenID Connect client of one configured
  issuer, using the authorization code flow with PKCE (S256), `state` and
  `nonce`, through `openid-client`.
- The callback accepts only the fixed redirect URI on the configured HTTPS
  origin. It checks the issuer, the audience, the state, the nonce and the
  PKCE verifier, an authentication at most five minutes old, and one
  configured MFA level (`acr`).
- It keeps only the issuer, the subject, the authentication time and the
  `acr`. Access, refresh and ID tokens are discarded.
- An `(issuer, subject)` pair maps to a RemoteOps user only through an
  identity row created in advance. Unknown identities are refused, and the
  application cannot create users, identities or memberships.

### Sessions

- The sign-in transaction lasts ten minutes and is used once. The database
  keeps a SHA-256 digest of its `state`, with the PKCE verifier and the nonce.
- A session lasts eight hours at most. Its value is 32 random bytes, and the
  database stores only its SHA-256 digest. Each request resolves the session
  through the current identity mapping, so removing the mapping ends access at
  the next request. Signing out deletes the session.
- Cookies are host-only (`__Host-`), `Secure` and `HttpOnly`. The session
  cookie is `SameSite=Strict`; the sign-in transaction cookie is
  `SameSite=Lax`, because the identity provider redirects back to it.
- Every state-changing request authenticated by a session must carry an
  `Origin` equal to the configured origin, checked before any authorization or
  domain work. Duplicate cookies and malformed values are refused.
- A session carries no organization. Authorization still goes through the
  membership checks of ADR-002.

### Configuration

- Configuration is all or nothing. With no configuration, operator routes
  answer `401` and device routes keep working. A partial or invalid
  configuration, or a failed discovery, stops the service from starting.
- The client secret is imported once, from standard input, into a Docker
  volume, and is never echoed or logged (ADR-011).
- The development environment adds a sign-in that skips the identity provider.
  It exists only in the development build, and every production build checks
  that none of its code is present (ADR-011).

## Alternatives considered

- **An identity-aware reverse proxy.** It can centralize sign-in and MFA, but
  there is no deployment platform yet, and an application that trusts
  forwarded identity headers is bypassable if any route reaches it directly.
  Deferred.
- **A signed or encrypted session cookie.** It saves a database read, but it
  cannot be revoked at once without a deny list. Rejected.
- **Tokens held in the browser, or a single-page application.** Browser token
  storage widens the damage of cross-site scripting, and the console needs no
  JavaScript (ADR-008). Rejected.
- **Local usernames and passwords.** RemoteOps would own password storage, MFA,
  recovery and breach response. Rejected.
- **Creating users or memberships at first sign-in.** Signing in with the
  issuer must not grant authority in RemoteOps. Rejected.
- **Long sessions backed by refresh tokens.** RemoteOps needs to know who the
  operator is, not to call provider APIs. Rejected.

## Consequences

- Each operator request reads its session before the membership check.
- Operators must exist in the issuer, with the required MFA, and be mapped to a
  RemoteOps user with memberships. That administration is outside the product
  today.
- A stolen session works for up to eight hours, until sign-out or removal of
  the mapping. There is no step-up authentication for sensitive actions. Both
  are accepted risks in the threat model.

## Security

- State, nonce, PKCE verifier, cookies, tokens and provider or database errors
  never reach logs or responses. Failures are generic, so they reveal no
  account or provider detail.
- Sign-in pages and console pages send a strict Content Security Policy and
  forbid framing.
- An OIDC contract test runs the real sign-in against a local issuer, with
  synthetic identities and secrets.

## Operations and reversal

- A deployment needs the issuer URL, the client identifier, the external
  origin, the MFA level and the client secret, outbound HTTPS to the issuer,
  and synchronized clocks.
- A proxy could replace the direct client later without changing users,
  memberships or the code that reads sessions. That needs its own decision.
- Removing the configuration returns operator routes to `401` without touching
  tenant data.
