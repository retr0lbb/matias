# Subscription gap fixes

Closes the `GAP` tests left in `payment.service.spec.ts` and
`subscription.service.spec.ts` after the orphan work
(see [asaas-orphan-subscriptions.md](asaas-orphan-subscriptions.md)).

## PaymentService — do not trust a 2xx blindly

- `request()`: a 2xx whose body is not JSON (or is empty) throws
  `BadGatewayException` instead of a raw `SyntaxError`, and is logged.
- `createCustomer` / `createSubscription`: a 2xx without an `id` (`null`, `{}`,
  `id: null`) throws `BadGatewayException`.
- `listSubscriptionPayments`: a `null` body returns `[]`.

## SubscriptionService.createSubscription

- **Plan checks:** only `is_active === true` can be subscribed (`null` is hidden
  by `listPlans` too). A price below `MIN_CHARGE_CENTS` (R$ 5,00, the Asaas
  minimum) is rejected with the same `BadRequestException("Cannot subscribe to
  this plan")`, before anything is written.
- **409 only for our index:** a unique violation becomes the
  "User already has a subscription in progress or active" 409 only when the
  constraint is `one_live_subscription_per_user` (on the error or its `cause`).
  Any other unique violation is rethrown as-is.
- **Asaas timeout on subscription creation:** a `ServiceUnavailableException`
  from `paymentService.createSubscription` means the outcome is unknown. The
  intent stays `PENDING` and keeps its redemption, like an orphan: MrBeliarge
  (on retry, after 5 min) and CountOlaf (after 1 h) look it up on Asaas by our
  id and link it, or end it.
- **Promo reservation window:** a `PENDING` redemption counts against
  `maxRedemptionsGlobal` / `maxRedemptionsUser` only while it was created in the
  last 24 h (`PROMO_RESERVATION_MS`). `APPLIED` always counts. Known edge: if
  the old intent is paid after the window, the code can go one over its limit.
