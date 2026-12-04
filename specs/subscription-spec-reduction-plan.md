# Subscription Spec Reduction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Shrink `src/subscription/subscription.service.spec.ts` (2,356 lines / 111 tests) to a behavior-focused spec that still fails on any observable regression, and rewrite `specs/TEST.md` to make that the project standard.

**Architecture:** The query-recording fake Drizzle client, collaborator mock factories and row builders move to `src/subscription/subscription.service.testing.ts`. The spec keeps one test per observable outcome (exceptions, return value, data sent to Asaas/DB, compensation), merges tabular cases into `it.each`, and drops query-shape/call-order/lookup-by-id assertions except where order is the contract.

**Tech Stack:** NestJS, Drizzle ORM, Vitest 4 (`globals: true`), oxlint (type-aware).

**Spec:** `specs/test-suite-reduction-design.md`

## Global Constraints

- No source changes in `src/**` except test files. Bugs found → report, don't fix (AGENTS.md).
- Vitest `vi.*` only; type-only imports from `vitest`.
- Test names: `should <expected result> when <condition>`, English.
- Every `throw`/`catch` in `subscription.service.ts` stays covered.
- Baseline coverage for `subscription.service.ts` (2026-12-04): Stmts 89.91 · Branch 90.8 · Funcs 86.66 · Lines 91.89; uncovered 366, 381-411. After: ≥ baseline on every metric, 381-411 covered. 366 is unreachable (see Known Source Issues).
- Size targets: spec ≤ 1,000 lines, ≤ 55 `it`/`it.each` blocks; helper ≤ 400 lines.
- No commits unless the user asks (we're on `main`).

## Known Source Issues (report only)

1. `subscription.service.ts:365` — `resolveCustomerId` checks `!user || !user.id` after `createCustomer`; meant to be `!customer || !customer.id`. Today a nullish customer throws `TypeError` (still cleaned up as a failure). Spec asserts only "rejects + marks FAILED", which holds either way.
2. `subscription.service.ts:414-421` — doc comment for a removed `endDiscountIfExhausted` sits above `listPlans`.

## Review Focus

1. Code with surrounding spaces / lower case (`" fake10 "`) must be normalized → Task 3 pins it.
2. Unique violation wrapped in `cause` (Drizzle shape) vs top-level → Task 2 `it.each` pins both.
3. Asaas timeout (`ServiceUnavailableException`) on subscription creation must NOT release the redemption or mark FAILED → Task 4.
4. Cleanup itself failing must still surface the original Asaas error → Task 4.
5. Past-due transitions when nothing matches must not query the DB → Task 5.

---

### Task 1: Rewrite the testing guide

**Files:**
- Modify: `specs/TEST.md` (sections 7, 8, 11, 12; add "Shared test helpers")
- Modify: `AGENTS.md` ("Test-writing essentials" bullets)

- [ ] **Step 1:** Replace section 7 "What to cover" with a "safety net" checklist: every `throw`/`catch` and dependency reject; compensation/cleanup paths; real boundaries once (limit−1, limit) via `it.each`; return value shape; data sent to external services. Add an explicit **Do not test** list: lookup-by-id/filter args already implied by a behavior test, call counts/order unless order is the contract, `not.toHaveBeenCalled` unless absence is a guarantee, DI wiring/"should be defined", logs unless they're the only signal of an orphan, per-field duplicated boundaries.
- [ ] **Step 2:** Add rule "A test must fail on a behavior regression and pass on a behavior-preserving refactor." to section 8; drop "exact expected arguments … expected number of times" from section 7.
- [ ] **Step 3:** Add "Shared test helpers" section: when scaffolding exceeds ~100 lines, move it to `<file>.testing.ts` next to the spec; such files are excluded from the build (see Task 2).
- [ ] **Step 4:** Section 11 step 6: compare coverage against the pre-change baseline; any lost branch must be listed. Section 12: replace "every branch … covered" with "every failure path covered; no lost branch vs baseline unless justified".
- [ ] **Step 5:** In `AGENTS.md`, replace "Cover happy paths, every branch, guard clauses, empty/boundary inputs…" with "Cover every failure path and the essential edge cases; assert outcomes, not internals (see specs/TEST.md §7)."

### Task 2: Extract helpers + rewrite validation & existing-subscription tests

**Files:**
- Create: `src/subscription/subscription.service.testing.ts`
- Modify: `tsconfig.build.json` — add `"**/*.testing.ts"` to `exclude`
- Modify: `src/subscription/subscription.service.spec.ts`

**Interfaces — Produces** (exported from `.testing.ts`):
- Constants `NOW, USER_ID, PLAN_ID, SUBSCRIPTION_ID, PROMO_ID`; types `PlanRow, PromoRow, SubscriptionRow, QueryRecord, DbMock`
- `createDbMock(): DbMock` (unchanged API: `on`, `ran`, `queries`, `onTransactionEnd`, `transaction`), `whereParams(q)`, `reservationCutoffOf(q)`
- `createPaymentServiceMock()`, `createBeliargeMock()`, `createLifecycleMock()`
- `buildUser, buildPlan, buildPromo, buildSubscriptionRow, buildPayload, buildAsaasCustomer, buildAsaasSubscription, buildAsaasPayment`
- `arrangeStatefulSubscriptions(db)`, `arrangeLockedPromo(db, overrides?)`, `arrangeAnyUser(db)` (moved out of the race `describe`, now take `db` as a parameter)

- [ ] **Step 1:** Move the code above `describe("SubscriptionService")` (spec lines 36-336) and the three race arrangers into the helper; spec imports them. Run `npx vitest run src/subscription/subscription.service.spec.ts` → 111 passed (pure move).
- [ ] **Step 2:** Rewrite `describe("validation")` (replaces "user" + "plan"):
  - `should throw UnauthorizedException without writing anything when the user no longer exists`
  - `it.each` plan rows `[]`, `{is_active:false}`, `{is_active:null}`, `{price:499}` → `should throw BadRequestException without writing anything when the plan is %s`
  - `should accept a plan priced exactly at the minimum charge` (price 500)
  - `it.each` intervals `WEEKLY→WEEKLY, MONTLY→MONTHLY, monthly→MONTHLY, Yearly→YEARLY, QUARTERLY, SEMIANNUALLY` → cycle sent to Asaas
  - `it.each` `"DAILY"`, `" MONTHLY "` → `InternalServerErrorException`, nothing written
  - `it.each` `[2990, 29.9], [501, 5.01]` → value sent to Asaas in BRL
- [ ] **Step 3:** Rewrite `describe("existing subscription")`:
  - `it.each(["ACTIVE","EXPIRED"])` → `ConflictException`, cleanup not called, nothing written
  - PENDING + cleanup `UNRESOLVED` → `ConflictException`
  - PENDING + cleanup `PAID` → `BadRequestException("Subscription Already paid")`, nothing written
  - PENDING + cleanup resolved → subscribes (insert happens, result returned)
  - cleanup rejects → rejects with that error, nothing written
  - `it.each` unique violation top-level / in `cause` with `one_live_subscription_per_user` → `ConflictException`
  - `it.each` other constraint / no constraint → rethrows the original error (`toBe`)
- [ ] **Step 4:** Run spec → all pass. Run `npx tsc --noEmit` and `npm run lint` → clean.

### Task 3: Rewrite promo-code tests

**Files:** Modify `src/subscription/subscription.service.spec.ts`
**Consumes:** Task 2 helpers; `PROMO_RESERVATION_MS` from the service.

- [ ] **Step 1:** `describe("promo code")`, ≤ 14 blocks:
  - `it.each([undefined, "", "   "])` → no promo select, no `discount` key sent to Asaas, `discountedPrice: null`
  - `should look the code up trimmed and upper-cased when it is sent as " fake10 "` → `whereParams` of promo select = `["FAKE10"]`
  - `it.each` rejected codes → `BadRequestException`, no subscription/redemption left, Asaas not called: not found; `isValid:false`; `discountType:null`; `discountValue:0`; `startsAt: NOW+1ms`; `endsAt: NOW−1ms`; fixed discount leaving price < 500
  - `it.each` accepted boundaries: `endsAt: NOW`, `startsAt: NOW`, discounted price == 500
  - `it.each` global limit: count `max−1` accepts, count `max` rejects; same table for user limit
  - `should only count redemptions reserved after NOW − PROMO_RESERVATION_MS` → `reservationCutoffOf(query) === NOW − PROMO_RESERVATION_MS`
  - percentage code (10% of 2990): Asaas gets `value: 29.9`, `discount: {value: 10, type: "PERCENTAGE"}`; result `discountedPrice: 2691`, `discountedCycles: 3`
  - fixed code: Asaas gets fixed BRL discount; result = price − discount
  - records PENDING redemption with `promoCodeId`, `userId`, `subscriptionId`, `discountType`, `discountValue`, `durationInCicle`
  - redemption insert rejects → rejects, no subscription left, Asaas not called
  - promo select rejects → rejects, nothing written
  - redemption count returns `[]` → rejects
- [ ] **Step 2:** Check percentage/fixed expected values against `src/subscription/promo-discount.ts` before asserting. Run spec → pass.

### Task 4: Rewrite happy path, Asaas and DB failure tests

**Files:** Modify `src/subscription/subscription.service.spec.ts`

- [ ] **Step 1:** `describe("happy path")`, ≤ 7 blocks:
  - full result `toEqual` (row + `customerId`, `asaasSubscriptionId`, `paymentMethod`, `paymentUrl`, `originalPrice`, `discountedPrice: null`, `discountedCycles: null`)
  - Asaas customer created from body + stored user; Asaas subscription created with `customer, billingType, value, nextDueDate: "2026-11-13", cycle, description, externalReference: SUBSCRIPTION_ID`
  - customer id and Asaas subscription id stored on the local row
  - Asaas called only after the transaction ended (the one order test kept)
  - `nextDueDate` is the UTC date at `2026-11-14T02:30:00Z` (late evening in Brazil)
  - reuses previous customer id, `createCustomer` not called
  - first charge stored as PENDING payment; storing it fails → still resolves
- [ ] **Step 2:** `describe("payment url")`: `it.each` no payments / no `invoiceUrl` / listing rejects → `paymentUrl: null` and subscription returned.
- [ ] **Step 3:** `describe("failures before Asaas has the subscription")` — every case rethrows the original error, marks the intent FAILED only while PENDING (`expectMarkedFailed`) and deletes its PENDING redemption:
  - `it.each`: `createCustomer` rejects (incl. `ServiceUnavailableException`); previous-customer select rejects; storing customer id rejects (+ `createSubscription` not called); `createSubscription` rejects with `BadGatewayException`; Asaas subscription without `id`
  - insert returns no row → rejects, Asaas not called, no redemption
- [ ] **Step 4:** `describe("failures after Asaas may have the subscription")`:
  - `createSubscription` rejects with `ServiceUnavailableException` → rethrows, not FAILED, redemption kept, error log mentions `SUBSCRIPTION_ID`
  - storing Asaas id rejects → rethrows, not FAILED, redemption kept, error log mentions both `SUBSCRIPTION_ID` and `sub_fake_1`
- [ ] **Step 5:** `describe("cleanup failures")`: marking FAILED rejects → original Asaas error surfaces, redemption still deleted; deleting redemption rejects → original error surfaces, still marked FAILED.
- [ ] **Step 6:** Run spec → pass.

### Task 5: Trim race conditions, cover listPlans and past-due methods

**Files:** Modify `src/subscription/subscription.service.spec.ts`

- [ ] **Step 1:** `describe("race conditions")`, ≤ 8 blocks, using the Task 2 arrangers:
  - second request after the first finished → `ConflictException`
  - same user, two simultaneous requests → exactly one fulfilled, the other `ConflictException`, one Asaas subscription, one local row
  - same user, two plans simultaneously → one Asaas customer
  - two users simultaneously → both fulfilled
  - same user, same code twice simultaneously → one redemption
  - last redemption, two users → one wins, loser has no subscription row left
  - Asaas fails for the first user → second user gets the last redemption
  - unpaid intent holds the last redemption inside the window, frees it after `PROMO_RESERVATION_MS` (`it.each` on elapsed time)
  - keep "should not touch a subscription that was paid while the request was still running" if it pins a distinct guarantee; otherwise drop and note why.
- [ ] **Step 2:** `describe("listPlans")`: returns active plans; `[]` when none; rejects when the query fails.
- [ ] **Step 3:** `describe.each` over `["markPastDue", "ACTIVE", "EXPIRED"]`, `["reactivatePastDue", "EXPIRED", "ACTIVE"]`:
  - returns `false` and runs no update when neither reference nor Asaas id is given
  - returns `true` and sets status to the target when a row is updated
  - returns `false` when no row in the source status matched
  - rejects when the update fails
- [ ] **Step 4:** Run spec → pass.

### Task 6: Verify

- [ ] **Step 1:** `npx vitest run src/subscription/subscription.service.spec.ts --coverage --coverage.include=src/subscription/subscription.service.ts` → every metric ≥ baseline; only line 366 uncovered.
- [ ] **Step 2:** `wc -l` + `grep -cE "^\s*it(\.each)?\("` on the spec → within size targets.
- [ ] **Step 3:** `npm test`, `npm run lint`, `npx tsc --noEmit`, `npm run build` → all clean (build proves `.testing.ts` is excluded).
- [ ] **Step 4:** Report: before/after counts, coverage table, the two Known Source Issues, any dropped test that lost a branch.
