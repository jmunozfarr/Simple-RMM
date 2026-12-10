# RemoteOps product vision

## Purpose

RemoteOps is a multi-tenant platform for technical service companies to
observe and maintain customer-site devices without requiring inbound access
to customer networks. It is intended to give authorized operators a reliable
view of managed inventory, device connectivity, operational health, approved
maintenance work, and the resulting audit history.

## Problem

Technical service teams often manage devices dispersed across customer sites.
They need a trustworthy way to identify an affected device, understand
whether it is reachable, and perform bounded maintenance without sharing a
customer-network ingress path or granting a remote terminal.

## Product outcome

The product will let an authorized organization member:

- organize sites, assets, and managed devices;
- see a device's derived connectivity state;
- inspect progressively richer health and operational information;
- request maintenance through versioned allowlisted runbooks; and
- review structured outcomes and audit events for privileged activity.

The [README](../../README.md) lists what exists today.

## Product principles

- An organization is the initial tenant boundary; a user never gains access
  merely because a client requests an organization identifier.
- Status is useful only when it is based on authenticated device activity and
  a transparent freshness policy.
- Customer networks remain inbound-closed: managed devices initiate their
  own connections to the control plane.
- Maintenance is a product workflow, not a remote shell. Runbooks are
  versioned, allowlisted, and governed by authorization and approval rules.
- Operators need evidence. Privileged transitions and maintenance outcomes
  must be auditable.

## Success signal of the first vertical path

A member of an organization sees a device change between online and offline
with authenticated simulated heartbeats, while a member of another organization
is denied both the collection and the device itself. The integration tests
demonstrate it.

## Non-goals

By design, RemoteOps has no:

- remote shell or terminal, free-form commands or uploaded scripts;
- inbound connections to devices or customer networks.

Each of these would need its own decision first:

- a production device agent, fleet rollout and automatic credential rotation;
- persistent device sessions, a message broker or a cloud IoT service
  (ADR-003);
- access across organizations, for example for support (ADR-002);
- telemetry history and analytics, alerting, notifications, search, reporting,
  billing and a mobile app.

## Deferred product decisions

The following require product evidence before they are settled:

- whether a service company's end customers may see their own sites inside
  its organization (ADR-002 supports only the company's staff and people with
  memberships in several organizations, and rejects cross-organization
  access);
- roles beyond administrator and operator (ADR-002), and how memberships are
  administered (ADR-002);
- device classes, supported operating systems, availability targets, and fleet
  scale beyond the 1,000 devices of ADR-009;
- health data beyond the service state (ADR-004), alerting rules,
  notifications, and retention;
- maintenance service-level expectations; and
- compliance, audit-retention, and data-residency commitments.
