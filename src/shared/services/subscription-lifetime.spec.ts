import { BadGatewayException } from "@nestjs/common";
import { getDrizzleToken } from "@nestjs/drizzle";
import { Test } from "@nestjs/testing";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Mock, MockedFunction } from "vitest";
import { paymentTables } from "../../db/schemas/payments.js";
import { planTable } from "../../db/schemas/plans.js";
import { promoCodeRedemptions } from "../../db/schemas/promo-code-redemptions.js";
import { subscriptionTable } from "../../db/schemas/subscriptions.js";
import { userTable } from "../../db/schemas/user.js";
import type { AsaasSubscription } from "../../payment/dto/asaas-subscription.dto.js";
import { PaymentService } from "../../payment/payment.service.js";
import { SubscriptionLifecycleService } from "./subscription-lifetime.js";

// Moved from subscription.service.spec.ts together with the methods.

const NOW = new Date("2026-11-13T12:00:00.000Z");
const USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLAN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SUBSCRIPTION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PROMO_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

type PlanRow = typeof planTable.$inferSelect;
type RedemptionRow = typeof promoCodeRedemptions.$inferSelect;
type SubscriptionRow = typeof subscriptionTable.$inferSelect;

type Operation = "select" | "insert" | "update" | "delete";

/** One query the service awaited, in execution order. */
interface QueryRecord {
	operation: Operation;
	table: string;
	values?: unknown;
	set?: unknown;
	where?: SQL;
	limit?: number;
	returning: boolean;
	inTransaction: boolean;
	/** Set on queries that ran inside `db.transaction`; one id per transaction. */
	transactionId?: number;
	lock?: string;
}

type QueryHandler = Mock<(query: QueryRecord) => Promise<unknown[]>>;

const dialect = new PgDialect();

/** Values bound in the WHERE clause of a recorded query. */
const whereParams = (query: QueryRecord | undefined): unknown[] =>
	query?.where ? dialect.sqlToQuery(query.where).params : [];

/**
 * Fake Drizzle client. Every chain (`select().from().where()`, `insert()...`)
 * runs only when awaited, is recorded in `queries`, and resolves with whatever
 * the handler registered through `on(operation, table)` returns (`[]` when no
 * handler was configured).
 *
 * `transaction` emulates a rollback: when the callback throws, the writes it
 * made are removed from `queries`, so "nothing was written" assertions hold for
 * rolled back work too. Selects are kept.
 */
const createDbMock = () => {
	const queries: QueryRecord[] = [];
	const handlers = new Map<string, QueryHandler>();
	const transactionEndListeners: ((transactionId: number) => void)[] = [];
	let transactionCount = 0;

	const handlerFor = (operation: Operation, tableName: string): QueryHandler => {
		const key = `${operation}:${tableName}`;
		let handler = handlers.get(key);
		if (!handler) {
			handler = vi.fn<(query: QueryRecord) => Promise<unknown[]>>().mockResolvedValue([]);
			handlers.set(key, handler);
		}
		return handler;
	};

	const chainFor = (operation: Operation, transactionId: number | undefined, table?: Table) => {
		const query: QueryRecord = {
			operation,
			table: table ? getTableName(table) : "",
			returning: false,
			inTransaction: transactionId !== undefined,
			transactionId,
		};

		const chain = {
			from(source: Table) {
				query.table = getTableName(source);
				return chain;
			},
			values(values: unknown) {
				query.values = values;
				return chain;
			},
			set(values: unknown) {
				query.set = values;
				return chain;
			},
			where(condition: SQL | undefined) {
				query.where = condition;
				return chain;
			},
			limit(limit: number) {
				query.limit = limit;
				return chain;
			},
			returning() {
				query.returning = true;
				return chain;
			},
			for(strength: "update" | "share" | "no key update" | "key share") {
				query.lock = strength;
				return chain;
			},
			// oxlint-disable-next-line unicorn/no-thenable -- Drizzle builders are thenables
			// biome-ignore lint/suspicious/noThenProperty: Drizzle builders are thenables
			then<Result>(
				onFulfilled: (rows: unknown[]) => Result,
				onRejected?: (reason: unknown) => Result,
			) {
				queries.push(query);
				return handlerFor(query.operation, query.table)(query).then(onFulfilled, onRejected);
			},
		};

		return chain;
	};

	interface Client {
		select: Mock<(fields?: unknown) => ReturnType<typeof chainFor>>;
		insert: Mock<(table: Table) => ReturnType<typeof chainFor>>;
		update: Mock<(table: Table) => ReturnType<typeof chainFor>>;
		delete: Mock<(table: Table) => ReturnType<typeof chainFor>>;
		transaction: Mock<(callback: (tx: Client) => Promise<unknown>) => Promise<unknown>>;
	}

	const clientFor = (transactionId?: number): Client => ({
		select: vi.fn((_fields?: unknown) => chainFor("select", transactionId)),
		insert: vi.fn((table: Table) => chainFor("insert", transactionId, table)),
		update: vi.fn((table: Table) => chainFor("update", transactionId, table)),
		delete: vi.fn((table: Table) => chainFor("delete", transactionId, table)),
		transaction: vi.fn(async (callback: (tx: Client) => Promise<unknown>) => {
			transactionCount += 1;
			const id = transactionCount;
			try {
				return await callback(clientFor(id));
			} catch (error) {
				// Emula o rollback: escritas feitas dentro da transação não aconteceram.
				const rolledBack = queries.filter(
					(query) => query.transactionId === id && query.operation !== "select",
				);
				for (const query of rolledBack) queries.splice(queries.indexOf(query), 1);
				throw error;
			} finally {
				for (const listener of transactionEndListeners) listener(id);
			}
		}),
	});

	return {
		...clientFor(),
		queries,
		/** Handler that decides what `operation` on `table` resolves with. */
		on: (operation: Operation, table: Table) => handlerFor(operation, getTableName(table)),
		/** Recorded queries of one kind, in execution order. */
		ran: (operation: Operation, table: Table) =>
			queries.filter(
				(query) => query.operation === operation && query.table === getTableName(table),
			),
		/** Runs `listener` whenever a transaction commits or rolls back. */
		onTransactionEnd: (listener: (transactionId: number) => void) => {
			transactionEndListeners.push(listener);
		},
	};
};

type DbMock = ReturnType<typeof createDbMock>;

const createPaymentServiceMock = () => ({
	updateSubscription: vi.fn() as unknown as MockedFunction<PaymentService["updateSubscription"]>,
});

type PaymentServiceMock = ReturnType<typeof createPaymentServiceMock>;

const buildPlan = (overrides: Partial<PlanRow> = {}): PlanRow => ({
	id: PLAN_ID,
	slug: "pro",
	name: "Pro",
	description: null,
	price: 2990,
	currency: "BRL",
	billing_interval: "MONTHLY",
	is_active: true,
	limits: null,
	createdAt: new Date("2026-01-01T00:00:00.000Z"),
	updatedAt: new Date("2026-01-01T00:00:00.000Z"),
	...overrides,
});

const buildSubscriptionRow = (overrides: Partial<SubscriptionRow> = {}): SubscriptionRow => ({
	id: SUBSCRIPTION_ID,
	user_id: USER_ID,
	plan_id: PLAN_ID,
	status: "PENDING",
	subscribedAt: NOW,
	cancelledAt: null,
	cancelReason: null,
	customerId: null,
	asaasSubscriptionId: null,
	createdAt: NOW,
	...overrides,
});

const buildAsaasSubscription = (overrides: Partial<AsaasSubscription> = {}): AsaasSubscription => ({
	object: "subscription",
	id: "sub_fake_1",
	dateCreated: "2026-11-13",
	customer: "cus_fake_1",
	billingType: "PIX",
	cycle: "MONTHLY",
	value: 29.9,
	nextDueDate: "2026-12-13",
	status: "ACTIVE",
	deleted: false,
	...overrides,
});

describe("SubscriptionLifecycleService", () => {
	let service: SubscriptionLifecycleService;
	let db: DbMock;
	let payment: PaymentServiceMock;

	beforeEach(async () => {
		db = createDbMock();
		payment = createPaymentServiceMock();

		const module = await Test.createTestingModule({
			providers: [
				SubscriptionLifecycleService,
				{ provide: getDrizzleToken(), useValue: db },
				{ provide: PaymentService, useValue: payment },
			],
		}).compile();

		service = module.get(SubscriptionLifecycleService);

		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	describe("linkAsaasSubscription", () => {
		it("should store the Asaas id and return true when the subscription has none", async () => {
			db.on("update", subscriptionTable).mockResolvedValue([{ id: SUBSCRIPTION_ID }]);

			await expect(service.linkAsaasSubscription(SUBSCRIPTION_ID, "sub_fake_1")).resolves.toBe(
				true,
			);

			const [update] = db.ran("update", subscriptionTable);
			expect(update?.set).toEqual({ asaasSubscriptionId: "sub_fake_1" });
		});

		it("should only update the given subscription while it has no Asaas id", async () => {
			db.on("update", subscriptionTable).mockResolvedValue([{ id: SUBSCRIPTION_ID }]);

			await service.linkAsaasSubscription(SUBSCRIPTION_ID, "sub_fake_1");

			const [update] = db.ran("update", subscriptionTable);
			expect(whereParams(update)).toEqual([SUBSCRIPTION_ID]);
			expect(update?.where && dialect.sqlToQuery(update.where).sql).toContain(
				'"subscriptions"."asaas_subscription_id" is null',
			);
		});

		it("should return false when the subscription is gone or already linked", async () => {
			db.on("update", subscriptionTable).mockResolvedValue([]);

			await expect(service.linkAsaasSubscription(SUBSCRIPTION_ID, "sub_fake_1")).resolves.toBe(
				false,
			);
		});

		it("should propagate the error when the update fails", async () => {
			db.on("update", subscriptionTable).mockRejectedValue(new Error("connection terminated"));

			await expect(service.linkAsaasSubscription(SUBSCRIPTION_ID, "sub_fake_1")).rejects.toThrow(
				"connection terminated",
			);
		});
	});

	describe("activateFromPayment", () => {
		const arrangeActivation =(plan: PlanRow | undefined = buildPlan()) => {
			db.on("update", subscriptionTable).mockResolvedValue([
				buildSubscriptionRow({ status: "ACTIVE" }),
			]);
			db.on("select", planTable).mockResolvedValue(plan ? [plan] : []);
		};

		it.each([
			["null", null],
			["undefined", undefined],
			["an empty string", ""],
			["a numeric reference", "056984"],
			["an Asaas subscription id", "sub_fake_1"],
			["a uuid with a trailing space", `${SUBSCRIPTION_ID} `],
			["a uuid followed by sql", `${SUBSCRIPTION_ID}' OR 1=1 --`],
			["a uuid without dashes", SUBSCRIPTION_ID.replaceAll("-", "")],
		])("should return false without touching the database when given %s", async (_l, reference) => {
			arrangeActivation();

			await expect(service.activateFromPayment(reference)).resolves.toBe(false);

			expect(db.transaction).not.toHaveBeenCalled();
			expect(db.queries).toHaveLength(0);
		});

		it("should activate the PENDING subscription and return true", async () => {
			arrangeActivation();

			await expect(service.activateFromPayment(SUBSCRIPTION_ID)).resolves.toBe(true);

			const [update] = db.ran("update", subscriptionTable);
			expect(update?.set).toMatchObject({ status: "ACTIVE" });
			expect(whereParams(update)).toEqual([SUBSCRIPTION_ID, "PENDING"]);
		});

		it("should accept an uppercase uuid", async () => {
			arrangeActivation();

			await expect(service.activateFromPayment(SUBSCRIPTION_ID.toUpperCase())).resolves.toBe(true);
		});

		it("should restart the user's usage cycle now", async () => {
			arrangeActivation();

			await service.activateFromPayment(SUBSCRIPTION_ID);

			const [update] = db.ran("update", userTable);
			expect(update?.set).toEqual({ cycleAnchorAt: NOW });
			expect(whereParams(update)).toEqual([USER_ID]);
		});

		it("should run every write inside one transaction", async () => {
			arrangeActivation();

			await service.activateFromPayment(SUBSCRIPTION_ID);

			expect(db.transaction).toHaveBeenCalledTimes(1);
			expect(db.queries.length).toBeGreaterThan(0);
			expect(db.queries.every((query) => query.inTransaction)).toBe(true);
		});

		it.each([
			["there is no PENDING subscription with that id", []],
			["the subscription was already activated", []],
		])("should return false and leave the user untouched when %s", async (_label, rows) => {
			arrangeActivation();
			db.on("update", subscriptionTable).mockResolvedValue(rows);

			await expect(service.activateFromPayment(SUBSCRIPTION_ID)).resolves.toBe(false);

			expect(db.ran("update", userTable)).toHaveLength(0);
		});

		it("should mark the promo redemption of the subscription as APPLIED", async () => {
			arrangeActivation();

			await service.activateFromPayment(SUBSCRIPTION_ID);

			const [update] = db.ran("update", promoCodeRedemptions);
			expect(update?.set).toEqual({ status: "APPLIED", redeemedAt: NOW });
			expect(update?.inTransaction).toBe(true);
		});

		it("should only mark the PENDING redemption of the activated subscription", async () => {
			arrangeActivation();

			await service.activateFromPayment(SUBSCRIPTION_ID);

			expect(whereParams(db.ran("update", promoCodeRedemptions)[0])).toEqual([
				SUBSCRIPTION_ID,
				"PENDING",
			]);
		});

		it("should activate when the subscription has no promo redemption", async () => {
			arrangeActivation();
			db.on("update", promoCodeRedemptions).mockResolvedValue([]);

			await expect(service.activateFromPayment(SUBSCRIPTION_ID)).resolves.toBe(true);

			expect(db.ran("update", userTable)).toHaveLength(1);
		});

		it("should not touch promo redemptions when there is nothing to activate", async () => {
			arrangeActivation();
			db.on("update", subscriptionTable).mockResolvedValue([]);

			await service.activateFromPayment(SUBSCRIPTION_ID);

			expect(db.ran("update", promoCodeRedemptions)).toHaveLength(0);
		});

		it("should reject so the transaction rolls back when marking the redemption fails", async () => {
			arrangeActivation();
			const failure = new Error("connection terminated");
			db.on("update", promoCodeRedemptions).mockRejectedValue(failure);

			await expect(service.activateFromPayment(SUBSCRIPTION_ID)).rejects.toBe(failure);

			expect(db.ran("update", userTable)).toHaveLength(0);
		});

		// subscribedAt is the activation time, not the creation of the intent.
		it("should set subscribedAt to the activation time", async () => {
			arrangeActivation();

			await service.activateFromPayment(SUBSCRIPTION_ID);

			expect(db.ran("update", subscriptionTable)[0]?.set).toMatchObject({ subscribedAt: NOW });
		});

		it("should reject so the transaction rolls back when updating the user fails", async () => {
			arrangeActivation();
			const failure = new Error("connection terminated");
			db.on("update", userTable).mockRejectedValue(failure);

			await expect(service.activateFromPayment(SUBSCRIPTION_ID)).rejects.toBe(failure);

			await expect(db.transaction.mock.results[0]?.value).rejects.toBe(failure);
		});

		it("should reject when activating the subscription fails", async () => {
			arrangeActivation();
			const failure = new Error("connection terminated");
			db.on("update", subscriptionTable).mockRejectedValue(failure);

			await expect(service.activateFromPayment(SUBSCRIPTION_ID)).rejects.toBe(failure);

			expect(db.ran("update", userTable)).toHaveLength(0);
		});

		it("should reject when the transaction cannot be opened", async () => {
			const failure = new Error("too many clients");
			db.transaction.mockRejectedValue(failure);

			await expect(service.activateFromPayment(SUBSCRIPTION_ID)).rejects.toBe(failure);

			expect(db.queries).toHaveLength(0);
		});

		it("should reject when the transaction fails to commit", async () => {
			arrangeActivation();
			const failure = new Error("commit failed");
			db.transaction.mockImplementation(async (callback) => {
				await callback(db);
				throw failure;
			});

			await expect(service.activateFromPayment(SUBSCRIPTION_ID)).rejects.toBe(failure);
		});

		it("should activate only once when the same payment is delivered twice at the same time", async () => {
			arrangeActivation();
			db.on("update", subscriptionTable)
				.mockResolvedValueOnce([buildSubscriptionRow({ status: "ACTIVE" })])
				.mockResolvedValueOnce([]);

			const results = await Promise.all([
				service.activateFromPayment(SUBSCRIPTION_ID),
				service.activateFromPayment(SUBSCRIPTION_ID),
			]);

			expect(results.toSorted()).toEqual([false, true]);
			expect(db.ran("update", userTable)).toHaveLength(1);
		});

		it("should not restart the usage cycle when a later payment of an active subscription arrives", async () => {
			arrangeActivation();
			db.on("update", subscriptionTable).mockResolvedValue([]);

			await service.activateFromPayment(SUBSCRIPTION_ID);

			expect(db.ran("update", userTable)).toHaveLength(0);
		});

		it("should activate each subscription independently when two payments arrive together", async () => {
			const otherId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
			arrangeActivation();
			db.on("update", subscriptionTable).mockImplementation(async (query) => [
				buildSubscriptionRow({ id: String(whereParams(query)[0]), status: "ACTIVE" }),
			]);

			const results = await Promise.all([
				service.activateFromPayment(SUBSCRIPTION_ID),
				service.activateFromPayment(otherId),
			]);

			expect(results).toEqual([true, true]);
			expect(db.transaction).toHaveBeenCalledTimes(2);
		});
	});

	describe("deactivate", () => {
		const arrangeEnded = () => {
			db.on("update", subscriptionTable).mockResolvedValue([
				buildSubscriptionRow({ status: "INACTIVE" }),
			]);
		};

		it("should mark the promo redemption of the ended subscription as REVOKED", async () => {
			arrangeEnded();

			await expect(
				service.deactivate(SUBSCRIPTION_ID, undefined, "PAYMENT_REFUNDED"),
			).resolves.toBe(true);

			const [update] = db.ran("update", promoCodeRedemptions);
			expect(update?.set).toEqual({ status: "REVOKED" });
			expect(update?.inTransaction).toBe(true);
		});

		it("should only revoke the PENDING or APPLIED redemption of the ended subscription", async () => {
			arrangeEnded();

			await service.deactivate(SUBSCRIPTION_ID, undefined, "PAYMENT_REFUNDED");

			expect(whereParams(db.ran("update", promoCodeRedemptions)[0])).toEqual([
				SUBSCRIPTION_ID,
				"PENDING",
				"APPLIED",
			]);
		});

		it("should not touch promo redemptions when there is no live subscription to end", async () => {
			db.on("update", subscriptionTable).mockResolvedValue([]);

			await expect(
				service.deactivate(SUBSCRIPTION_ID, undefined, "PAYMENT_REFUNDED"),
			).resolves.toBe(false);

			expect(db.ran("update", promoCodeRedemptions)).toHaveLength(0);
		});

		it("should not touch promo redemptions when nothing identifies the subscription", async () => {
			await expect(service.deactivate(null, null, "PAYMENT_REFUNDED")).resolves.toBe(false);

			expect(db.queries).toHaveLength(0);
		});

		it("should reject so the transaction rolls back when revoking the redemption fails", async () => {
			arrangeEnded();
			const failure = new Error("connection terminated");
			db.on("update", promoCodeRedemptions).mockRejectedValue(failure);

			await expect(service.deactivate(SUBSCRIPTION_ID, undefined, "PAYMENT_REFUNDED")).rejects.toBe(
				failure,
			);

			await expect(db.transaction.mock.results[0]?.value).rejects.toBe(failure);
		});
	});

	describe("endDiscountIfExhausted", () => {
		const REDEMPTION_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

		const buildRedemption = (overrides: Partial<RedemptionRow> = {}): RedemptionRow => ({
			id: REDEMPTION_ID,
			promoCodeId: PROMO_ID,
			userId: USER_ID,
			subscriptionId: SUBSCRIPTION_ID,
			status: "APPLIED",
			discountType: "PERCENTAGE",
			durationInCicle: 3,
			discountValue: 10,
			redeemedAt: NOW,
			discountRemovedAt: null,
			createdAt: NOW,
			...overrides,
		});

		/** A subscription whose every discounted cycle was already paid. */
		const arrangeExhausted = (overrides: Partial<RedemptionRow> = {}, paidCharges = 3) => {
			db.on("select", subscriptionTable).mockResolvedValue([
				{ id: SUBSCRIPTION_ID, asaasSubscriptionId: "sub_fake_1" },
			]);
			db.on("select", promoCodeRedemptions).mockResolvedValue([buildRedemption(overrides)]);
			db.on("select", paymentTables).mockResolvedValue([{ count: paidCharges }]);
			payment.updateSubscription.mockResolvedValue(buildAsaasSubscription());
		};

		const expectDiscountKept = () => {
			expect(payment.updateSubscription).not.toHaveBeenCalled();
			expect(db.ran("update", promoCodeRedemptions)).toHaveLength(0);
		};

		it("should return false without touching the database when nothing identifies the subscription", async () => {
			await expect(service.endDiscountIfExhausted(null, null)).resolves.toBe(false);

			expect(db.queries).toHaveLength(0);
			expectDiscountKept();
		});

		it("should return false when there is no local subscription", async () => {
			arrangeExhausted();
			db.on("select", subscriptionTable).mockResolvedValue([]);

			await expect(service.endDiscountIfExhausted(SUBSCRIPTION_ID)).resolves.toBe(false);

			expectDiscountKept();
		});

		it("should return false when the subscription was never created on Asaas", async () => {
			arrangeExhausted();
			db.on("select", subscriptionTable).mockResolvedValue([
				{ id: SUBSCRIPTION_ID, asaasSubscriptionId: null },
			]);

			await expect(service.endDiscountIfExhausted(SUBSCRIPTION_ID)).resolves.toBe(false);

			expect(db.ran("select", promoCodeRedemptions)).toHaveLength(0);
			expectDiscountKept();
		});

		it("should return false when the subscription has no applied redemption with a discount left", async () => {
			arrangeExhausted();
			db.on("select", promoCodeRedemptions).mockResolvedValue([]);

			await expect(service.endDiscountIfExhausted(SUBSCRIPTION_ID)).resolves.toBe(false);

			expect(db.ran("select", paymentTables)).toHaveLength(0);
			expectDiscountKept();
		});

		it("should look for the APPLIED redemption of the subscription", async () => {
			arrangeExhausted();

			await service.endDiscountIfExhausted(SUBSCRIPTION_ID);

			const [lookup] = db.ran("select", promoCodeRedemptions);
			expect(whereParams(lookup)).toEqual([SUBSCRIPTION_ID, "APPLIED"]);
			expect(lookup?.where && dialect.sqlToQuery(lookup.where).sql).toContain(
				'"discount_removed_at" is null',
			);
		});

		it("should return false when the redemption has no discount type", async () => {
			arrangeExhausted({ discountType: null });

			await expect(service.endDiscountIfExhausted(SUBSCRIPTION_ID)).resolves.toBe(false);

			expectDiscountKept();
		});

		it("should count the PAID charges of the subscription", async () => {
			arrangeExhausted();

			await service.endDiscountIfExhausted(SUBSCRIPTION_ID);

			expect(whereParams(db.ran("select", paymentTables)[0])).toEqual([SUBSCRIPTION_ID, "PAID"]);
		});

		it.each([
			["no charge was paid", 3, 0],
			["one discounted cycle is still left", 3, 2],
		])("should keep the discount when %s", async (_label, durationInCicle, paidCharges) => {
			arrangeExhausted({ durationInCicle }, paidCharges);

			await expect(service.endDiscountIfExhausted(SUBSCRIPTION_ID)).resolves.toBe(false);

			expectDiscountKept();
		});

		it("should keep the discount when the paid charges cannot be counted", async () => {
			arrangeExhausted();
			db.on("select", paymentTables).mockResolvedValue([]);

			await expect(service.endDiscountIfExhausted(SUBSCRIPTION_ID)).resolves.toBe(false);

			expectDiscountKept();
		});

		it.each([
			["the last discounted cycle was paid", 3, 3],
			["more charges were paid than discounted cycles", 1, 2],
		])(
			"should remove the discount on Asaas when %s",
			async (_label, durationInCicle, paidCharges) => {
				arrangeExhausted({ durationInCicle }, paidCharges);

				await expect(service.endDiscountIfExhausted(SUBSCRIPTION_ID)).resolves.toBe(true);

				expect(payment.updateSubscription).toHaveBeenCalledTimes(1);
				expect(payment.updateSubscription).toHaveBeenCalledWith("sub_fake_1", {
					discount: { value: 0, dueDateLimitDays: 0, type: "PERCENTAGE" },
					updatePendingPayments: true,
				});
			},
		);

		it("should keep the discount type of a fixed code when removing the discount", async () => {
			arrangeExhausted({ discountType: "FIXED", discountValue: 500 });

			await service.endDiscountIfExhausted(SUBSCRIPTION_ID);

			expect(payment.updateSubscription).toHaveBeenCalledWith(
				"sub_fake_1",
				expect.objectContaining({ discount: { value: 0, dueDateLimitDays: 0, type: "FIXED" } }),
			);
		});

		it("should mark the redemption so the discount is removed only once", async () => {
			arrangeExhausted();

			await service.endDiscountIfExhausted(SUBSCRIPTION_ID);

			const [update] = db.ran("update", promoCodeRedemptions);
			expect(update?.set).toEqual({ discountRemovedAt: NOW });
			expect(whereParams(update)).toEqual([REDEMPTION_ID]);
		});

		it("should find the subscription by the Asaas id when the reference is not ours", async () => {
			arrangeExhausted();

			await expect(service.endDiscountIfExhausted("056984", "sub_fake_1")).resolves.toBe(true);

			expect(whereParams(db.ran("select", subscriptionTable)[0])).toEqual(["sub_fake_1"]);
		});

		it("should reject without marking the redemption when Asaas fails", async () => {
			arrangeExhausted();
			const failure = new BadGatewayException("Payment provider error");
			payment.updateSubscription.mockRejectedValue(failure);

			await expect(service.endDiscountIfExhausted(SUBSCRIPTION_ID)).rejects.toBe(failure);

			expect(db.ran("update", promoCodeRedemptions)).toHaveLength(0);
		});

		it("should reject when marking the redemption fails", async () => {
			arrangeExhausted();
			const failure = new Error("connection terminated");
			db.on("update", promoCodeRedemptions).mockRejectedValue(failure);

			await expect(service.endDiscountIfExhausted(SUBSCRIPTION_ID)).rejects.toBe(failure);
		});

		it.each([
			["the subscription lookup", subscriptionTable],
			["the redemption lookup", promoCodeRedemptions],
			["the paid charges count", paymentTables],
		])("should reject without calling Asaas when %s fails", async (_label, table) => {
			arrangeExhausted();
			const failure = new Error("connection terminated");
			db.on("select", table).mockRejectedValue(failure);

			await expect(service.endDiscountIfExhausted(SUBSCRIPTION_ID)).rejects.toBe(failure);

			expectDiscountKept();
		});
	});
});
