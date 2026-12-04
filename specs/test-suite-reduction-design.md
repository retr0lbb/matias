# Test Suite Reduction — Design

Date: 2026-12-04
Status: awaiting approval

## Intent

The unit suite should be a **safety net for feature work**: when a change breaks
observable behavior, a test fails; when a change only moves internals around,
tests stay green. Today the suite is large (978 tests, 26 files, ~10.4k lines)
and much of it pins implementation detail, which makes it noisy and slow to
maintain. `subscription.service.spec.ts` alone is 2,356 lines / 111 tests for a
453-line service with two public methods.

## Goals

- Fewer, stronger tests: every essential edge case and **every failure path**
  (each `throw`, each `catch`, each dependency reject) stays covered.
- Assert **outcomes**: thrown exception, returned value, data written/sent to
  collaborators (DB, Asaas, other services), compensation on failure
  (mark FAILED, release redemption, rollback).
- DB and Asaas interaction checked **at the minimum**: the right data goes in,
  transactional guarantees that callers rely on hold (rollback, no Asaas call
  inside the transaction, lock taken where it prevents a real race).
- `subscription.service.spec.ts` restructured and shrunk (~35 tests, ~800 lines).
- `specs/TEST.md` rewritten to encode this philosophy so the suite doesn't
  regrow.

## Non-goals

- No integration/e2e tests now (DB and Asaas integration tests are a possible
  later project).
- No source changes. If a test exposes a bug, report and ask (AGENTS.md).
- No new testing libraries.

## Anti-goals (failure even if green)

- A failure path that was covered before is no longer covered.
- Tests that fail on a pure refactor (query reorder, helper rename, extra
  harmless lookup) without a behavior change.
- Coverage of the files under test drops meaningfully on branches that matter
  (compare `--coverage` before/after per file; any lost branch must be a
  deliberate, listed decision).

## Approaches considered

- **A. Keep the query-recording fake DB, extract it to a helper, assert
  outcomes** — *chosen*. Preserves the race-condition/transaction tests (the
  fake can interleave two requests), removes ~330 lines of scaffolding from the
  spec, and lets tests assert on what was written rather than how.
- B. Replace the fake with ordered `mockResolvedValueOnce` chains — simpler, but
  brittle to query order (fails on refactors) and can't express races.
- C. Split the spec into several files by topic — smaller files, same test
  count; violates one-spec-per-class; treats the symptom.

## Decided

- Approach A, applied first to `subscription.service.spec.ts`, then the same
  rules to the other 25 specs, largest first.
- Rewrite `specs/TEST.md`; update the testing section of `AGENTS.md` to match
  (it currently repeats "cover every branch / boundary input").

## Pruning rules (what goes, what stays)

Delete:
- "looks X up by the id that was sent" / "queries with filter Y" when a
  behavior test already fails if the wrong row is used.
- Exact call order / call counts, unless the order **is** the contract
  (e.g. Asaas called only after the transaction commits).
- "does not call Z" tests, unless not calling Z is a guarantee (no Asaas call
  on validation failure, no writes on rejected input).
- Boundary checks duplicated per field; keep the real boundary (`==` limit,
  limit − 1, limit) once.
- Module/DI wiring tests ("should be defined").
- Logging assertions, except where the log is the only signal of an orphaned
  resource that ops must act on.

Keep / merge:
- Every exception the method can throw, one test each (merge with `it.each`
  when inputs differ but outcome is the same).
- Every compensation path (cleanup on Asaas/DB failure, including cleanup
  itself failing).
- Race-condition tests that protect money or uniqueness.
- Boundaries as `it.each` tables.

## Subscription spec shape

- `src/subscription/subscription.service.testing.ts` (new, next to the spec):
  fake DB + collaborator mock factories + row/DTO builders. Not a `.spec.ts`,
  so Vitest won't collect it; excluded from coverage if needed.
- `subscription.service.spec.ts`: `describe("SubscriptionService")` →
  `createSubscription` (validation · promo code · existing subscription ·
  happy path · Asaas failures · DB failures · race conditions) and
  `listPlans` (happy + reject).

## Left to the builder

- Exact test count per file (guided by the rules above, not a quota).
- Whether a smaller spec needs a helper file at all (only when scaffolding
  > ~100 lines).
- Order of the remaining 25 files after the subscription spec (default:
  largest first).

## Verification per file

`npx vitest run <spec>`, `--coverage` compared to baseline, then at the end
`npm test`, `npm run lint`, `npx tsc --noEmit`.
