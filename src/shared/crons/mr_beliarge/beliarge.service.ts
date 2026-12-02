import { forwardRef, Inject, Injectable, Logger } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, eq, inArray, lt, min } from "drizzle-orm";
import { NodePgDatabase } from "drizzle-orm/node-postgres";
import { paymentTables } from "../../../db/schemas/payments.js";
import type { AsaasSubscription } from "../../../payment/dto/asaas-subscription.dto.js";
import { Subscription, subscriptionTable } from "../../../db/schemas/subscriptions.js";
import { PaymentService } from "../../../payment/payment.service.js";
import { SubscriptionService } from "../../../subscription/subscription.service.js";

/** Days an overdue charge may stay unpaid before the subscription ends. */
export const GRACE_DAYS = 3;
export const BELIARGE_REASON = "BELIARGE_OVERDUE_GRACE_EXPIRED";
const TIME_ZONE = "America/Sao_Paulo";

export interface DelinquentSubscription {
	id: string;
	asaasSubscriptionId: string | null;
	oldestOverdueDueDate: string | null;
}

export interface BeliargeSummary {
	checked: number;
	deactivated: number;
	failed: number;
}

export enum CLEANUP_STATUS_ENUM {
	CLEANED,
	PAID,
	UNRESOLVED,
}

const PAID_STATUSES = new Set<string>(["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"]);

/**
 * The last `due_date` (`YYYY-MM-DD`, in São Paulo time) still inside the grace
 * period: a charge due before it has been overdue for more than GRACE_DAYS.
 */
export function graceCutoff(now: Date): string {
	const today = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(now);
	const cutoff = new Date(`${today}T00:00:00.000Z`);
	cutoff.setUTCDate(cutoff.getUTCDate() - GRACE_DAYS);
	return cutoff.toISOString().slice(0, 10);
}

/**
 * Ends live subscriptions whose oldest overdue charge is past the grace
 * period: deactivates them on Asaas (not deleted) and then locally.
 */
@Injectable()
export class MrBeliargeService {
	private readonly logger = new Logger(MrBeliargeService.name);
	private static readonly ORPHAN_MIN_AGE_MS = 5 * 60 * 1000;

	constructor(
		@InjectDrizzle() private readonly db: NodePgDatabase,
		private readonly paymentService: PaymentService,
		// SubscriptionService also injects this service, so both sides use forwardRef.
		@Inject(forwardRef(() => SubscriptionService))
		private readonly subscriptionService: SubscriptionService,
	) {}

	/**
	 * Live subscriptions (ACTIVE included, in case the PAYMENT_OVERDUE webhook
	 * was missed) with an OVERDUE charge due before the grace cutoff.
	 */
	async findDelinquent(now: Date): Promise<DelinquentSubscription[]> {
		const oldestOverdue = min(paymentTables.dueDate);

		return this.db
			.select({
				id: subscriptionTable.id,
				asaasSubscriptionId: subscriptionTable.asaasSubscriptionId,
				oldestOverdueDueDate: oldestOverdue,
			})
			.from(subscriptionTable)
			.innerJoin(paymentTables, eq(paymentTables.subscriptionId, subscriptionTable.id))
			.where(
				and(
					inArray(subscriptionTable.status, ["ACTIVE", "EXPIRED"]),
					eq(paymentTables.status, "OVERDUE"),
				),
			)
			.groupBy(subscriptionTable.id)
			.having(lt(oldestOverdue, graceCutoff(now)));
	}

	/**
	 * Deactivates every delinquent subscription. An Asaas failure skips that
	 * subscription without touching it locally, so the next run retries it.
	 */
	async run(now: Date = new Date()): Promise<BeliargeSummary> {
		const delinquent = await this.findDelinquent(now);
		const summary: BeliargeSummary = { checked: delinquent.length, deactivated: 0, failed: 0 };

		for (const subscription of delinquent) {
			try {
				if (subscription.asaasSubscriptionId) {
					await this.paymentService.deactivateSubscription(subscription.asaasSubscriptionId);
				}

				const ended = await this.subscriptionService.deactivate(
					subscription.id,
					subscription.asaasSubscriptionId,
					BELIARGE_REASON,
				);
				if (ended) {
					summary.deactivated++;
					this.logger.warn(
						`Subscription ${subscription.id} deactivated: overdue since ${subscription.oldestOverdueDueDate}`,
					);
				}
			} catch (error) {
				summary.failed++;
				this.logger.error(
					`Could not deactivate subscription ${subscription.id}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}

		return summary;
	}

	async cleanPreviousSub(sub: Subscription): Promise<CLEANUP_STATUS_ENUM> {
		let asaasSubscriptionId = sub.asaasSubscriptionId;
		let remote: AsaasSubscription | null;

		if (!asaasSubscriptionId) {
			const age = Date.now() - sub.createdAt.getTime();
			if (age < MrBeliargeService.ORPHAN_MIN_AGE_MS) {
				return CLEANUP_STATUS_ENUM.UNRESOLVED;
			}

			// createSubscription may have created it on Asaas and then failed to
			// store the id: deleting it now would leave a billable orphan.
			remote = await this.paymentService.findSubscriptionByExternalReference(sub.id);
			if (!remote) {
				return (await this.deletePendingLocal(sub))
					? CLEANUP_STATUS_ENUM.CLEANED
					: this.resolveLostRace(sub);
			}

			asaasSubscriptionId = remote.id;
			await this.subscriptionService.linkAsaasSubscription(sub.id, asaasSubscriptionId);
		} else {
			remote = await this.paymentService.findSubscription(asaasSubscriptionId);
			if (remote === null || remote === undefined) {
				return (await this.deletePendingLocal(sub))
					? CLEANUP_STATUS_ENUM.CLEANED
					: this.resolveLostRace(sub);
			}
		}

		const payments = await this.paymentService.listSubscriptionPayments(asaasSubscriptionId);

		if (payments.some((p) => PAID_STATUSES.has(p.status))) {
			const activated = await this.subscriptionService.activateFromPayment(
				remote.externalReference,
				asaasSubscriptionId,
			);

			return activated ? CLEANUP_STATUS_ENUM.PAID : this.resolveLostRace(sub);
		}

		this.logger.log(`Subscription ${sub.id} has no paid charge, cancelling`);

		const removed = await this.db.transaction(async (tx) => {
			const deleted = await tx
				.delete(subscriptionTable)
				.where(and(eq(subscriptionTable.id, sub.id), eq(subscriptionTable.status, "PENDING")))
				.returning({ id: subscriptionTable.id });

			if (deleted.length === 0) return false;

			await this.paymentService.deactivateSubscription(asaasSubscriptionId);
			return true;
		});

		return removed ? CLEANUP_STATUS_ENUM.CLEANED : this.resolveLostRace(sub);
	}

	private async deletePendingLocal(sub: Subscription): Promise<boolean> {
		const deleted = await this.db
			.delete(subscriptionTable)
			.where(and(eq(subscriptionTable.id, sub.id), eq(subscriptionTable.status, "PENDING")))
			.returning({ id: subscriptionTable.id });

		return deleted.length > 0;
	}

	private async resolveLostRace(sub: Subscription): Promise<CLEANUP_STATUS_ENUM> {
		const [current] = await this.db
			.select({ status: subscriptionTable.status })
			.from(subscriptionTable)
			.where(eq(subscriptionTable.id, sub.id))
			.limit(1);

		if (!current) return CLEANUP_STATUS_ENUM.CLEANED; // someone else already removed it
		return current.status === "ACTIVE" ? CLEANUP_STATUS_ENUM.PAID : CLEANUP_STATUS_ENUM.UNRESOLVED;
	}
}
