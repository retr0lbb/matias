# Test Suite Reduction — Round 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Apply the safety-net rules (already proven on `subscription.service.spec.ts`) to the remaining 25 spec files, cutting redundant tests while keeping every failure path and every money/ownership/limit/security rule guarded.

**Architecture:** One task per large spec or per module group of small specs. Each spec is rewritten in place (or left unchanged when already lean). No shared infrastructure changes; a `<file>.testing.ts` helper only when a spec's scaffolding exceeds ~100 lines (see `specs/TEST.md` "Shared test helpers").

**Tech Stack:** NestJS, Drizzle ORM, Zod, Vitest 4 (`globals: true`), oxlint (type-aware), pnpm.

**Spec:** `specs/test-suite-reduction-design.md` + the rules in `specs/TEST.md` (§7 Cover / Do not test, §8, §11 workflow incl. the mutation-check step).

## Global Constraints

- Branch `test/subscription-spec-reduction`; one or more commits per task, messages ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- No source changes in `src/**` except `*.spec.ts` / `*.testing.ts`. Suspected source bug → report in the task report, don't fix.
- Do not touch `src/subscription/subscription.service.spec.ts` or `subscription.service.testing.ts` (done in round 1).
- Per spec, before editing: record baseline `npx vitest run <spec> --coverage --coverage.include=<source>`; after: every metric ≥ baseline, or each lost line/branch listed with a reason.
- Every `throw` / `catch` / dependency-reject path of the class under test stays covered.
- **Mutation check (mandatory):** list the source's money, ownership, limit, auth/security and state-transition rules; for each, temporarily break it in the source, run the spec (must FAIL), revert with `git checkout -- <source>`. Record `rule → killed by <test name>` in the report. `git status` must show no source change before committing.
- Lessons from round 1 (reviews caught these): assert rethrown errors by identity (`rejects.toBe`) or exact message; assert values written to the DB / sent to external APIs and WHERE filters that scope by owner or decide limits when the fake doesn't enforce them; make "kept / unchanged" assertions non-trivial (arrange the thing that could be removed); prefer `mockImplementation` keyed on the query over order-coupled `mockResolvedValueOnce` chains.
- No quota on test count. Expected outcome for large specs: roughly 40-60% fewer test cases. "Left unchanged — already lean" is a valid outcome for a small spec, with a one-line reason.
- Pre-existing lint warning in a spec you own (e.g. `subscription-lifetime.spec.ts:119` no-thenable) — fix it the way `subscription.service.testing.ts` does (`oxlint-disable-next-line`).
- Verification per task: the task's specs pass; `npx tsc --noEmit`; `npm run lint` (no warnings in touched files); `npm test` once before the final commit.

## Review Focus

1. Webhook/payment handlers receiving duplicate or out-of-order events must stay idempotent → Tasks 1, 3, 6 mutation-check the dedupe/guard conditions.
2. Cron cleanup must never touch paid/ACTIVE subscriptions → Tasks 4, 5 mutation-check the status filters.
3. Token encryption and OAuth account linking must not leak/merge accounts → Tasks 8, 10 mutation-check cipher and linking rules.
4. Plan-limit / credit checks in the AI turn must block over-quota use → Task 9 mutation-checks limit comparisons.
5. Schema validation must keep rejecting malformed documents → Task 11 keeps one rejection case per schema rule.

---

Each task below has the same steps; only the files differ.

- [ ] **Step 1:** Record baseline coverage for each source in the task.
- [ ] **Step 2:** Read the source; list public methods, their failure paths, and the money/ownership/limit/security/state rules (this list drives Step 5).
- [ ] **Step 3:** Rewrite the spec per `specs/TEST.md` §7-8: delete what §7 "Do not test" lists, merge tabular cases into `it.each`, keep one test per observable outcome.
- [ ] **Step 4:** Run the spec + coverage; compare with baseline.
- [ ] **Step 5:** Mutation check every rule from Step 2; add/strengthen a test for any survivor.
- [ ] **Step 6:** tsc, lint, `npm test`; commit; report (before/after `it` blocks, cases, lines, coverage table, mutation table, dropped-test groups with reasons, suspected source bugs).

### Task 1: Payment service
**Files:** `src/payment/payment.service.spec.ts` (871 lines) → source `src/payment/payment.service.ts`

### Task 2: Subscription lifecycle
**Files:** `src/shared/services/subscription-lifetime.spec.ts` (771) → `src/shared/services/subscription-lifetime.ts`

### Task 3: Asaas webhook controller
**Files:** `src/subscription/webhooks/asaas-webhook.controller.spec.ts` (728) → `asaas-webhook.controller.ts`

### Task 4: CountOlaf cron
**Files:** `src/shared/crons/cont_olaf/olaf.service.spec.ts` (671), `olaf.job.spec.ts` (96)

### Task 5: MrBeliarge cron
**Files:** `src/shared/crons/mr_beliarge/beliarge.service.spec.ts` (670), `beliarge.job.spec.ts` (88)

### Task 6: Payment records + subscription controller
**Files:** `src/subscription/payment-record.service.spec.ts` (486), `src/subscription/subscription.controller.spec.ts` (161)

### Task 7: Classroom tools
**Files:** `src/classroom/classroom-tools.service.spec.ts` (580)

### Task 8: Google / Classroom integration
**Files:** `src/classroom/google-integration.service.spec.ts` (357), `classroom.client.spec.ts` (251), `drive.client.spec.ts` (85), `token-cipher.spec.ts` (90), `classroom.controller.spec.ts` (66)

### Task 9: AI document turn
**Files:** `src/ai/document-turn.service.spec.ts` (454), `src/ai/models/gemini-tools.spec.ts` (302)

### Task 10: Auth
**Files:** `src/auth/auth.service.spec.ts` (309), `auth.controller.spec.ts` (216), `providers/account-linker.spec.ts` (175)

### Task 11: Document schemas and ids
**Files:** `src/documents/schemas/content.schema.spec.ts` (295), `header.schema.spec.ts` (83), `theme.schema.spec.ts` (73), `document.schema.spec.ts` (60), `src/documents/build/assign-ids.spec.ts` (159)

### Task 12: Verify the whole round
- [ ] `npm test` (record total files/tests vs 26/900), `npm run lint`, `npx tsc --noEmit`, `npm run build`.
- [ ] Summary table: per spec before/after lines, cases, coverage; list of all suspected source bugs found.
