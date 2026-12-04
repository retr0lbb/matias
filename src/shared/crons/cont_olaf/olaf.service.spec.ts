import { BadGatewayException, Logger } from "@nestjs/common";
import { getDrizzleToken } from "@nestjs/drizzle";
import { Test } from "@nestjs/testing";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { MockedFunction, MockInstance } from "vitest";
import type {
	AsaasPayment,
	AsaasSubscription,
} from "../../../payment/dto/asaas-subscription.dto.js";
import { PaymentService } from "../../../payment/payment.service.js";
import { PaymentRecordService } from "../../../subscription/payment-record.service.js";
import { SubscriptionLifecycleService } from "../../services/subscription-lifetime.js";
import {
	CountOlafService,
	type LiveSubscription,
	NOT_ON_ASAAS_REASON,
	ORPHAN_AFTER_MS,
} from "./olaf.service.js";

const NOW = new Date("2026-11-22T15:00:00.000Z");
const SUBSCRIPTION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER_SUBSCRIPTION_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ASAAS_ID = "sub_fake_1";

const dialect = new PgDialect();

const compile = (condition: SQL | undefined) => {
	if (!condition) throw new Error("expected a SQL condition, got undefined");
	return dialect.sqlToQuery(condition);
};

/** Fake Drizzle client for `select().from().where()`. */
const createDbMock = () => {
	const chain = {
		from: vi.fn<(table: unknown) => unknown>(),
		where: vi.fn<(condition: SQL | undefined) => Promise<LiveSubscription[]>>(),
	};
	chain.from.mockReturnValue(chain);
	chain.where.mockResolvedValue([]);

	return { select: vi.fn<(fields: unknown) => unknown>(() => chain), chain };
};

const createPaymentServiceMock = () => ({
	findSubscription: vi.fn() as unknown as MockedFunction<PaymentService["findSubscription"]>,
	findSubscriptionByExternalReference: vi.fn() as unknown as MockedFunction<
		PaymentService["findSubscriptionByExternalReference"]
	>,
	listSubscriptionPayments: vi.fn() as unknown as MockedFunction<
		PaymentService["listSubscriptionPayments"]
	>,
});

const createLifecycleMock = () => ({
	deactivate: vi.fn() as unknown as MockedFunction<SubscriptionLifecycleService["deactivate"]>,
	activateFromPayment: vi.fn() as unknown as MockedFunction<
		SubscriptionLifecycleService["activateFromPayment"]
	>,
	endDiscountIfExhausted: vi.fn() as unknown as MockedFunction<
		SubscriptionLifecycleService["endDiscountIfExhausted"]
	>,
	linkAsaasSubscription: vi.fn() as unknown as MockedFunction<
		SubscriptionLifecycleService["linkAsaasSubscription"]
	>,
});

const createPaymentRecordsMock = () => ({
	recordFromWebhook: vi.fn() as unknown as MockedFunction<
		PaymentRecordService["recordFromWebhook"]
	>,
});

const buildLocal = (overrides: Partial<LiveSubscription> = {}): LiveSubscription => ({
	id: SUBSCRIPTION_ID,
	status: "ACTIVE",
	asaasSubscriptionId: ASAAS_ID,
	subscribedAt: new Date("2026-10-01T12:00:00.000Z"),
	createdAt: new Date("2026-10-01T11:55:00.000Z"),
	...overrides,
});

/** A PENDING row without an Asaas id, older than the orphan threshold. */
const buildOrphan = (overrides: Partial<LiveSubscription> = {}): LiveSubscription =>
	buildLocal({
		status: "PENDING",
		asaasSubscriptionId: null,
		subscribedAt: null,
		createdAt: new Date(NOW.getTime() - ORPHAN_AFTER_MS - 1),
		...overrides,
	});

const buildRemote = (overrides: Partial<AsaasSubscription> = {}): AsaasSubscription => ({
	object: "subscription",
	id: ASAAS_ID,
	dateCreated: "2026-10-01",
	customer: "cus_fake_1",
	billingType: "PIX",
	cycle: "MONTHLY",
	value: 29.9,
	nextDueDate: "2026-12-01",
	status: "ACTIVE",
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
	dueDate: "2026-11-01",
	invoiceUrl: "https://sandbox.asaas.example/i/fake_1",
	...overrides,
});

describe("CountOlafService", () => {
	let service: CountOlafService;
	let db: ReturnType<typeof createDbMock>;
	let paymentService: ReturnType<typeof createPaymentServiceMock>;
	let lifecycle: ReturnType<typeof createLifecycleMock>;
	let paymentRecords: ReturnType<typeof createPaymentRecordsMock>;
	let warnLog: MockInstance<Logger["warn"]>;
	let errorLog: MockInstance<Logger["error"]>;

	/** Makes `findLive` return these rows. */
	const givenLocal = (...rows: LiveSubscription[]) => db.chain.where.mockResolvedValue(rows);

	beforeEach(async () => {
		db = createDbMock();
		paymentService = createPaymentServiceMock();
		lifecycle = createLifecycleMock();
		paymentRecords = createPaymentRecordsMock();
		warnLog = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
		errorLog = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);

		paymentService.findSubscription.mockResolvedValue(buildRemote());
		paymentService.findSubscriptionByExternalReference.mockResolvedValue(null);
		lifecycle.linkAsaasSubscription.mockResolvedValue(true);
		paymentService.listSubscriptionPayments.mockResolvedValue([]);
		lifecycle.deactivate.mockResolvedValue(true);
		lifecycle.activateFromPayment.mockResolvedValue(true);
		lifecycle.endDiscountIfExhausted.mockResolvedValue(false);
		paymentRecords.recordFromWebhook.mockResolvedValue(true);

		const module = await Test.createTestingModule({
			providers: [
				CountOlafService,
				{ provide: getDrizzleToken(), useValue: db },
				{ provide: PaymentService, useValue: paymentService },
				{ provide: SubscriptionLifecycleService, useValue: lifecycle },
				{ provide: PaymentRecordService, useValue: paymentRecords },
			],
		}).compile();

		service = module.get(CountOlafService);
		warnLog.mockClear();
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
	});

	describe("findLive", () => {
		it("should return the live subscriptions when the query succeeds", async () => {
			const rows = [buildLocal()];
			givenLocal(...rows);

			await expect(service.findLive()).resolves.toEqual(rows);
		});

		it("should select only PENDING, ACTIVE, EXPIRED and FAILED rows", async () => {
			await service.findLive();

			const where = compile(db.chain.where.mock.calls[0]?.[0]);
			expect(where.sql).toContain('"subscriptions"."status" in');
			expect(where.params).toEqual(["PENDING", "ACTIVE", "EXPIRED", "FAILED"]);
		});
	});

	describe("run", () => {
		it("should return an empty summary without calling Asaas when there is no live subscription", async () => {
			const summary = await service.run(NOW);

			expect(summary).toEqual({
				checked: 0,
				activated: 0,
				deactivated: 0,
				chargesWritten: 0,
				failed: 0,
			});
			expect(paymentService.findSubscription).not.toHaveBeenCalled();
		});

		it("should propagate the error when loading the subscriptions fails", async () => {
			const error = new Error("connection lost");
			db.chain.where.mockRejectedValue(error);

			await expect(service.run(NOW)).rejects.toBe(error);
		});

		it("should use the current time when no date is given", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);
			givenLocal(buildOrphan());

			await service.run();

			expect(lifecycle.deactivate).toHaveBeenCalledTimes(1);
			vi.useRealTimers();
		});

		describe("without an Asaas subscription id", () => {
			it("should deactivate the orphan with a null Asaas id when Asaas has no subscription for its local id", async () => {
				givenLocal(buildOrphan());

				const summary = await service.run(NOW);

				expect(paymentService.findSubscriptionByExternalReference).toHaveBeenCalledExactlyOnceWith(
					SUBSCRIPTION_ID,
				);
				expect(paymentService.findSubscription).not.toHaveBeenCalled();
				expect(lifecycle.deactivate).toHaveBeenCalledExactlyOnceWith(
					SUBSCRIPTION_ID,
					null,
					NOT_ON_ASAAS_REASON,
				);
				expect(summary.deactivated).toBe(1);
				expect(lifecycle.linkAsaasSubscription).not.toHaveBeenCalled();
			});

			it("should link the Asaas id and reconcile its charges when Asaas has a subscription for the orphan", async () => {
				givenLocal(buildOrphan());
				paymentService.findSubscriptionByExternalReference.mockResolvedValue(
					buildRemote({ id: "sub_found" }),
				);
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ status: "RECEIVED" }),
				]);

				const summary = await service.run(NOW);

				expect(lifecycle.linkAsaasSubscription).toHaveBeenCalledExactlyOnceWith(
					SUBSCRIPTION_ID,
					"sub_found",
				);
				expect(lifecycle.deactivate).not.toHaveBeenCalled();
				expect(paymentService.listSubscriptionPayments).toHaveBeenCalledWith("sub_found");
				expect(lifecycle.activateFromPayment).toHaveBeenCalledWith(SUBSCRIPTION_ID, "sub_found");
				expect(summary.activated).toBe(1);
			});

			it("should keep reconciling when the orphan was already linked", async () => {
				givenLocal(buildOrphan());
				paymentService.findSubscriptionByExternalReference.mockResolvedValue(buildRemote());
				lifecycle.linkAsaasSubscription.mockResolvedValue(false);

				const summary = await service.run(NOW);

				expect(paymentService.listSubscriptionPayments).toHaveBeenCalledWith(ASAAS_ID);
				expect(summary.failed).toBe(0);
			});

			it("should end the orphan with its Asaas id when the subscription it found is not ACTIVE", async () => {
				givenLocal(buildOrphan());
				paymentService.findSubscriptionByExternalReference.mockResolvedValue(
					buildRemote({ status: "INACTIVE" }),
				);

				await service.run(NOW);

				expect(lifecycle.deactivate).toHaveBeenCalledExactlyOnceWith(
					SUBSCRIPTION_ID,
					ASAAS_ID,
					"OLAF_ASAAS_INACTIVE",
				);
				expect(paymentService.listSubscriptionPayments).not.toHaveBeenCalled();
			});

			it("should count a failure without deactivating when the Asaas lookup fails", async () => {
				givenLocal(buildOrphan());
				paymentService.findSubscriptionByExternalReference.mockRejectedValue(
					new BadGatewayException("Payment provider error"),
				);

				const summary = await service.run(NOW);

				expect(summary.failed).toBe(1);
				expect(lifecycle.deactivate).not.toHaveBeenCalled();
			});

			it("should count a failure and stop reconciling when linking the Asaas id fails", async () => {
				givenLocal(buildOrphan());
				paymentService.findSubscriptionByExternalReference.mockResolvedValue(buildRemote());
				lifecycle.linkAsaasSubscription.mockRejectedValue(new Error("db down"));

				const summary = await service.run(NOW);

				expect(summary.failed).toBe(1);
				expect(paymentService.listSubscriptionPayments).not.toHaveBeenCalled();
			});

			it("should measure the orphan age from createdAt even when subscribedAt is recent", async () => {
				givenLocal(buildOrphan({ subscribedAt: NOW }));

				const summary = await service.run(NOW);

				expect(summary.deactivated).toBe(1);
			});

			it.each([
				["exactly at the threshold", 0],
				["younger than the threshold", 1000],
			])("should skip a PENDING subscription %s", async (_label, youngerBy) => {
				givenLocal(
					buildOrphan({ createdAt: new Date(NOW.getTime() - ORPHAN_AFTER_MS + youngerBy) }),
				);

				await service.run(NOW);

				expect(paymentService.findSubscriptionByExternalReference).not.toHaveBeenCalled();
				expect(lifecycle.deactivate).not.toHaveBeenCalled();
			});

			it.each(["ACTIVE", "EXPIRED", "FAILED"] as const)(
				"should skip a %s subscription",
				async (status) => {
					givenLocal(buildOrphan({ status }));

					await service.run(NOW);

					expect(paymentService.findSubscriptionByExternalReference).not.toHaveBeenCalled();
					expect(lifecycle.deactivate).not.toHaveBeenCalled();
					expect(paymentService.findSubscription).not.toHaveBeenCalled();
				},
			);
		});

		describe("when the subscription is gone or ended on Asaas", () => {
			it.each([
				["Asaas does not find it", null, NOT_ON_ASAAS_REASON],
				["Asaas marks it deleted", buildRemote({ deleted: true }), NOT_ON_ASAAS_REASON],
				["Asaas says INACTIVE", buildRemote({ status: "INACTIVE" }), "OLAF_ASAAS_INACTIVE"],
				["Asaas says EXPIRED", buildRemote({ status: "EXPIRED" }), "OLAF_ASAAS_EXPIRED"],
			])("should deactivate the subscription when %s", async (_label, remote, reason) => {
				givenLocal(buildLocal());
				paymentService.findSubscription.mockResolvedValue(remote);

				const summary = await service.run(NOW);

				expect(paymentService.findSubscription).toHaveBeenCalledWith(ASAAS_ID);
				expect(lifecycle.deactivate).toHaveBeenCalledExactlyOnceWith(
					SUBSCRIPTION_ID,
					ASAAS_ID,
					reason,
				);
				expect(summary.deactivated).toBe(1);
				expect(paymentService.listSubscriptionPayments).not.toHaveBeenCalled();
			});

			it("should not count the subscription when it was already ended locally", async () => {
				givenLocal(buildLocal());
				paymentService.findSubscription.mockResolvedValue(null);
				lifecycle.deactivate.mockResolvedValue(false);

				const summary = await service.run(NOW);

				expect(summary.deactivated).toBe(0);
			});
		});

		describe("when the subscription is ACTIVE on Asaas", () => {
			it.each([
				["PENDING", "PAYMENT_CREATED"],
				["CONFIRMED", "PAYMENT_CONFIRMED"],
				["RECEIVED", "PAYMENT_RECEIVED"],
				["RECEIVED_IN_CASH", "PAYMENT_RECEIVED"],
				["OVERDUE", "PAYMENT_OVERDUE"],
				["REFUNDED", "PAYMENT_REFUNDED"],
				["CHARGEBACK_REQUESTED", "PAYMENT_CHARGEBACK_REQUESTED"],
			])("should record a %s charge as %s", async (status, event) => {
				givenLocal(buildLocal());
				paymentService.listSubscriptionPayments.mockResolvedValue([buildCharge({ status })]);

				const summary = await service.run(NOW);

				expect(paymentRecords.recordFromWebhook).toHaveBeenCalledWith(
					event,
					expect.objectContaining({ id: "pay_fake_1", status }),
				);
				expect(summary.chargesWritten).toBe(1);
			});

			it.each(["AWAITING_RISK_ANALYSIS", "toString"])(
				"should ignore a charge with the untracked status %j",
				async (status) => {
					givenLocal(buildLocal());
					paymentService.listSubscriptionPayments.mockResolvedValue([buildCharge({ status })]);

					const summary = await service.run(NOW);

					expect(paymentRecords.recordFromWebhook).not.toHaveBeenCalled();
					expect(summary.chargesWritten).toBe(0);
				},
			);

			it("should send our own ids with the charge when the Asaas reference differs", async () => {
				givenLocal(buildLocal());
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ externalReference: "edited-on-panel", subscription: null }),
				]);

				await service.run(NOW);

				expect(paymentRecords.recordFromWebhook).toHaveBeenCalledWith(
					"PAYMENT_CREATED",
					expect.objectContaining({ externalReference: SUBSCRIPTION_ID, subscription: ASAAS_ID }),
				);
			});

			it("should count only the charges that were written", async () => {
				givenLocal(buildLocal());
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ id: "pay_1" }),
					buildCharge({ id: "pay_2" }),
				]);
				paymentRecords.recordFromWebhook.mockImplementation(
					async (_event, charge) => charge.id === "pay_1",
				);

				const summary = await service.run(NOW);

				expect(paymentRecords.recordFromWebhook).toHaveBeenCalledTimes(2);
				expect(summary.chargesWritten).toBe(1);
			});

			it("should not activate nor check the discount when no charge is paid", async () => {
				givenLocal(buildLocal({ status: "PENDING" }));
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ status: "PENDING" }),
					buildCharge({ id: "pay_2", status: "OVERDUE" }),
				]);

				const summary = await service.run(NOW);

				expect(lifecycle.activateFromPayment).not.toHaveBeenCalled();
				expect(lifecycle.endDiscountIfExhausted).not.toHaveBeenCalled();
				expect(summary.activated).toBe(0);
			});

			it.each(["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"])(
				"should activate a PENDING subscription when a charge is %s",
				async (status) => {
					givenLocal(buildLocal({ status: "PENDING" }));
					paymentService.listSubscriptionPayments.mockResolvedValue([buildCharge({ status })]);

					const summary = await service.run(NOW);

					expect(lifecycle.activateFromPayment).toHaveBeenCalledWith(SUBSCRIPTION_ID, ASAAS_ID);
					expect(lifecycle.endDiscountIfExhausted).toHaveBeenCalledWith(SUBSCRIPTION_ID, ASAAS_ID);
					expect(summary.activated).toBe(1);
				},
			);

			it("should store the charges before activating and ending the discount", async () => {
				givenLocal(buildLocal({ status: "PENDING" }));
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ status: "RECEIVED" }),
				]);

				await service.run(NOW);

				const recorded = paymentRecords.recordFromWebhook.mock.invocationCallOrder[0] ?? 0;
				const activated = lifecycle.activateFromPayment.mock.invocationCallOrder[0] ?? 0;
				const discount = lifecycle.endDiscountIfExhausted.mock.invocationCallOrder[0] ?? 0;
				expect(recorded).toBeLessThan(activated);
				expect(activated).toBeLessThan(discount);
			});

			it("should not count the activation but still check the discount when it was already activated", async () => {
				givenLocal(buildLocal({ status: "PENDING" }));
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ status: "RECEIVED" }),
				]);
				lifecycle.activateFromPayment.mockResolvedValue(false);

				const summary = await service.run(NOW);

				expect(summary.activated).toBe(0);
				expect(lifecycle.endDiscountIfExhausted).toHaveBeenCalledTimes(1);
			});

			it.each(["ACTIVE", "EXPIRED"] as const)(
				"should only check the discount of a %s subscription with a paid charge",
				async (status) => {
					givenLocal(buildLocal({ status }));
					paymentService.listSubscriptionPayments.mockResolvedValue([
						buildCharge({ status: "RECEIVED" }),
					]);

					const summary = await service.run(NOW);

					expect(lifecycle.activateFromPayment).not.toHaveBeenCalled();
					expect(lifecycle.endDiscountIfExhausted).toHaveBeenCalledWith(SUBSCRIPTION_ID, ASAAS_ID);
					expect(summary.activated).toBe(0);
				},
			);
		});

		describe("failures", () => {
			it("should count a failure, log it and keep going when Asaas fails for one subscription", async () => {
				givenLocal(
					buildLocal(),
					buildLocal({ id: OTHER_SUBSCRIPTION_ID, asaasSubscriptionId: "sub_fake_2" }),
				);
				paymentService.findSubscription.mockImplementation(async (id) => {
					if (id === ASAAS_ID) throw new BadGatewayException("Payment provider error");
					return null;
				});

				const summary = await service.run(NOW);

				expect(summary.failed).toBe(1);
				expect(summary.deactivated).toBe(1);
				expect(lifecycle.deactivate).toHaveBeenCalledExactlyOnceWith(
					OTHER_SUBSCRIPTION_ID,
					"sub_fake_2",
					NOT_ON_ASAAS_REASON,
				);
				expect(errorLog.mock.calls[0]?.join(" ")).toContain(SUBSCRIPTION_ID);
				expect(errorLog.mock.calls[0]?.join(" ")).toContain("Payment provider error");
			});

			it("should count a failure and not activate when recording a charge fails", async () => {
				givenLocal(buildLocal({ status: "PENDING" }));
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ status: "RECEIVED" }),
				]);
				paymentRecords.recordFromWebhook.mockRejectedValue(new Error("db down"));

				const summary = await service.run(NOW);

				expect(summary.failed).toBe(1);
				expect(lifecycle.activateFromPayment).not.toHaveBeenCalled();
			});

			it("should count a failure and log a non-Error rejection when ending the discount fails", async () => {
				givenLocal(buildLocal());
				paymentService.listSubscriptionPayments.mockResolvedValue([
					buildCharge({ status: "RECEIVED" }),
				]);
				lifecycle.endDiscountIfExhausted.mockRejectedValue("asaas down");

				const summary = await service.run(NOW);

				expect(summary.failed).toBe(1);
				expect(errorLog.mock.calls[0]?.join(" ")).toContain("asaas down");
			});

			it("should count a failure when listing the charges fails", async () => {
				givenLocal(buildLocal());
				paymentService.listSubscriptionPayments.mockRejectedValue(new Error("timeout"));

				const summary = await service.run(NOW);

				expect(summary.failed).toBe(1);
				expect(paymentRecords.recordFromWebhook).not.toHaveBeenCalled();
			});

			it("should count a failure when the local deactivation throws", async () => {
				givenLocal(buildLocal());
				paymentService.findSubscription.mockResolvedValue(null);
				lifecycle.deactivate.mockRejectedValue(new Error("db down"));

				const summary = await service.run(NOW);

				expect(summary.failed).toBe(1);
				expect(summary.deactivated).toBe(0);
			});
		});
	});
});
