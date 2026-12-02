import {
	BadGatewayException,
	BadRequestException,
	ConflictException,
	forwardRef,
	Inject,
	Injectable,
	InternalServerErrorException,
	Logger,
	ServiceUnavailableException,
	UnauthorizedException,
} from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, count, eq, gt, inArray, isNotNull, isNull, not, or, type SQL } from "drizzle-orm";
import { NodePgDatabase } from "drizzle-orm/node-postgres";
import { paymentTables } from "../db/schemas/payments.js";
import { planTable } from "../db/schemas/plans.js";
import { promoCodeRedemptions } from "../db/schemas/promo-code-redemptions.js";
import { promoCodesTable } from "../db/schemas/promo-codes.js";
import { subscriptionTable } from "../db/schemas/subscriptions.js";
import { User, userTable } from "../db/schemas/user.js";
import type { AsaasCycle } from "../payment/dto/asaas-subscription.dto.js";
import { PaymentService } from "../payment/payment.service.js";
import {
	CLEANUP_STATUS_ENUM,
	MrBeliargeService,
} from "../shared/crons/mr_beliarge/beliarge.service.js";
import { SubscribeDTO } from "./dto/create-subscription.dto.js";
import { type AsaasCharge, toPaymentRow } from "./payment-record.js";
import { discountedPrice, MIN_CHARGE_CENTS, toAsaasDiscount } from "./promo-discount.js";
import { matchSubscription } from "./subscription-match.js";

/**
 * How long an unpaid intent keeps its promo-code reservation. After that its
 * PENDING redemption no longer counts against the limits of the code.
 */
export const PROMO_RESERVATION_MS = 24 * 60 * 60 * 1000;

// plans.billing_interval -> Asaas cycle. "MONTLY" is how the current Pro plan
// row is spelled in the database.
const ASAAS_CYCLE_BY_INTERVAL: Record<string, AsaasCycle | undefined> = {
	WEEKLY: "WEEKLY",
	MONTHLY: "MONTHLY",
	MONTLY: "MONTHLY",
	QUARTERLY: "QUARTERLY",
	SEMIANNUALLY: "SEMIANNUALLY",
	YEARLY: "YEARLY",
};

@Injectable()
export class SubscriptionService {
	private readonly logger = new Logger(SubscriptionService.name);

	constructor(
		@InjectDrizzle() private readonly db: NodePgDatabase,
		private readonly paymentService: PaymentService,
		// MrBeliargeService also injects this service, so both sides use forwardRef.
		@Inject(forwardRef(() => MrBeliargeService))
		private readonly beliarge: MrBeliargeService,
	) {}

	async createSubscription(user: User, payload: SubscribeDTO) {
		const [foundUser] = await this.db.select().from(userTable).where(eq(userTable.id, user.id));
		if (!foundUser) throw new UnauthorizedException("User not logged in");

		const [plann] = await this.db.select().from(planTable).where(eq(planTable.id, payload.planId));

		// is_active null is hidden by listPlans too; below the minimum Asaas refuses the charge.
		if (!plann || plann.is_active !== true || plann.price < MIN_CHARGE_CENTS) {
			throw new BadRequestException("Cannot subscribe to this plan");
		}

		const cycle = ASAAS_CYCLE_BY_INTERVAL[plann.billing_interval.toUpperCase()];
		if (!cycle) {
			throw new InternalServerErrorException("Plan has an unsupported billing interval");
		}

		const [hasAlreadyASubscription] = await this.db
			.select()
			.from(subscriptionTable)
			.where(
				and(
					eq(subscriptionTable.plan_id, payload.planId),
					eq(subscriptionTable.user_id, user.id),
					not(eq(subscriptionTable.status, "INACTIVE")),
					not(eq(subscriptionTable.status, "FAILED")),
				),
			);

		if (hasAlreadyASubscription) {
			const cleanupStatus =
				hasAlreadyASubscription.status === "PENDING" || hasAlreadyASubscription.status === "FAILED"
					? await this.beliarge.cleanPreviousSub(hasAlreadyASubscription)
					: CLEANUP_STATUS_ENUM.UNRESOLVED;

			if (cleanupStatus === CLEANUP_STATUS_ENUM.UNRESOLVED)
				throw new ConflictException("Subscription already exists"); //tratar melhor esse erro

			if (cleanupStatus === CLEANUP_STATUS_ENUM.PAID) {
				throw new BadRequestException("Subscription Already paid");
			}
		}

		const discountCode = payload.discountCode?.trim().toUpperCase() || undefined;
		const { newSubscription, promo } = await this.db
			.transaction(async (tx) => {
				const [newSubscription] = await tx
					.insert(subscriptionTable)
					.values({
						plan_id: payload.planId,
						user_id: user.id,
						status: "PENDING",
					})
					.returning();

				if (!newSubscription) throw new Error("Failed to save subscription Intent");

				if (!discountCode) return { newSubscription, promo: null };

				const [coupon] = await tx
					.select()
					.from(promoCodesTable)
					.where(eq(promoCodesTable.code, discountCode))
					.for("update");

				if (!coupon) {
					throw new BadRequestException("Invalid promotional code");
				}

				if (!coupon.isValid || !coupon.discountType || coupon.discountValue <= 0) {
					throw new BadRequestException("Discount code is invalid");
				}

				if (new Date(coupon.startsAt) > new Date()) {
					throw new BadRequestException("Discount code is not active yet");
				}

				if (new Date(coupon.endsAt) < new Date()) {
					throw new BadRequestException("Discount code is expired");
				}

				// Throwing here rolls the pending subscription back.
				const priceWithDiscount = discountedPrice(
					plann.price,
					coupon.discountType,
					coupon.discountValue,
				);
				if (priceWithDiscount < MIN_CHARGE_CENTS) {
					throw new BadRequestException("Discount code cannot be applied to this plan");
				}

				if (coupon.maxRedemptionsGlobal !== null) {
					const [redeemed] = await tx
						.select({ count: count() })
						.from(promoCodeRedemptions)
						.where(
							and(
								eq(promoCodeRedemptions.promoCodeId, coupon.id),
								countsAgainstLimits(),
							),
						);

					if (redeemed.count >= coupon.maxRedemptionsGlobal) {
						throw new BadRequestException("Maximum global request for this code");
					}
				}

				if (coupon.maxRedemptionsUser !== null) {
					const [userRedemptions] = await tx
						.select({ count: count() })
						.from(promoCodeRedemptions)
						.where(
							and(
								eq(promoCodeRedemptions.promoCodeId, coupon.id),
								eq(promoCodeRedemptions.userId, user.id),
								countsAgainstLimits(),
							),
						);

					if (userRedemptions.count >= coupon.maxRedemptionsUser) {
						throw new BadRequestException("This account already registered a coupon");
					}
				}

				await tx.insert(promoCodeRedemptions).values({
					discountValue: coupon.discountValue,
					durationInCicle: coupon.durationInCicle,
					promoCodeId: coupon.id,
					userId: user.id,
					subscriptionId: newSubscription.id,
					discountType: coupon.discountType,
					status: "PENDING",
				});

				return {
					newSubscription,
					promo: {
						discount: toAsaasDiscount(coupon.discountType, coupon.discountValue),
						discountedPrice: priceWithDiscount,
						cycles: coupon.durationInCicle,
					},
				};
			})
			.catch((error) => {
				if (isUniqueViolation(error)) {
					throw new ConflictException("User already has a subscription in progress or active");
				}
				throw error;
			});

		// Set once Asaas created the subscription: from then on Asaas bills it, so
		// a local failure must not end the intent nor release its redemption.
		let createdOnAsaasId: string | undefined;
		// Set when Asaas did not answer the subscription creation: it may exist.
		let asaasOutcomeUnknown = false;

		try {
			const customerId = await this.resolveCustomerId(foundUser, payload);

			if (!customerId) {
				throw new Error("No customer provided");
			}

			await this.db
				.update(subscriptionTable)
				.set({ customerId })
				.where(eq(subscriptionTable.id, newSubscription.id));

			const asaasSubscription = await this.paymentService
				.createSubscription({
					customer: customerId,
					billingType: payload.paymentMethod,
					value: plann.price / 100, // plan price is stored in cents
					nextDueDate: new Date().toISOString().slice(0, 10),
					cycle,
					description: plann.name,
					externalReference: newSubscription.id,
					// The value stays the full price: Asaas applies the discount to each
					// charge until endDiscountIfExhausted removes it.
					...(promo ? { discount: promo.discount } : {}),
				})
				.catch((error: unknown) => {
					// No answer (timeout, network): Asaas may have created it anyway.
					if (error instanceof ServiceUnavailableException) asaasOutcomeUnknown = true;
					throw error;
				});

			if (!asaasSubscription || !asaasSubscription.id) {
				throw new Error("Asaas failed to create subscription");
			}
			createdOnAsaasId = asaasSubscription.id;

			await this.db
				.update(subscriptionTable)
				.set({ asaasSubscriptionId: asaasSubscription.id })
				.where(eq(subscriptionTable.id, newSubscription.id));

			// The subscription already exists on Asaas at this point, so failing to
			// read the invoice link must not undo the local intent.
			const [firstPayment] = await this.paymentService
				.listSubscriptionPayments(asaasSubscription.id)
				.catch(() => []);

			if (firstPayment) {
				await this.storeFirstCharge(firstPayment, user.id, newSubscription.id);
			}

			return {
				...newSubscription,
				customerId,
				asaasSubscriptionId: asaasSubscription.id,
				paymentMethod: payload.paymentMethod,
				paymentUrl: firstPayment?.invoiceUrl ?? null,
				// Prices in cents. The discounted one holds for `discountedCycles`
				// charges, each only when paid by its due date.
				originalPrice: plann.price,
				discountedPrice: promo?.discountedPrice ?? null,
				discountedCycles: promo?.cycles ?? null,
			};
		} catch (error) {
			if (createdOnAsaasId) {
				// Left PENDING without its Asaas id: CountOlaf finds it on Asaas by
				// its externalReference and links it.
				this.logger.error(
					`Subscription ${newSubscription.id} exists on Asaas as ${createdOnAsaasId} but could not be stored locally; left PENDING for CountOlaf`,
				);
				throw error;
			}

			if (asaasOutcomeUnknown) {
				// Left PENDING: MrBeliarge (on a retry) and CountOlaf look it up on
				// Asaas by its externalReference, then link it or end it.
				this.logger.error(
					`Asaas did not answer the creation of subscription ${newSubscription.id}; left PENDING for CountOlaf`,
				);
				throw error;
			}

			await this.cleanUpFailedIntent(newSubscription.id);
			throw error;
		}
	}

	/**
	 * Marks a PENDING intent FAILED and releases its reserved promo code. Never
	 * throws: it runs while handling another error, which is the one the caller
	 * must see. Each step runs even when the other one fails; a step that fails
	 * is logged and left to the crons (CountOlaf / MrBeliarge).
	 */
	private async cleanUpFailedIntent(subscriptionId: string): Promise<void> {
		try {
			await this.db
				.update(subscriptionTable)
				.set({ status: "FAILED" })
				.where(
					and(eq(subscriptionTable.id, subscriptionId), eq(subscriptionTable.status, "PENDING")),
				);
		} catch (cleanupError) {
			this.logger.error(
				`Could not mark subscription ${subscriptionId} FAILED: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
			);
		}

		try {
			await this.db
				.delete(promoCodeRedemptions)
				.where(
					and(
						eq(promoCodeRedemptions.subscriptionId, subscriptionId),
						eq(promoCodeRedemptions.status, "PENDING"),
					),
				);
		} catch (cleanupError) {
			this.logger.error(
				`Could not release the promo code of subscription ${subscriptionId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
			);
		}
	}

	/**
	 * Stores the first charge of a subscription as PENDING. Never throws: the
	 * subscription already exists on Asaas, and the PAYMENT_CREATED webhook
	 * stores the same charge (it may even have done so already).
	 */
	private async storeFirstCharge(charge: AsaasCharge, userId: string, subscriptionId: string) {
		const row = toPaymentRow(charge, { userId, subscriptionId }, "PENDING");
		if (!row) return;

		try {
			await this.db.insert(paymentTables).values(row);
		} catch {
			// Already stored by the webhook, or the database failed; the webhook
			// events of this charge will store it either way.
		}
	}

	/** Asaas does not dedupe customers, so reuse the id from a previous subscription. */
	private async resolveCustomerId(user: User, payload: SubscribeDTO): Promise<string> {
		const [previous] = await this.db
			.select({ customerId: subscriptionTable.customerId })
			.from(subscriptionTable)
			.where(and(eq(subscriptionTable.user_id, user.id), isNotNull(subscriptionTable.customerId)))
			.limit(1);

		if (previous?.customerId) return previous.customerId;

		const customer = await this.paymentService.createCustomer({
			name: payload.fullName,
			cpfCnpj: payload.cpf,
			email: user.email,
			externalReference: user.id,
		});

		if (!user || !user.id) {
			throw new Error("Asaas Failed to create customer");
		}

		return customer.id;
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
		const match = matchSubscription(externalReference, asaasSubscriptionId);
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
	 * Moves a past due (`EXPIRED`) subscription back to ACTIVE when its overdue
	 * charge is finally paid. The user never left the plan, so only the
	 * subscription changes. Returns false when there is nothing past due.
	 */
	async reactivatePastDue(
		externalReference: string | null | undefined,
		asaasSubscriptionId?: string | null,
	): Promise<boolean> {
		const match = matchSubscription(externalReference, asaasSubscriptionId);
		if (!match) return false;

		const [reactivated] = await this.db
			.update(subscriptionTable)
			.set({ status: "ACTIVE" })
			.where(and(match, eq(subscriptionTable.status, "EXPIRED")))
			.returning({ id: subscriptionTable.id });

		return Boolean(reactivated);
	}

	/**
	 * Marks an ACTIVE subscription as past due (`EXPIRED`) when a charge is
	 * overdue. The subscription is still live and the user keeps the plan.
	 * Returns false when there is no active subscription to mark.
	 */
	async markPastDue(
		externalReference: string | null | undefined,
		asaasSubscriptionId?: string | null,
	): Promise<boolean> {
		const match = matchSubscription(externalReference, asaasSubscriptionId);
		if (!match) return false;

		const [pastDue] = await this.db
			.update(subscriptionTable)
			.set({ status: "EXPIRED" })
			.where(and(match, eq(subscriptionTable.status, "ACTIVE")))
			.returning({ id: subscriptionTable.id });

		return Boolean(pastDue);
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
		const match = matchSubscription(externalReference, asaasSubscriptionId);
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
	 * Removes the promo discount from the Asaas subscription once every
	 * discounted cycle was paid, so the next charges are the full price. Meant to
	 * run after a paid charge was stored in `payments`. Returns false when there
	 * is nothing to remove: no applied promo code, discount already removed, or
	 * discounted cycles still left. An Asaas failure is thrown and nothing is
	 * marked, so the next delivery of the event tries again.
	 */
	async endDiscountIfExhausted(
		externalReference: string | null | undefined,
		asaasSubscriptionId?: string | null,
	): Promise<boolean> {
		const match = matchSubscription(externalReference, asaasSubscriptionId);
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

	async listPlans() {
		const plans = await this.db.select().from(planTable).where(eq(planTable.is_active, true));
		return plans;
	}
}

const LIVE_SUBSCRIPTION_INDEX = "one_live_subscription_per_user";

/** A unique violation of the one-live-subscription-per-user index. */
function isUniqueViolation(error: unknown): boolean {
	type PgError = { code?: string; constraint?: string };
	const err = error as PgError & { cause?: PgError };
	// dependendo da versão do Drizzle, o erro do pg vem em `cause`
	return [err, err?.cause].some(
		(candidate) => candidate?.code === "23505" && candidate.constraint === LIVE_SUBSCRIPTION_INDEX,
	);
}

/**
 * Redemptions that hold a slot of a promo code: APPLIED ones, and PENDING ones
 * reserved inside the reservation window (a row without created_at counts).
 */
function countsAgainstLimits(): SQL | undefined {
	const reservedSince = new Date(Date.now() - PROMO_RESERVATION_MS);
	return or(
		eq(promoCodeRedemptions.status, "APPLIED"),
		and(
			eq(promoCodeRedemptions.status, "PENDING"),
			or(isNull(promoCodeRedemptions.createdAt), gt(promoCodeRedemptions.createdAt, reservedSince)),
		),
	);
}
