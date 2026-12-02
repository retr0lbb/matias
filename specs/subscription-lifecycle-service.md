# SubscriptionLifecycleService

`SubscriptionService` ↔ `MrBeliargeService` was a circular dependency. The
lifecycle operations the crons and the webhook need moved out of
`SubscriptionService` into `src/shared/services/subscription-lifetime.ts`:

- `activateFromPayment`, `deactivate`, `linkAsaasSubscription`,
  `endDiscountIfExhausted`, `matchSubscription`.

`SubscriptionService` keeps `createSubscription`, `reactivatePastDue`,
`markPastDue` and `listPlans`.

## Finishing the refactor

- `matchSubscription` is a pure function again in
  `src/subscription/subscription-match.ts`. `PaymentRecordService` imports it;
  `SubscriptionLifecycleService.matchSubscription` delegates to it.
- `AsaasWebhookController` injects `SubscriptionLifecycleService` for
  activation, deactivation and the discount check.
- Wiring: `SharedModule` provides and exports the service and imports
  `PaymentModule` (Drizzle is global). `BeliargeModule`, `OlafModule` and
  `SubscriptionModule` import `SharedModule` instead of providing their own
  copy.
- Cleanup: `MrBeliargeService` no longer depends on `SubscriptionService`, so
  the `forwardRef` in `SubscriptionService` goes, and so do the unused
  `SubscriptionService` imports in the beliarge and Olaf services.

## Specs

- `olaf.service.spec.ts`, `beliarge.service.spec.ts`: mock
  `SubscriptionLifecycleService` instead of `SubscriptionService`.
- `subscription.service.spec.ts`: provide a lifecycle mock; the tests of the
  moved methods go to `src/shared/services/subscription-lifetime.spec.ts`.
- `asaas-webhook.controller.spec.ts`: the moved calls are expected on the
  lifecycle mock.
