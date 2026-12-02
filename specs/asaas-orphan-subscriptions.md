# Asaas orphan subscriptions

## Problem

`SubscriptionService.createSubscription` creates the subscription on Asaas and
then stores its id locally. When that local write fails, the `catch` block marks
the intent `FAILED` and releases its promo-code redemption, while Asaas keeps a
live, billable subscription that nothing local points to.

Gaps covered (`subscription.service.spec.ts`):

- should not mark the local subscription FAILED when storing the Asaas subscription id fails
- should keep the redemption when storing the Asaas subscription id fails

## Design

### SubscriptionService

- `createSubscription`: once Asaas returned a subscription id, a later failure
  leaves the intent `PENDING` (no Asaas id) and keeps the redemption. It logs the
  orphan and rethrows. Failures before that point keep today's cleanup (`FAILED`
  plus release of the redemption).
- New `linkAsaasSubscription(id, asaasSubscriptionId)`: stores the Asaas id on a
  row that has none (`where id = ? and asaas_subscription_id is null`). Returns
  whether a row was linked.

### PaymentService

- New `findSubscriptionByExternalReference(externalReference)`:
  `GET /subscriptions?externalReference=<id>`. Returns the first non-deleted
  match, or `null`.

### CountOlafService (the orphan handler)

- Orphan age uses `createdAt`. `subscribedAt` lost its default and is null
  until activation.
- A `PENDING` row without an Asaas id older than `ORPHAN_AFTER_MS` is looked up
  on Asaas by its local id:
  - found → link the id, then reconcile it like any other subscription
    (charges, activation, discount, or ending it when it is no longer ACTIVE);
  - not found → deactivate with `OLAF_NOT_ON_ASAAS` (unchanged).

### MrBeliargeService.cleanPreviousSub

- A `PENDING` row without an Asaas id (older than 5 min) is looked up on Asaas
  by its local id before anything is deleted:
  - found → link the id and continue the existing flow (paid → `PAID`,
    unpaid → cancel on Asaas and delete locally);
  - not found → delete locally (unchanged).

## Tests

- `subscription.service.spec.ts`: the two gaps above pass; the new
  `linkAsaasSubscription` has its own `describe`.
- `olaf.service.spec.ts`: orphan age from `createdAt`; lookup found / not found /
  lookup failure; the linked subscription goes through the normal reconcile.
- `payment.service.spec.ts`: `findSubscriptionByExternalReference`.
