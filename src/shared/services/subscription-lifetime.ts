import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, count, eq, inArray, isNull } from "drizzle-orm";
import { NodePgDatabase } from "drizzle-orm/node-postgres";
import { paymentTables } from "../../db/schemas/payments.js";
import { promoCodeRedemptions } from "../../db/schemas/promo-code-redemptions.js";
import { subscriptionTable } from "../../db/schemas/subscriptions.js";
import { userTable } from "../../db/schemas/user.js";
import { PaymentService } from "../../payment/payment.service.js";
import { matchSubscription } from "../../subscription/subscription-match.js";

@Injectable()
export class SubscriptionLifecycleService {
	constructor(
		@InjectDrizzle() private readonly db: NodePgDatabase,
		private readonly paymentService: PaymentService,
	) {}

	/** See {@link matchSubscription}. */
	matchSubscription(
		externalReference: string | null | undefined,
		asaasSubscriptionId: string | null | undefined,
	) {
		return matchSubscription(externalReference, asaasSubscriptionId);
	}

	/**
	 * Activates the PENDING subscription a paid Asaas charge belongs to and
	 * moves the user to the plan. `externalReference` is the local subscription
	 * id we sent to Asaas; when it is missing or not ours, the Asaas subscription
	 * id is used instead. Returns false when there is nothing to activate
	 * (unknown reference, or already activated by an earlier delivery).
	 */
	async activateFromPayment(
		externalReference: string | null | undefined,
		asaasSubscriptionId?: string | null,
	): Promise<boolean> {
		const match = this.matchSubscription(externalReference, asaasSubscriptionId);
		if (!match) return false;

		return this.db.transaction(async (tx) => {
			const [activated] = await tx
				.update(subscriptionTable)
				.set({ status: "ACTIVE", subscribedAt: new Date() })
				.where(and(match, eq(subscriptionTable.status, "PENDING")))
				.returning();

			if (!activated) return false;

			// The first payment is what turns a reserved promo code into a used one.
			await tx
				.update(promoCodeRedemptions)
				.set({ status: "APPLIED", redeemedAt: new Date() })
				.where(
					and(
						eq(promoCodeRedemptions.subscriptionId, activated.id),
						eq(promoCodeRedemptions.status, "PENDING"),
					),
				);

			// Limits come from the subscription's plan (UsageService.resolvePlan);
			// the new plan's usage cycle starts today.
			await tx
				.update(userTable)
				.set({ cycleAnchorAt: new Date() })
				.where(eq(userTable.id, activated.user_id));

			return true;
		});
	}

	/**
	 * Ends a live subscription (refund, chargeback, cancellation on Asaas) and
	 * moves the user back to the free plan. Returns false when there is no live
	 * subscription to end.
	 */
	async deactivate(
		externalReference: string | null | undefined,
		asaasSubscriptionId: string | null | undefined,
		reason: string,
	): Promise<boolean> {
		const match = this.matchSubscription(externalReference, asaasSubscriptionId);
		if (!match) return false;

		return this.db.transaction(async (tx) => {
			const [ended] = await tx
				.update(subscriptionTable)
				.set({ status: "INACTIVE", cancelledAt: new Date(), cancelReason: reason })
				.where(and(match, inArray(subscriptionTable.status, ["PENDING", "ACTIVE", "EXPIRED"])))
				.returning();

			if (!ended) return false;
			// The user has no live subscription now, so UsageService falls back to the free plan.

			// A revoked redemption no longer counts toward the limits of the code.
			await tx
				.update(promoCodeRedemptions)
				.set({ status: "REVOKED" })
				.where(
					and(
						eq(promoCodeRedemptions.subscriptionId, ended.id),
						inArray(promoCodeRedemptions.status, ["PENDING", "APPLIED"]),
					),
				);

			return true;
		});
	}

	/**
	 * Stores the Asaas subscription id on a local subscription that has none
	 * (an orphan left by a failed createSubscription). Returns false when the
	 * row is gone or already has an Asaas id.
	 */
	async linkAsaasSubscription(id: string, asaasSubscriptionId: string): Promise<boolean> {
		const linked = await this.db
			.update(subscriptionTable)
			.set({ asaasSubscriptionId })
			.where(and(eq(subscriptionTable.id, id), isNull(subscriptionTable.asaasSubscriptionId)))
			.returning({ id: subscriptionTable.id });

		return linked.length > 0;
	}

	async endDiscountIfExhausted(
		externalReference: string | null | undefined,
		asaasSubscriptionId?: string | null,
	): Promise<boolean> {
		const match = this.matchSubscription(externalReference, asaasSubscriptionId);
		if (!match) return false;

		const [subscription] = await this.db
			.select({
				id: subscriptionTable.id,
				asaasSubscriptionId: subscriptionTable.asaasSubscriptionId,
			})
			.from(subscriptionTable)
			.where(match)
			.limit(1);
		if (!subscription?.asaasSubscriptionId) return false;

		const [redemption] = await this.db
			.select()
			.from(promoCodeRedemptions)
			.where(
				and(
					eq(promoCodeRedemptions.subscriptionId, subscription.id),
					eq(promoCodeRedemptions.status, "APPLIED"),
					isNull(promoCodeRedemptions.discountRemovedAt),
				),
			)
			.limit(1);
		if (!redemption?.discountType) return false;

		// One row per charge, so a card's CONFIRMED + RECEIVED pair counts once.
		const [paid] = await this.db
			.select({ count: count() })
			.from(paymentTables)
			.where(
				and(eq(paymentTables.subscriptionId, subscription.id), eq(paymentTables.status, "PAID")),
			);
		if ((paid?.count ?? 0) < redemption.durationInCicle) return false;

		await this.paymentService.updateSubscription(subscription.asaasSubscriptionId, {
			discount: { value: 0, dueDateLimitDays: 0, type: redemption.discountType },
			updatePendingPayments: true,
		});

		await this.db
			.update(promoCodeRedemptions)
			.set({ discountRemovedAt: new Date() })
			.where(eq(promoCodeRedemptions.id, redemption.id));

		return true;
	}
}
