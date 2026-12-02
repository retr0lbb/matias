import { BadGatewayException, Logger } from "@nestjs/common";
import { getDrizzleToken } from "@nestjs/drizzle";
import { Test } from "@nestjs/testing";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { MockedFunction, MockInstance } from "vitest";
import type { Subscription } from "../../../db/schemas/subscriptions.js";
import type {
	AsaasPayment,
	AsaasSubscription,
} from "../../../payment/dto/asaas-subscription.dto.js";
import { PaymentService } from "../../../payment/payment.service.js";
import { SubscriptionService } from "../../../subscription/subscription.service.js";
import {
	BELIARGE_REASON,
	CLEANUP_STATUS_ENUM,
	type DelinquentSubscription,
	graceCutoff,
	MrBeliargeService,
} from "./beliarge.service.js";

// 2026-11-22 12:00 in São Paulo (UTC-3).
const NOW = new Date("2026-11-22T15:00:00.000Z");
const SUBSCRIPTION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER_SUBSCRIPTION_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const dialect = new PgDialect();

/** SQL text and bound values of a Drizzle condition. */
const compile = (condition: SQL | undefined) => {
	if (!condition) throw new Error("expected a SQL condition, got undefined");
	return dialect.sqlToQuery(condition);
};

/**
 * Fake Drizzle client for:
 * - `select().from().innerJoin().where().groupBy().having()` (findDelinquent);
 * - `select().from().where().limit()` (the status re-read after a lost race);
 * - `delete().where().returning()`, on the client or inside `transaction`.
 *
 * `transaction` runs the callback with `tx` and rejects with its error, the
 * way Drizzle rolls back. `tx.delete` shares the delete chain, so the recorded
 * conditions are the same wherever the delete ran.
 */
const createDbMock = () => {
	const chain = {
		from: vi.fn<(table: unknown) => unknown>(),
		innerJoin: vi.fn<(table: unknown, on: SQL) => unknown>(),
		where: vi.fn<(condition: SQL | undefined) => unknown>(),
		groupBy: vi.fn<(column: unknown) => unknown>(),
		having: vi.fn<(condition: SQL) => Promise<DelinquentSubscription[]>>(),
		limit: vi.fn<(count: number) => Promise<{ status: Subscription["status"] }[]>>(),
	};
	chain.from.mockReturnValue(chain);
	chain.innerJoin.mockReturnValue(chain);
	chain.where.mockReturnValue(chain);
	chain.groupBy.mockReturnValue(chain);
	chain.having.mockResolvedValue([]);
	chain.limit.mockResolvedValue([]);

	const deleteChain = {
		where: vi.fn<(condition: SQL | undefined) => unknown>(),
		returning: vi.fn<(fields: unknown) => Promise<{ id: string }[]>>(),
	};
	deleteChain.where.mockReturnValue(deleteChain);
	deleteChain.returning.mockResolvedValue([{ id: SUBSCRIPTION_ID }]);

	const tx = { delete: vi.fn<(table: unknown) => unknown>(() => deleteChain) };

	return {
		select: vi.fn<(fields: unknown) => unknown>(() => chain),
		delete: vi.fn<(table: unknown) => unknown>(() => deleteChain),
		transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
		chain,
		deleteChain,
		tx,
	};
};

const createPaymentServiceMock = () => ({
	deactivateSubscription: vi.fn() as unknown as MockedFunction<
		PaymentService["deactivateSubscription"]
	>,
	findSubscription: vi.fn() as unknown as MockedFunction<PaymentService["findSubscription"]>,
	findSubscriptionByExternalReference: vi.fn() as unknown as MockedFunction<
		PaymentService["findSubscriptionByExternalReference"]
	>,
	listSubscriptionPayments: vi.fn() as unknown as MockedFunction<
		PaymentService["listSubscriptionPayments"]
	>,
});

const createSubscriptionServiceMock = () => ({
	deactivate: vi.fn() as unknown as MockedFunction<SubscriptionService["deactivate"]>,
	activateFromPayment: vi.fn() as unknown as MockedFunction<
		SubscriptionService["activateFromPayment"]
	>,
	linkAsaasSubscription: vi.fn() as unknown as MockedFunction<
		SubscriptionService["linkAsaasSubscription"]
	>,
});

const ASAAS_ID = "sub_fake_1";

const buildSubscription = (overrides: Partial<Subscription> = {}): Subscription => ({
	id: SUBSCRIPTION_ID,
	user_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	plan_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
	status: "PENDING",
	subscribedAt: null,
	// Older than the 5 minutes an intent may still be in creation.
	createdAt: new Date(NOW.getTime() - 10 * 60 * 1000),
	cancelledAt: null,
	cancelReason: null,
	customerId: "cus_fake_1",
	asaasSubscriptionId: ASAAS_ID,
	...overrides,
});

const buildRemote = (overrides: Partial<AsaasSubscription> = {}): AsaasSubscription => ({
	object: "subscription",
	id: ASAAS_ID,
	dateCreated: "2026-11-22",
	customer: "cus_fake_1",
	billingType: "PIX",
	cycle: "MONTHLY",
	value: 29.9,
	nextDueDate: "2026-11-22",
	status: "ACTIVE",
	externalReference: SUBSCRIPTION_ID,
	deleted: false,
	...overrides,
});

const buildCharge = (overrides: Partial<AsaasPayment> = {}): AsaasPayment => ({
	object: "payment",
	id: "pay_fake_1",
	customer: "cus_fake_1",
	subscription: ASAAS_ID,
	externalReference: SUBSCRIPTION_ID,
	status: "PENDING",
	billingType: "PIX",
	value: 29.9,
	dueDate: "2026-11-22",
	invoiceUrl: "https://sandbox.asaas.example/i/fake_1",
	...overrides,
});

const buildDelinquent = (
	overrides: Partial<DelinquentSubscription> = {},
): DelinquentSubscription => ({
	id: SUBSCRIPTION_ID,
	asaasSubscriptionId: "sub_fake_1",
	oldestOverdueDueDate: "2026-11-10",
	...overrides,
});

describe("graceCutoff", () => {
	it.each([
		["midday", "2026-11-22T15:00:00.000Z", "2026-11-19"],
		["just after midnight in São Paulo", "2026-11-22T03:00:00.000Z", "2026-11-19"],
		["late evening in São Paulo, already the next day in UTC", "2026-11-23T02:59:59.000Z", "2026-11-19"],
		["the start of a month", "2026-12-02T15:00:00.000Z", "2026-11-29"],
		["the start of a year", "2027-01-01T15:00:00.000Z", "2026-12-29"],
	])("should return three days before today when it is %s", (_label, now, expected) => {
		expect(graceCutoff(new Date(now))).toBe(expected);
	});
});

describe("MrBeliargeService", () => {
	let service: MrBeliargeService;
	let db: ReturnType<typeof createDbMock>;
	let paymentService: ReturnType<typeof createPaymentServiceMock>;
	let subscriptionService: ReturnType<typeof createSubscriptionServiceMock>;
	let warnLog: MockInstance<Logger["warn"]>;
	let errorLog: MockInstance<Logger["error"]>;

	beforeEach(async () => {
		db = createDbMock();
		paymentService = createPaymentServiceMock();
		subscriptionService = createSubscriptionServiceMock();
		warnLog = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
		errorLog = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);

		const module = await Test.createTestingModule({
			providers: [
				MrBeliargeService,
				{ provide: getDrizzleToken(), useValue: db },
				{ provide: PaymentService, useValue: paymentService },
				{ provide: SubscriptionService, useValue: subscriptionService },
			],
		}).compile();

		service = module.get(MrBeliargeService);
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
	});

	describe("findDelinquent", () => {
		it("should return the rows of the query when there are delinquent subscriptions", async () => {
			const rows = [buildDelinquent()];
			db.chain.having.mockResolvedValue(rows);

			await expect(service.findDelinquent(NOW)).resolves.toBe(rows);
		});

		it("should return an empty array when no subscription is delinquent", async () => {
			await expect(service.findDelinquent(NOW)).resolves.toEqual([]);
		});

		it("should only look at live subscriptions with an OVERDUE charge", async () => {
			await service.findDelinquent(NOW);

			const where = compile(db.chain.where.mock.calls[0]?.[0]);
			expect(where.sql).toContain('"subscriptions"."status" in');
			expect(where.sql).toContain('"payments"."status" =');
			expect(where.params).toEqual(["ACTIVE", "EXPIRED", "OVERDUE"]);
		});

		it("should join payments on the subscription id", async () => {
			await service.findDelinquent(NOW);

			const on = compile(db.chain.innerJoin.mock.calls[0]?.[1]);
			expect(on.sql).toBe('"payments"."subscription_id" = "subscriptions"."id"');
		});

		it("should keep only subscriptions whose oldest overdue charge is before the grace cutoff", async () => {
			await service.findDelinquent(NOW);

			const having = compile(db.chain.having.mock.calls[0]?.[0]);
			expect(having.sql).toBe('min("payments"."due_date") < $1');
			expect(having.params).toEqual(["2026-11-19"]);
		});

		it("should propagate the error when the query fails", async () => {
			db.chain.having.mockRejectedValue(new Error("connection lost"));

			await expect(service.findDelinquent(NOW)).rejects.toThrow("connection lost");
		});
	});

	describe("run", () => {
		it("should return an empty summary when no subscription is delinquent", async () => {
			const summary = await service.run(NOW);

			expect(summary).toEqual({ checked: 0, deactivated: 0, failed: 0 });
			expect(paymentService.deactivateSubscription).not.toHaveBeenCalled();
			expect(subscriptionService.deactivate).not.toHaveBeenCalled();
		});

		it("should deactivate on Asaas and then locally when the subscription is delinquent", async () => {
			db.chain.having.mockResolvedValue([buildDelinquent()]);
			subscriptionService.deactivate.mockResolvedValue(true);

			const summary = await service.run(NOW);

			expect(summary).toEqual({ checked: 1, deactivated: 1, failed: 0 });
			expect(paymentService.deactivateSubscription).toHaveBeenCalledWith("sub_fake_1");
			expect(subscriptionService.deactivate).toHaveBeenCalledWith(
				SUBSCRIPTION_ID,
				"sub_fake_1",
				BELIARGE_REASON,
			);
			expect(
				paymentService.deactivateSubscription.mock.invocationCallOrder[0],
			).toBeLessThan(subscriptionService.deactivate.mock.invocationCallOrder[0] ?? 0);
			expect(warnLog.mock.calls[0]?.join(" ")).toContain("2026-11-10");
		});

		it("should only deactivate locally when the subscription has no Asaas id", async () => {
			db.chain.having.mockResolvedValue([buildDelinquent({ asaasSubscriptionId: null })]);
			subscriptionService.deactivate.mockResolvedValue(true);

			const summary = await service.run(NOW);

			expect(summary).toEqual({ checked: 1, deactivated: 1, failed: 0 });
			expect(paymentService.deactivateSubscription).not.toHaveBeenCalled();
			expect(subscriptionService.deactivate).toHaveBeenCalledWith(
				SUBSCRIPTION_ID,
				null,
				BELIARGE_REASON,
			);
		});

		it("should not count the subscription when it was already ended locally", async () => {
			db.chain.having.mockResolvedValue([buildDelinquent()]);
			subscriptionService.deactivate.mockResolvedValue(false);

			const summary = await service.run(NOW);

			expect(summary).toEqual({ checked: 1, deactivated: 0, failed: 0 });
			expect(warnLog).not.toHaveBeenCalled();
		});

		it("should skip the local deactivation when Asaas fails", async () => {
			db.chain.having.mockResolvedValue([buildDelinquent()]);
			paymentService.deactivateSubscription.mockRejectedValue(
				new BadGatewayException("Payment provider error"),
			);

			const summary = await service.run(NOW);

			expect(summary).toEqual({ checked: 1, deactivated: 0, failed: 1 });
			expect(subscriptionService.deactivate).not.toHaveBeenCalled();
			expect(errorLog.mock.calls[0]?.join(" ")).toContain(SUBSCRIPTION_ID);
			expect(errorLog.mock.calls[0]?.join(" ")).toContain("Payment provider error");
		});

		it("should count a failure when the local deactivation throws", async () => {
			db.chain.having.mockResolvedValue([buildDelinquent()]);
			subscriptionService.deactivate.mockRejectedValue("db down");

			const summary = await service.run(NOW);

			expect(summary).toEqual({ checked: 1, deactivated: 0, failed: 1 });
			expect(errorLog.mock.calls[0]?.join(" ")).toContain("db down");
		});

		it("should keep going with the next subscription when one fails", async () => {
			db.chain.having.mockResolvedValue([
				buildDelinquent(),
				buildDelinquent({ id: OTHER_SUBSCRIPTION_ID, asaasSubscriptionId: "sub_fake_2" }),
			]);
			paymentService.deactivateSubscription
				.mockRejectedValueOnce(new Error("timeout"))
				.mockResolvedValueOnce({} as Awaited<ReturnType<PaymentService["deactivateSubscription"]>>);
			subscriptionService.deactivate.mockResolvedValue(true);

			const summary = await service.run(NOW);

			expect(summary).toEqual({ checked: 2, deactivated: 1, failed: 1 });
			expect(subscriptionService.deactivate).toHaveBeenCalledTimes(1);
			expect(subscriptionService.deactivate).toHaveBeenCalledWith(
				OTHER_SUBSCRIPTION_ID,
				"sub_fake_2",
				BELIARGE_REASON,
			);
		});

		it("should use the current time when no date is given", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);

			await service.run();

			expect(compile(db.chain.having.mock.calls[0]?.[0]).params).toEqual(["2026-11-19"]);
			vi.useRealTimers();
		});

		it("should propagate the error when the query fails", async () => {
			db.chain.having.mockRejectedValue(new Error("connection lost"));

			await expect(service.run(NOW)).rejects.toThrow("connection lost");
		});
	});

	describe("cleanPreviousSub", () => {
		const PAID_STATUSES = ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"] as const;

		/** Status found when the row is read again after a lost race; undefined = row gone. */
		const givenCurrentStatus = (status: Subscription["status"] | undefined) =>
			db.chain.limit.mockResolvedValue(status === undefined ? [] : [{ status }]);

		const givenDeleteLost = () => db.deleteChain.returning.mockResolvedValue([]);

		const deleteConditions = () =>
			db.deleteChain.where.mock.calls.map(([condition]) => compile(condition));

		beforeEach(() => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(NOW);
			vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);

			paymentService.findSubscription.mockResolvedValue(buildRemote());
			paymentService.findSubscriptionByExternalReference.mockResolvedValue(null);
			paymentService.listSubscriptionPayments.mockResolvedValue([buildCharge()]);
			paymentService.deactivateSubscription.mockResolvedValue(buildRemote({ status: "INACTIVE" }));
			subscriptionService.activateFromPayment.mockResolvedValue(true);
			subscriptionService.linkAsaasSubscription.mockResolvedValue(true);
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		describe("without an Asaas subscription id", () => {
			const orphan = (overrides: Partial<Subscription> = {}) =>
				buildSubscription({ asaasSubscriptionId: null, ...overrides });

			it("should return UNRESOLVED without calling Asaas when the intent is younger than 5 minutes", async () => {
				const young = orphan({ createdAt: new Date(NOW.getTime() - 5 * 60 * 1000 + 1) });

				await expect(service.cleanPreviousSub(young)).resolves.toBe(
					CLEANUP_STATUS_ENUM.UNRESOLVED,
				);

				expect(paymentService.findSubscriptionByExternalReference).not.toHaveBeenCalled();
				expect(db.delete).not.toHaveBeenCalled();
			});

			it("should look the intent up on Asaas when it is exactly 5 minutes old", async () => {
				await service.cleanPreviousSub(orphan({ createdAt: new Date(NOW.getTime() - 5 * 60 * 1000) }));

				expect(paymentService.findSubscriptionByExternalReference).toHaveBeenCalledExactlyOnceWith(
					SUBSCRIPTION_ID,
				);
				expect(paymentService.findSubscription).not.toHaveBeenCalled();
			});

			it("should delete the PENDING row and return CLEANED when Asaas has no subscription for it", async () => {
				await expect(service.cleanPreviousSub(orphan())).resolves.toBe(CLEANUP_STATUS_ENUM.CLEANED);

				expect(db.delete).toHaveBeenCalledOnce();
				expect(db.transaction).not.toHaveBeenCalled();
				expect(deleteConditions()[0]?.params).toEqual([SUBSCRIPTION_ID, "PENDING"]);
				expect(subscriptionService.linkAsaasSubscription).not.toHaveBeenCalled();
				expect(paymentService.listSubscriptionPayments).not.toHaveBeenCalled();
			});

			it.each([
				["CLEANED when the row is already gone", undefined, CLEANUP_STATUS_ENUM.CLEANED],
				["PAID when the row was activated meanwhile", "ACTIVE", CLEANUP_STATUS_ENUM.PAID],
				["UNRESOLVED when the row is still there", "EXPIRED", CLEANUP_STATUS_ENUM.UNRESOLVED],
			] as const)(
				"should return %s and the delete matched nothing",
				async (_label, status, expected) => {
					givenDeleteLost();
					givenCurrentStatus(status);

					await expect(service.cleanPreviousSub(orphan())).resolves.toBe(expected);
				},
			);

			it("should link the Asaas id when Asaas has a subscription for the intent", async () => {
				paymentService.findSubscriptionByExternalReference.mockResolvedValue(buildRemote());

				await service.cleanPreviousSub(orphan());

				expect(subscriptionService.linkAsaasSubscription).toHaveBeenCalledExactlyOnceWith(
					SUBSCRIPTION_ID,
					ASAAS_ID,
				);
				expect(paymentService.listSubscriptionPayments).toHaveBeenCalledWith(ASAAS_ID);
			});

			it("should activate it and return PAID when the subscription found on Asaas is paid", async () => {
				paymentService.findSubscriptionByExternalReference.mockResolvedValue(buildRemote());
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ status: "RECEIVED" }),
				]);

				await expect(service.cleanPreviousSub(orphan())).resolves.toBe(CLEANUP_STATUS_ENUM.PAID);

				expect(subscriptionService.activateFromPayment).toHaveBeenCalledWith(
					SUBSCRIPTION_ID,
					ASAAS_ID,
				);
				expect(db.delete).not.toHaveBeenCalled();
			});

			it("should cancel it on Asaas with the found id and return CLEANED when it is unpaid", async () => {
				paymentService.findSubscriptionByExternalReference.mockResolvedValue(buildRemote());

				await expect(service.cleanPreviousSub(orphan())).resolves.toBe(CLEANUP_STATUS_ENUM.CLEANED);

				expect(db.tx.delete).toHaveBeenCalledOnce();
				expect(paymentService.deactivateSubscription).toHaveBeenCalledExactlyOnceWith(ASAAS_ID);
			});

			it("should propagate the error without deleting anything when the Asaas lookup fails", async () => {
				paymentService.findSubscriptionByExternalReference.mockRejectedValue(
					new BadGatewayException("Payment provider error"),
				);

				await expect(service.cleanPreviousSub(orphan())).rejects.toThrow(BadGatewayException);

				expect(db.delete).not.toHaveBeenCalled();
				expect(db.transaction).not.toHaveBeenCalled();
			});

			it("should propagate the error without going on when linking the Asaas id fails", async () => {
				paymentService.findSubscriptionByExternalReference.mockResolvedValue(buildRemote());
				subscriptionService.linkAsaasSubscription.mockRejectedValue(
					new Error("connection terminated"),
				);

				await expect(service.cleanPreviousSub(orphan())).rejects.toThrow("connection terminated");

				expect(paymentService.listSubscriptionPayments).not.toHaveBeenCalled();
				expect(db.transaction).not.toHaveBeenCalled();
			});
		});

		describe("with an Asaas subscription id", () => {
			it("should read the subscription on Asaas by its id without looking it up by reference", async () => {
				await service.cleanPreviousSub(buildSubscription());

				expect(paymentService.findSubscription).toHaveBeenCalledExactlyOnceWith(ASAAS_ID);
				expect(paymentService.findSubscriptionByExternalReference).not.toHaveBeenCalled();
				expect(subscriptionService.linkAsaasSubscription).not.toHaveBeenCalled();
			});

			it("should not wait for the 5 minutes when the intent already has an Asaas id", async () => {
				await service.cleanPreviousSub(buildSubscription({ createdAt: NOW }));

				expect(paymentService.findSubscription).toHaveBeenCalledOnce();
			});

			it("should delete the PENDING row and return CLEANED when Asaas does not know the id", async () => {
				paymentService.findSubscription.mockResolvedValue(null);

				await expect(service.cleanPreviousSub(buildSubscription())).resolves.toBe(
					CLEANUP_STATUS_ENUM.CLEANED,
				);

				expect(deleteConditions()[0]?.params).toEqual([SUBSCRIPTION_ID, "PENDING"]);
				expect(paymentService.listSubscriptionPayments).not.toHaveBeenCalled();
				expect(paymentService.deactivateSubscription).not.toHaveBeenCalled();
			});

			it("should return what the row became when Asaas does not know the id and the delete matched nothing", async () => {
				paymentService.findSubscription.mockResolvedValue(null);
				givenDeleteLost();
				givenCurrentStatus("ACTIVE");

				await expect(service.cleanPreviousSub(buildSubscription())).resolves.toBe(
					CLEANUP_STATUS_ENUM.PAID,
				);
			});

			it.each(PAID_STATUSES)(
				"should activate it and return PAID when a charge is %s",
				async (status) => {
					paymentService.listSubscriptionPayments.mockResolvedValue([
						buildCharge({ status: "OVERDUE" }),
						buildCharge({ id: "pay_fake_2", status }),
					]);

					await expect(service.cleanPreviousSub(buildSubscription())).resolves.toBe(
						CLEANUP_STATUS_ENUM.PAID,
					);

					expect(subscriptionService.activateFromPayment).toHaveBeenCalledExactlyOnceWith(
						SUBSCRIPTION_ID,
						ASAAS_ID,
					);
					expect(db.transaction).not.toHaveBeenCalled();
					expect(paymentService.deactivateSubscription).not.toHaveBeenCalled();
				},
			);

			it("should pass the externalReference Asaas has to the activation", async () => {
				paymentService.findSubscription.mockResolvedValue(buildRemote({ externalReference: null }));
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ status: "CONFIRMED" }),
				]);

				await service.cleanPreviousSub(buildSubscription());

				expect(subscriptionService.activateFromPayment).toHaveBeenCalledWith(null, ASAAS_ID);
			});

			it.each([
				["PAID when it is ACTIVE", "ACTIVE", CLEANUP_STATUS_ENUM.PAID],
				["UNRESOLVED when it is still PENDING", "PENDING", CLEANUP_STATUS_ENUM.UNRESOLVED],
				["CLEANED when it is gone", undefined, CLEANUP_STATUS_ENUM.CLEANED],
			] as const)(
				"should re-read the row and return %s when the activation found nothing to activate",
				async (_label, status, expected) => {
					paymentService.listSubscriptionPayments.mockResolvedValue([
						buildCharge({ status: "RECEIVED" }),
					]);
					subscriptionService.activateFromPayment.mockResolvedValue(false);
					givenCurrentStatus(status);

					await expect(service.cleanPreviousSub(buildSubscription())).resolves.toBe(expected);
				},
			);

			it.each([
				["no charge", []],
				["only a PENDING charge", [buildCharge()]],
				["only an OVERDUE charge", [buildCharge({ status: "OVERDUE" })]],
			])("should delete it and cancel it on Asaas when it has %s", async (_label, charges) => {
				paymentService.listSubscriptionPayments.mockResolvedValue(charges);

				await expect(service.cleanPreviousSub(buildSubscription())).resolves.toBe(
					CLEANUP_STATUS_ENUM.CLEANED,
				);

				expect(db.transaction).toHaveBeenCalledOnce();
				expect(db.tx.delete).toHaveBeenCalledOnce();
				expect(db.delete).not.toHaveBeenCalled();
				expect(deleteConditions()[0]?.params).toEqual([SUBSCRIPTION_ID, "PENDING"]);
				expect(paymentService.deactivateSubscription).toHaveBeenCalledExactlyOnceWith(ASAAS_ID);
				expect(subscriptionService.activateFromPayment).not.toHaveBeenCalled();
			});

			it("should delete the row locally before cancelling it on Asaas", async () => {
				await service.cleanPreviousSub(buildSubscription());

				expect(db.deleteChain.returning.mock.invocationCallOrder[0]).toBeLessThan(
					paymentService.deactivateSubscription.mock.invocationCallOrder[0] ?? 0,
				);
			});

			it("should not cancel it on Asaas and re-read the row when the unpaid delete matched nothing", async () => {
				givenDeleteLost();
				givenCurrentStatus("ACTIVE");

				await expect(service.cleanPreviousSub(buildSubscription())).resolves.toBe(
					CLEANUP_STATUS_ENUM.PAID,
				);

				expect(paymentService.deactivateSubscription).not.toHaveBeenCalled();
			});

			it("should propagate the error so the delete rolls back when cancelling on Asaas fails", async () => {
				const failure = new BadGatewayException("Payment provider error");
				paymentService.deactivateSubscription.mockRejectedValue(failure);

				await expect(service.cleanPreviousSub(buildSubscription())).rejects.toBe(failure);

				expect(db.tx.delete).toHaveBeenCalledOnce();
			});

			it("should propagate the error without deleting anything when reading Asaas fails", async () => {
				paymentService.findSubscription.mockRejectedValue(
					new BadGatewayException("Payment provider error"),
				);

				await expect(service.cleanPreviousSub(buildSubscription())).rejects.toThrow(
					BadGatewayException,
				);

				expect(db.delete).not.toHaveBeenCalled();
				expect(db.transaction).not.toHaveBeenCalled();
			});

			it("should propagate the error without deleting anything when listing the charges fails", async () => {
				paymentService.listSubscriptionPayments.mockRejectedValue(new Error("timeout"));

				await expect(service.cleanPreviousSub(buildSubscription())).rejects.toThrow("timeout");

				expect(db.transaction).not.toHaveBeenCalled();
			});

			it("should propagate the error when the activation fails", async () => {
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ status: "RECEIVED" }),
				]);
				subscriptionService.activateFromPayment.mockRejectedValue(new Error("db down"));

				await expect(service.cleanPreviousSub(buildSubscription())).rejects.toThrow("db down");
			});

			it("should propagate the error when re-reading the row after a lost race fails", async () => {
				givenDeleteLost();
				db.chain.limit.mockRejectedValue(new Error("connection lost"));

				await expect(service.cleanPreviousSub(buildSubscription())).rejects.toThrow(
					"connection lost",
				);
			});
		});
	});
});
