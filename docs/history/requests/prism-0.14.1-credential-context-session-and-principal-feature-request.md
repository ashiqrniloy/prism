# Feature request: `CredentialContext` carries the session and principal of the call (0.14.1)

> Status: **draft for filing** against `@arnilo/prism`. Target release: **0.14.1**.
> Filed by: Synapta Core (consumer). Date: 2026-11-23.
> Synapta decisions: `2026-11-22-1558` (gate item 4), `2026-11-22-2040`, `2026-11-23-1323` (the gate moves to 0.14.1).

## Summary

A credentials resolver cannot tell which session or principal a secret is resolved for. In 0.14.0, `CredentialContext` (`src/contracts-core/resources.ts:43`) holds only `package` and `signal`. Synapta's agent runtime needs the session and the principal at resolve time. 0.14.0 ships the other three items Synapta's S4B gate requires (tool-argument validation, validated structured output, run recovery) and kernel API level 2. This is the only item missing.

## Why

- **Attribution.** The host records which run and which person a provider credential was resolved for.
- **Per-user credentials.** Some credentials belong to one user, such as an OAuth grant. The resolver must choose one by principal, not only by `ref`.
- Organization isolation does **not** depend on this. Synapta runs one agent instance per organization, with a resolver bound to that organization.

## Requirements

1. `CredentialContext` gains two optional fields: `sessionId?: string` and `principal?: Principal` (the existing opaque `contracts-core/principal.ts` type).
2. **Set by the kernel, never by a package.** The values come only from the run or session the kernel is serving. A package must not be able to name another session or principal, just as `HostPort` already sets `package` and `sessionId`.
3. **Both provider paths:**
   - the built-in `openai-compatible` provider resolves `ModelSpec.credential` with the context of the request it is serving;
   - a package provider that calls `credentials.resolve(ref)` while serving a request gets the same context. One possible shape is `credentials.resolve(ref, request)`, where the kernel uses the context only when `request` is one the kernel built. An unknown object gives no session.
4. A package's `models.client` side call carries the calling session's context where the kernel knows it.
5. `store` and `delete` keep today's `{ package }` context. This request leaves the write paths unchanged.
6. The change is additive at kernel API level 2. Existing resolvers that ignore the new fields behave as before.

## Acceptance

- A resolver sees `sessionId` and `principal` for a run turn on the built-in provider.
- It sees the same for a first-party package provider (e.g. `openrouter`) that resolves for its request.
- A forged or plain object passed as the request yields no session or principal.
- `store` and `delete` contexts are unchanged.
- The compat and API gates are green. A CHANGELOG entry is added, and `docs/credentials-and-redaction.md` documents the fields.

## Out of scope

Kernel verification of the principal. It stays opaque and host-asserted, and packages that need a verified identity enforce it themselves.
