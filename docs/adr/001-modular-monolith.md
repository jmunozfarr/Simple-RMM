# ADR-001: One modular service in TypeScript, Fastify and PostgreSQL

- Status: Accepted
- Date: 2026-07-20

## Context

The control plane covers authorization, inventory, device identity and
presence, incidents, remote jobs, approvals, audit and an operator console.
These areas share the same tenant and audit rules, and those rules must be
easy to test together.

There is no measured load, no separate team and no external integration that
would justify separate services. The team is small, so every extra language,
framework or dependency adds review work.

## Decision

- **One deployable service**, `apps/control-plane`, split into modules by
  responsibility: tenant authorization, inventory, device registration, device
  communication and presence, incidents, runbooks and remote jobs, operator
  authentication, and the console. Each module is a source directory with its
  routes, services and repository.
- **TypeScript** in strict mode on Node.js 24.
- **Fastify** for HTTP. The console is rendered by the same service (ADR-008).
- **zod** validates every input at the boundary: request bodies, parameters,
  query strings and device messages.
- **node-postgres** with hand-written SQL. Values always pass as parameters;
  SQL text is built only from constants. No ORM or query builder.
- **Vitest** for unit and integration tests, **Playwright** for browser tests,
  **ESLint** and **Prettier** for style.
- **Few dependencies.** The service has five production dependencies: Fastify,
  its cookie plugin, openid-client, pg and zod. Every version is exact, the
  lockfile is committed, and `pnpm audit` runs with the checks.

## Alternatives considered

- **A service per domain, or event-driven services with a broker.** They add
  deployment, the propagation of tenant and authorization context, and
  consistency problems, with no scaling or ownership need to pay for them.
  Rejected for now.
- **Go.** A strong runtime for a network service, but the browser tests and
  the tooling would still be JavaScript, and a small team would work in two
  languages. A future agent on real devices is a separate decision.
- **NestJS.** Decorators and dependency injection add indirection and implicit
  behaviour. Rejected.
- **Express.** Weaker TypeScript support than Fastify. Rejected.
- **Hono.** Viable, but Fastify's plugins, logging and schemas suit a
  long-running containerized service better.
- **An ORM or query builder, such as Prisma or Drizzle.** The schema belongs to
  SQL migrations (ADR-010), and typed repositories over `pg` are enough.
  Deferred; adopting one later is a bounded change.
- **A full-stack framework, such as Next.js.** The product is an API with a
  small server-rendered console, so it would bring a rendering architecture
  that the product does not need.

## Consequences

- One language, one HTTP layer and one way to reach the database across the
  whole service.
- Every query is visible in its repository, with its tenant predicate.
- Splitting a module out later needs its interface, data ownership and tenant
  context defined first, in a new ADR.

## Security

- Sharing a process relaxes no tenant rule: each module checks organization
  ownership in its own SQL (ADR-002).
- zod refuses malformed input before any domain logic runs, and parameterized
  SQL rules out SQL injection.
- A small, pinned and audited set of dependencies limits the supply chain.

## Operations and reversal

- One image to build and run. All tooling runs in containers (ADR-011).
- Replacing Fastify, adopting an ORM or extracting a service is a bounded
  change behind a module's interface, with its own ADR.
