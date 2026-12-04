import {
	BadGatewayException,
	BadRequestException,
	ConflictException,
	InternalServerErrorException,
	Logger,
	ServiceUnavailableException,
	UnauthorizedException,
} from "@nestjs/common";
import { getDrizzleToken } from "@nestjs/drizzle";
import { Test } from "@nestjs/testing";
import type { MockInstance } from "vitest";
import { paymentTables } from "../db/schemas/payments.js";
import { planTable } from "../db/schemas/plans.js";
import { promoCodeRedemptions } from "../db/schemas/promo-code-redemptions.js";
import { promoCodesTable } from "../db/schemas/promo-codes.js";
import { subscriptionTable } from "../db/schemas/subscriptions.js";
import { userTable } from "../db/schemas/user.js";
import type { AsaasCustomer } from "../payment/dto/asaas-customer.dto.js";
import type { AsaasPayment,AsaasSubscription } from "../payment/dto/asaas-subscription.dto.js";
import { PaymentService } from "../payment/payment.service.js";
import {
	CLEANUP_STATUS_ENUM,
	MrBeliargeService,
} from "../shared/crons/mr_beliarge/beliarge.service.js";
import { SubscriptionLifecycleService } from "../shared/services/subscription-lifetime.js";
import { PROMO_RESERVATION_MS, SubscriptionService } from "./subscription.service.js";
import {
	arrangeAnyUser,
	arrangeLockedPromo,
	arrangeStatefulSubscriptions,
	type BeliargeMock,
	buildAsaasCustomer,
	buildAsaasPayment,
	buildAsaasSubscription,
	buildPayload,
	buildPlan,
	buildPromo,
	buildSubscriptionRow,
	buildUser,
	createBeliargeMock,
	createDbMock,
	createLifecycleMock,
	createPaymentServiceMock,
	reservationCutoffOf,
	type DbMock,
	NOW,
	type PaymentServiceMock,
	type PromoRow,
	PROMO_ID,
	type SubscriptionRow,
	SUBSCRIPTION_ID,
	USER_ID,
	whereParams,
} from "./subscription.service.testing.js";

// Tests marked with "GAP:" describe behavior the service should have but does
// not have yet. They are expected to fail until the source is fixed.
// (None are open right now.)

describe("SubscriptionService", () => {
	let service: SubscriptionService;
	let db: DbMock;
	let payment: PaymentServiceMock;
	let beliarge: BeliargeMock;

	/** Everything a first-time subscriber needs for the whole flow to succeed. */
	const arrangeHappyPath = () => {
		db.on("select", userTable).mockResolvedValue([buildUser()]);
		db.on("select", planTable).mockResolvedValue([buildPlan()]);
		db.on("insert", subscriptionTable).mockResolvedValue([buildSubscriptionRow()]);
		payment.createCustomer.mockResolvedValue(buildAsaasCustomer());
		payment.createSubscription.mockResolvedValue(buildAsaasSubscription());
		payment.listSubscriptionPayments.mockResolvedValue([buildAsaasPayment()]);
	};

	const arrangePromo = (overrides: Partial<PromoRow> = {}) => {
		db.on("select", promoCodesTable).mockResolvedValue([buildPromo(overrides)]);
	};

	/** Updates that set the subscription status to FAILED. */
	const failedMarks = () =>
		db
			.ran("update", subscriptionTable)
			.filter((query) => (query.set as { status?: string }).status === "FAILED");

	/** The catch block keeps the intent and marks it FAILED, only while still PENDING. */
	const expectMarkedFailed = () => {
		const marks = failedMarks();
		expect(marks).toHaveLength(1);
		expect(marks[0]?.set).toEqual({ status: "FAILED" });
		expect(whereParams(marks[0])).toEqual([SUBSCRIPTION_ID, "PENDING"]);
	};

	/** Also true for writes made in a transaction that was rolled back. */
	const expectNothingWritten = () => {
		expect(db.ran("insert", subscriptionTable)).toHaveLength(0);
		expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(0);
		expect(payment.createCustomer).not.toHaveBeenCalled();
		expect(payment.createSubscription).not.toHaveBeenCalled();
	};

	beforeEach(async () => {
		db = createDbMock();
		payment = createPaymentServiceMock();
		beliarge = createBeliargeMock();
		// A previous intent is left alone unless a test says otherwise.
		beliarge.cleanPreviousSub.mockResolvedValue(CLEANUP_STATUS_ENUM.UNRESOLVED);

		const module = await Test.createTestingModule({
			providers: [
				SubscriptionService,
				{ provide: getDrizzleToken(), useValue: db },
				{ provide: PaymentService, useValue: payment },
				{ provide: MrBeliargeService, useValue: beliarge },
				{ provide: SubscriptionLifecycleService, useValue: createLifecycleMock() },
			],
		}).compile();

		service = module.get(SubscriptionService);

		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	describe("createSubscription", () => {
		describe("validation", () => {
			it("should throw UnauthorizedException without writing anything when the user no longer exists", async () => {
				arrangeHappyPath();
				db.on("select", userTable).mockResolvedValue([]);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
					UnauthorizedException,
				);
				expectNothingWritten();
			});

			// is_active is nullable: a plan listPlans hides (null) cannot be subscribed to either.
			// Asaas refuses a charge below MIN_CHARGE_CENTS (R$ 5,00).
			it.each([
				["missing", []],
				["inactive", [buildPlan({ is_active: false })]],
				["flagged with is_active null", [buildPlan({ is_active: null })]],
				["priced below the minimum charge", [buildPlan({ price: 499 })]],
			])(
				"should throw BadRequestException without writing anything when the plan is %s",
				async (_label, rows) => {
					arrangeHappyPath();
					db.on("select", planTable).mockResolvedValue(rows);

					const act = service.createSubscription(buildUser(), buildPayload());

					await expect(act).rejects.toThrow(BadRequestException);
					await expect(act).rejects.toThrow("Cannot subscribe to this plan");
					expectNothingWritten();
				},
			);

			it("should accept a plan priced exactly at the minimum charge", async () => {
				arrangeHappyPath();
				db.on("select", planTable).mockResolvedValue([buildPlan({ price: 500 })]);

				await expect(
					service.createSubscription(buildUser(), buildPayload()),
				).resolves.toBeDefined();
			});

			it.each([
				["WEEKLY", "WEEKLY"],
				["MONTLY", "MONTHLY"],
				["monthly", "MONTHLY"],
				["Yearly", "YEARLY"],
				["QUARTERLY", "QUARTERLY"],
				["SEMIANNUALLY", "SEMIANNUALLY"],
			])(
				"should send the Asaas cycle for the %s billing interval as %s",
				async (billing_interval, cycle) => {
					arrangeHappyPath();
					db.on("select", planTable).mockResolvedValue([buildPlan({ billing_interval })]);

					await service.createSubscription(buildUser(), buildPayload());

					expect(payment.createSubscription).toHaveBeenCalledWith(
						expect.objectContaining({ cycle }),
					);
				},
			);

			it.each(["DAILY", " MONTHLY "])(
				"should throw InternalServerErrorException without writing anything when the plan interval is '%s'",
				async (billing_interval) => {
					arrangeHappyPath();
					db.on("select", planTable).mockResolvedValue([buildPlan({ billing_interval })]);

					await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
						InternalServerErrorException,
					);
					expectNothingWritten();
				},
			);

			it.each([
				[2990, 29.9],
				[501, 5.01],
			])("should send %i cents to Asaas as %d BRL", async (price, value) => {
				arrangeHappyPath();
				db.on("select", planTable).mockResolvedValue([buildPlan({ price })]);

				await service.createSubscription(buildUser(), buildPayload());

				expect(payment.createSubscription).toHaveBeenCalledWith(expect.objectContaining({ value }));
			});
		});
		describe("promo code", () => {
			const subscribeWith = (discountCode?: string) =>
				service.createSubscription(buildUser(), buildPayload({ discountCode }));

			it.each([undefined, "", "   "])(
				"should ignore promo codes and send no discount to Asaas when the discount code is %j",
				async (discountCode) => {
					arrangeHappyPath();

					const result = await subscribeWith(discountCode);

					expect(db.ran("select", promoCodesTable)).toHaveLength(0);
					expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(0);
					expect(payment.createSubscription.mock.calls[0]?.[0]).not.toHaveProperty("discount");
					expect(result.discountedPrice).toBeNull();
				},
			);

			it("should look the code up trimmed and upper-cased when it is sent as ' fake10 '", async () => {
				arrangeHappyPath();
				arrangePromo();

				await subscribeWith(" fake10 ");

				expect(whereParams(db.ran("select", promoCodesTable)[0])).toEqual(["FAKE10"]);
			});

			it.each<[string, Partial<PromoRow> | undefined, string]>([
				["does not exist", undefined, "Invalid promotional code"],
				["has isValid false", { isValid: false }, "Discount code is invalid"],
				["has no discount type", { discountType: null }, "Discount code is invalid"],
				["has a discount value of 0", { discountValue: 0 }, "Discount code is invalid"],
				[
					"starts one millisecond from now",
					{ startsAt: new Date(NOW.getTime() + 1) },
					"Discount code is not active yet",
				],
				[
					"ended one millisecond ago",
					{ endsAt: new Date(NOW.getTime() - 1) },
					"Discount code is expired",
				],
				[
					"leaves the price below the minimum charge",
					{ discountType: "FIXED", discountValue: 2491 },
					"Discount code cannot be applied to this plan",
				],
			])(
				"should throw BadRequestException without writing anything when the code %s",
				async (_label, overrides, message) => {
					arrangeHappyPath();
					if (overrides) arrangePromo(overrides);
					else db.on("select", promoCodesTable).mockResolvedValue([]);

					const act = subscribeWith("FAKE10");

					await expect(act).rejects.toThrow(BadRequestException);
					await expect(act).rejects.toThrow(message);
					expectNothingWritten();
				},
			);

			it.each<[string, Partial<PromoRow>, number]>([
				["ends exactly now", { endsAt: new Date(NOW) }, 2691],
				["starts exactly now", { startsAt: new Date(NOW) }, 2691],
				["leaves the price exactly at the minimum charge", { discountType: "FIXED", discountValue: 2490 }, 500],
			])("should accept the code when it %s", async (_label, overrides, expectedPrice) => {
				arrangeHappyPath();
				arrangePromo(overrides);

				const result = await subscribeWith("FAKE10");

				expect(result.discountedPrice).toBe(expectedPrice);
				expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(1);
			});

			it.each<[string, Partial<PromoRow>, number, string | null]>([
				["global count is one below the limit", { maxRedemptionsGlobal: 5 }, 4, null],
				[
					"global count reaches the limit",
					{ maxRedemptionsGlobal: 5 },
					5,
					"Maximum global request for this code",
				],
				["user count is one below the limit", { maxRedemptionsUser: 2 }, 1, null],
				[
					"user count reaches the limit",
					{ maxRedemptionsUser: 2 },
					2,
					"This account already registered a coupon",
				],
			])("should handle the code when the %s", async (_label, overrides, redeemed, message) => {
				arrangeHappyPath();
				arrangePromo(overrides);
				db.on("select", promoCodeRedemptions).mockResolvedValue([{ count: redeemed }]);

				if (message === null) {
					await expect(subscribeWith("FAKE10")).resolves.toBeDefined();
					expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(1);
				} else {
					const act = subscribeWith("FAKE10");
					await expect(act).rejects.toThrow(BadRequestException);
					await expect(act).rejects.toThrow(message);
					expectNothingWritten();
				}
			});

			it("should only count redemptions reserved after NOW - PROMO_RESERVATION_MS", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsGlobal: 5, maxRedemptionsUser: 2 });
				db.on("select", promoCodeRedemptions).mockResolvedValue([{ count: 0 }]);

				await subscribeWith("FAKE10");

				const counts = db.ran("select", promoCodeRedemptions);
				expect(counts).toHaveLength(2);
				for (const query of counts) {
					expect(reservationCutoffOf(query)).toBe(NOW.getTime() - PROMO_RESERVATION_MS);
				}
			});

			it("should send the full price and a percentage discount to Asaas and return the discounted price when a percentage code is applied", async () => {
				arrangeHappyPath();
				arrangePromo({ discountType: "PERCENTAGE", discountValue: 10, durationInCicle: 3 });

				const result = await subscribeWith("FAKE10");

				expect(payment.createSubscription).toHaveBeenCalledWith(
					expect.objectContaining({
						value: 29.9,
						discount: { type: "PERCENTAGE", value: 10, dueDateLimitDays: 0 },
					}),
				);
				expect(result).toMatchObject({
					originalPrice: 2990,
					discountedPrice: 2691,
					discountedCycles: 3,
				});
			});

			it("should send a fixed discount to Asaas in BRL and return the price minus the discount when a fixed code is applied", async () => {
				arrangeHappyPath();
				arrangePromo({ discountType: "FIXED", discountValue: 550, durationInCicle: 1 });

				const result = await subscribeWith("FAKE10");

				expect(payment.createSubscription).toHaveBeenCalledWith(
					expect.objectContaining({
						value: 29.9,
						discount: { type: "FIXED", value: 5.5, dueDateLimitDays: 0 },
					}),
				);
				expect(result).toMatchObject({
					originalPrice: 2990,
					discountedPrice: 2440,
					discountedCycles: 1,
				});
			});

			it("should record a PENDING redemption linked to the new subscription when the code is applied", async () => {
				arrangeHappyPath();
				arrangePromo({ discountType: "FIXED", discountValue: 500, durationInCicle: 2 });

				await subscribeWith("FAKE10");

				const [redemption] = db.ran("insert", promoCodeRedemptions);
				expect(redemption?.values).toEqual({
					discountValue: 500,
					durationInCicle: 2,
					promoCodeId: PROMO_ID,
					userId: USER_ID,
					discountType: "FIXED",
					subscriptionId: SUBSCRIPTION_ID,
					status: "PENDING",
				});
			});

			it("should reject without leaving a subscription or calling Asaas when recording the redemption fails", async () => {
				arrangeHappyPath();
				arrangePromo();
				db.on("insert", promoCodeRedemptions).mockRejectedValue(new Error("connection terminated"));

				await expect(subscribeWith("FAKE10")).rejects.toThrow("connection terminated");
				expectNothingWritten();
			});

			it("should throw ConflictException when recording the redemption hits the live subscription unique violation", async () => {
				arrangeHappyPath();
				arrangePromo();
				db.on("insert", promoCodeRedemptions).mockRejectedValue(
					Object.assign(new Error("duplicate key"), {
						code: "23505",
						constraint: "one_live_subscription_per_user",
					}),
				);

				await expect(subscribeWith("FAKE10")).rejects.toThrow(ConflictException);
				expectNothingWritten();
			});

			it("should reject without writing anything when the promo lookup fails", async () => {
				arrangeHappyPath();
				db.on("select", promoCodesTable).mockRejectedValue(new Error("connection terminated"));

				await expect(subscribeWith("FAKE10")).rejects.toThrow("connection terminated");
				expectNothingWritten();
			});

			it("should reject without writing anything when the redemption count query returns no row", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsGlobal: 5 });
				db.on("select", promoCodeRedemptions).mockResolvedValue([]);

				await expect(subscribeWith("FAKE10")).rejects.toThrow();
				expectNothingWritten();
			});
		});

		describe("existing subscription", () => {
			const uniqueViolation = (constraint?: string) =>
				Object.assign(new Error("duplicate key"), { code: "23505", constraint });

			it.each(["ACTIVE", "EXPIRED"] as const)(
				"should throw ConflictException without writing anything when the user already has a %s subscription",
				async (status) => {
					arrangeHappyPath();
					db.on("select", subscriptionTable).mockResolvedValue([buildSubscriptionRow({ status })]);

					const act = service.createSubscription(buildUser(), buildPayload());

					await expect(act).rejects.toThrow(ConflictException);
					await expect(act).rejects.toThrow("Subscription already exists");
					expect(beliarge.cleanPreviousSub).not.toHaveBeenCalled();
					expectNothingWritten();
				},
			);

			it("should throw ConflictException when the PENDING subscription cannot be cleaned up", async () => {
				arrangeHappyPath();
				db.on("select", subscriptionTable).mockResolvedValue([buildSubscriptionRow()]);
				beliarge.cleanPreviousSub.mockResolvedValue(CLEANUP_STATUS_ENUM.UNRESOLVED);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
					ConflictException,
				);
				expectNothingWritten();
			});

			it("should throw BadRequestException without writing anything when the PENDING subscription turns out to be paid", async () => {
				arrangeHappyPath();
				db.on("select", subscriptionTable).mockResolvedValue([buildSubscriptionRow()]);
				beliarge.cleanPreviousSub.mockResolvedValue(CLEANUP_STATUS_ENUM.PAID);

				const act = service.createSubscription(buildUser(), buildPayload());

				await expect(act).rejects.toThrow(BadRequestException);
				await expect(act).rejects.toThrow("Subscription Already paid");
				expectNothingWritten();
			});

			it("should subscribe again when the cleanup removed the PENDING subscription", async () => {
				arrangeHappyPath();
				db.on("select", subscriptionTable).mockResolvedValue([buildSubscriptionRow()]);
				beliarge.cleanPreviousSub.mockResolvedValue(CLEANUP_STATUS_ENUM.CLEANED);

				await expect(
					service.createSubscription(buildUser(), buildPayload()),
				).resolves.toBeDefined();
				expect(db.ran("insert", subscriptionTable)).toHaveLength(1);
			});

			it("should reject without writing anything when the cleanup fails", async () => {
				arrangeHappyPath();
				db.on("select", subscriptionTable).mockResolvedValue([buildSubscriptionRow()]);
				beliarge.cleanPreviousSub.mockRejectedValue(new Error("asaas unavailable"));

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
					"asaas unavailable",
				);
				expectNothingWritten();
			});

			it.each([
				["on the error", uniqueViolation("one_live_subscription_per_user")],
				[
					"on the cause of the error",
					new Error("Failed query", { cause: uniqueViolation("one_live_subscription_per_user") }),
				],
			])(
				"should throw ConflictException when the insert hits the live subscription index %s",
				async (_label, failure) => {
					arrangeHappyPath();
					db.on("insert", subscriptionTable).mockRejectedValue(failure);

					await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
						ConflictException,
					);
					expectNothingWritten();
				},
			);

			it.each([
				["another unique constraint is violated", uniqueViolation("promo_code_redemption_pkey")],
				["a unique violation names no constraint", uniqueViolation()],
			])("should rethrow the original error when %s", async (_label, failure) => {
				arrangeHappyPath();
				db.on("insert", subscriptionTable).mockRejectedValue(failure);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toBe(failure);
			});
		});

		describe("happy path", () => {
			it("should return the subscription with the Asaas ids, the payment url and the prices", async () => {
				arrangeHappyPath();

				const result = await service.createSubscription(buildUser(), buildPayload());

				expect(result).toEqual({
					...buildSubscriptionRow(),
					customerId: "cus_fake_1",
					asaasSubscriptionId: "sub_fake_1",
					paymentMethod: "PIX",
					paymentUrl: "https://sandbox.asaas.example/i/fake_1",
					originalPrice: 2990,
					discountedPrice: null,
					discountedCycles: null,
				});
			});

			it("should create the Asaas customer from the body and the stored user, then the Asaas subscription", async () => {
				arrangeHappyPath();
				db.on("select", userTable).mockResolvedValue([buildUser({ email: "stored@example.com" })]);

				await service.createSubscription(
					buildUser({ email: "session@example.com" }),
					buildPayload({ fullName: "Fake Full Name", cpf: "529.982.247-25", paymentMethod: "PIX" }),
				);

				expect(payment.createCustomer).toHaveBeenCalledWith({
					name: "Fake Full Name",
					cpfCnpj: "529.982.247-25",
					email: "stored@example.com",
					externalReference: USER_ID,
				});
				expect(payment.createSubscription).toHaveBeenCalledWith({
					customer: "cus_fake_1",
					billingType: "PIX",
					value: 29.9,
					nextDueDate: "2026-11-13",
					cycle: "MONTHLY",
					description: "Pro",
					externalReference: SUBSCRIPTION_ID,
				});
			});

			it("should store the customer id and the Asaas subscription id on the local row", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				const [customerUpdate, subscriptionUpdate, ...others] = db.ran("update", subscriptionTable);
				expect(customerUpdate?.set).toEqual({ customerId: "cus_fake_1" });
				expect(whereParams(customerUpdate)).toEqual([SUBSCRIPTION_ID]);
				expect(subscriptionUpdate?.set).toEqual({ asaasSubscriptionId: "sub_fake_1" });
				expect(whereParams(subscriptionUpdate)).toEqual([SUBSCRIPTION_ID]);
				expect(others).toHaveLength(0);
			});

			it("should call Asaas only after the transaction has finished", async () => {
				arrangeHappyPath();
				let transactionOpen = false;
				const runTransaction = db.transaction.getMockImplementation();
				db.transaction.mockImplementation(async (callback) => {
					transactionOpen = true;
					try {
						return await runTransaction?.(callback);
					} finally {
						transactionOpen = false;
					}
				});
				const openDuringCall: boolean[] = [];
				payment.createCustomer.mockImplementation(async () => {
					openDuringCall.push(transactionOpen);
					return buildAsaasCustomer();
				});
				payment.createSubscription.mockImplementation(async () => {
					openDuringCall.push(transactionOpen);
					return buildAsaasSubscription();
				});

				await service.createSubscription(buildUser(), buildPayload());

				// A slow Asaas must not hold the promo row lock or a connection.
				expect(openDuringCall).toEqual([false, false]);
			});

			it("should use the UTC date as due date when it is late in the Brazilian evening", async () => {
				arrangeHappyPath();
				// 23:30 on Nov 13 in Sao Paulo (UTC-3) is already Nov 14 in UTC.
				vi.setSystemTime(new Date("2026-11-14T02:30:00.000Z"));

				await service.createSubscription(buildUser(), buildPayload());

				expect(payment.createSubscription).toHaveBeenCalledWith(
					expect.objectContaining({ nextDueDate: "2026-11-14" }),
				);
			});

			it("should reuse the customer id of a previous subscription when there is one", async () => {
				arrangeHappyPath();
				db.on("select", subscriptionTable)
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([{ customerId: "cus_existing" }]);

				const result = await service.createSubscription(buildUser(), buildPayload());

				expect(payment.createCustomer).not.toHaveBeenCalled();
				expect(payment.createSubscription).toHaveBeenCalledWith(
					expect.objectContaining({ customer: "cus_existing" }),
				);
				expect(result.customerId).toBe("cus_existing");
			});

			it("should store the first charge as a PENDING payment when Asaas lists it", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				expect(payment.listSubscriptionPayments).toHaveBeenCalledWith("sub_fake_1");
				const [insert, ...others] = db.ran("insert", paymentTables);
				expect(insert?.values).toEqual({
					userId: USER_ID,
					subscriptionId: SUBSCRIPTION_ID,
					asaasPaymentId: "pay_fake_1",
					customerId: "cus_fake_1",
					billingType: "PIX",
					dueDate: "2026-11-13",
					status: "PENDING",
					value: 2990,
					paidAt: null,
				});
				expect(others).toHaveLength(0);
			});

			// The PAYMENT_CREATED webhook stores the same charge anyway.
			it("should still return the subscription when storing the first charge fails", async () => {
				arrangeHappyPath();
				db.on("insert", paymentTables).mockRejectedValue(new Error("duplicate key"));

				const result = await service.createSubscription(buildUser(), buildPayload());

				expect(result.asaasSubscriptionId).toBe("sub_fake_1");
				expect(failedMarks()).toHaveLength(0);
			});
		});

		describe("payment url", () => {
			it.each([
				["Asaas lists no payment yet", () => Promise.resolve([])],
				[
					"the first payment has no invoice url",
					() =>
						Promise.resolve([
							{ ...buildAsaasPayment(), invoiceUrl: undefined } as unknown as AsaasPayment,
						]),
				],
				[
					"listing payments fails",
					() => Promise.reject(new ServiceUnavailableException("Payment provider unavailable")),
				],
			])(
				"should return a null payment url and keep the subscription when %s",
				async (_label, listPayments) => {
					arrangeHappyPath();
					payment.listSubscriptionPayments.mockImplementation(listPayments);

					const result = await service.createSubscription(buildUser(), buildPayload());

					expect(result.paymentUrl).toBeNull();
					expect(result.asaasSubscriptionId).toBe("sub_fake_1");
					expect(failedMarks()).toHaveLength(0);
				},
			);
		});

		describe("failures before Asaas has the subscription", () => {
			const databaseFailure = new Error("connection terminated");
			const badGateway = new BadGatewayException("Payment provider error");
			const unavailable = new ServiceUnavailableException("Payment provider unavailable");
			const invalidCpf = new BadRequestException("Invalid CPF");

			it.each([
				{
					label: "Asaas rejects the customer",
					failure: invalidCpf,
					subscriptionCalls: 0,
					arrange: () => payment.createCustomer.mockRejectedValue(invalidCpf),
				},
				{
					label: "Asaas is down on customer creation",
					failure: unavailable,
					subscriptionCalls: 0,
					arrange: () => payment.createCustomer.mockRejectedValue(unavailable),
				},
				{
					label: "the previous customer lookup fails",
					failure: databaseFailure,
					subscriptionCalls: 0,
					arrange: () =>
						db
							.on("select", subscriptionTable)
							.mockResolvedValueOnce([])
							.mockRejectedValueOnce(databaseFailure),
				},
				{
					label: "storing the customer id fails",
					failure: databaseFailure,
					subscriptionCalls: 0,
					arrange: () => db.on("update", subscriptionTable).mockRejectedValueOnce(databaseFailure),
				},
				{
					label: "Asaas answers an error on subscription creation",
					failure: badGateway,
					subscriptionCalls: 1,
					arrange: () => payment.createSubscription.mockRejectedValue(badGateway),
				},
			])(
				"should rethrow, mark the intent FAILED and release its redemption when $label",
				async ({ failure, subscriptionCalls, arrange }) => {
					arrangeHappyPath();
					arrangePromo();
					arrange();

					await expect(
						service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
					).rejects.toBe(failure);

					expectMarkedFailed();
					expect(whereParams(db.ran("delete", promoCodeRedemptions)[0])).toEqual([
						SUBSCRIPTION_ID,
						"PENDING",
					]);
					expect(db.ran("delete", subscriptionTable)).toHaveLength(0);
					expect(payment.createSubscription).toHaveBeenCalledTimes(subscriptionCalls);
				},
			);

			it("should reject, mark the intent FAILED and release its redemption when the Asaas customer has no id", async () => {
				arrangeHappyPath();
				arrangePromo();
				payment.createCustomer.mockResolvedValue({
					...buildAsaasCustomer(),
					id: undefined,
				} as unknown as AsaasCustomer);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow("No customer provided");

				expectMarkedFailed();
				expect(whereParams(db.ran("delete", promoCodeRedemptions)[0])).toEqual([
					SUBSCRIPTION_ID,
					"PENDING",
				]);
				expect(payment.createSubscription).not.toHaveBeenCalled();
			});

			it("should rethrow, mark the intent FAILED and release its redemption when the Asaas subscription has no id", async () => {
				arrangeHappyPath();
				arrangePromo();
				payment.createSubscription.mockResolvedValue({
					...buildAsaasSubscription(),
					id: undefined,
				} as unknown as AsaasSubscription);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow("Asaas failed to create subscription");

				expectMarkedFailed();
				expect(db.ran("delete", promoCodeRedemptions)).toHaveLength(1);
			});

			it("should reject without calling Asaas nor recording a redemption when the insert returns no row", async () => {
				arrangeHappyPath();
				arrangePromo();
				db.on("insert", subscriptionTable).mockResolvedValue([]);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow("Failed to save subscription Intent");

				expectNothingWritten();
			});
		});

		// A timeout or a lost id does not mean Asaas has nothing: it may bill the
		// subscription, so the intent stays PENDING for the crons to link or end.
		describe("failures after Asaas may have the subscription", () => {
			let errorLog: MockInstance<Logger["error"]>;

			beforeEach(() => {
				errorLog = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
				arrangeHappyPath();
				arrangePromo();
			});

			it("should rethrow and leave the intent PENDING with its redemption when Asaas does not answer the subscription creation", async () => {
				const timeout = new ServiceUnavailableException("Payment provider unavailable");
				payment.createSubscription.mockRejectedValue(timeout);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toBe(timeout);

				expect(failedMarks()).toHaveLength(0);
				expect(db.ran("delete", promoCodeRedemptions)).toHaveLength(0);
				expect(db.ran("delete", subscriptionTable)).toHaveLength(0);
				expect(errorLog).toHaveBeenCalledTimes(1);
				expect(String(errorLog.mock.calls[0]?.[0])).toContain(SUBSCRIPTION_ID);
			});

			it("should rethrow and leave the intent PENDING with its redemption when storing the Asaas subscription id fails", async () => {
				const failure = new Error("connection terminated");
				db.on("update", subscriptionTable)
					.mockResolvedValueOnce([]) // stores the customer id
					.mockRejectedValueOnce(failure); // stores the Asaas subscription id

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toBe(failure);

				expect(failedMarks()).toHaveLength(0);
				expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(1);
				expect(db.ran("delete", promoCodeRedemptions)).toHaveLength(0);
				expect(db.ran("delete", subscriptionTable)).toHaveLength(0);
				expect(errorLog).toHaveBeenCalledTimes(1);
				const message = String(errorLog.mock.calls[0]?.[0]);
				expect(message).toContain(SUBSCRIPTION_ID);
				expect(message).toContain("sub_fake_1");
			});
		});

		// The cleanup runs while handling another error, which is the one the caller sees.
		describe("cleanup failures", () => {
			const asaasFailure = new BadGatewayException("Payment provider error");

			beforeEach(() => {
				vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
				arrangeHappyPath();
				arrangePromo();
				payment.createSubscription.mockRejectedValue(asaasFailure);
			});

			it("should rethrow the Asaas error and still release the redemption when marking the intent FAILED fails", async () => {
				db.on("update", subscriptionTable)
					.mockResolvedValueOnce([]) // stores the customer id
					.mockRejectedValueOnce(new Error("connection terminated")); // the FAILED mark

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toBe(asaasFailure);

				expect(whereParams(db.ran("delete", promoCodeRedemptions)[0])).toEqual([
					SUBSCRIPTION_ID,
					"PENDING",
				]);
			});

			it("should rethrow the Asaas error and still mark the intent FAILED when releasing the redemption fails", async () => {
				db.on("delete", promoCodeRedemptions).mockRejectedValue(new Error("connection terminated"));

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toBe(asaasFailure);

				expectMarkedFailed();
			});
		});

		describe("race conditions", () => {
			it("should throw ConflictException on a second request made after the first one finished", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions(db);

				await service.createSubscription(buildUser(), buildPayload());

				const second = service.createSubscription(buildUser(), buildPayload());
				await expect(second).rejects.toThrow(ConflictException);
				await expect(second).rejects.toThrow("Subscription already exists");
				expect(payment.createSubscription).toHaveBeenCalledTimes(1);
			});

			it("should throw ConflictException when the user subscribes to another plan while one is live", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions(db);

				await service.createSubscription(buildUser(), buildPayload());

				await expect(
					service.createSubscription(buildUser(), buildPayload({ planId: PROMO_ID })),
				).rejects.toThrow("User already has a subscription in progress or active");
				expect(payment.createSubscription).toHaveBeenCalledTimes(1);
			});

			it("should let two different users subscribe at the same time", async () => {
				arrangeHappyPath();
				const rows = arrangeStatefulSubscriptions(db);
				arrangeAnyUser(db);

				const results = await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload()),
					service.createSubscription(buildUser({ id: PROMO_ID }), buildPayload()),
				]);

				expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
				expect(rows).toHaveLength(2);
			});

			it("should create a single Asaas subscription when two requests run at the same time", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions(db);

				await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload()),
					service.createSubscription(buildUser(), buildPayload()),
				]);

				expect(payment.createSubscription).toHaveBeenCalledTimes(1);
			});

			it("should answer the losing request with ConflictException when two requests run at the same time", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions(db);

				const results = await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload()),
					service.createSubscription(buildUser(), buildPayload()),
				]);

				const rejected = results.filter((result) => result.status === "rejected");
				expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
				expect(rejected).toHaveLength(1);
				expect(rejected[0]?.reason).toBeInstanceOf(ConflictException);
			});

			it("should keep a single local subscription when two requests run at the same time", async () => {
				arrangeHappyPath();
				const rows = arrangeStatefulSubscriptions(db);

				await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload()),
					service.createSubscription(buildUser(), buildPayload()),
				]);

				// The loser must not run the cleanup and mark the winner's row FAILED.
				expect(rows).toHaveLength(1);
				expect(rows[0]?.asaasSubscriptionId).toBe("sub_fake_1");
				expect(rows[0]?.status).toBe("PENDING");
				expect(failedMarks()).toHaveLength(0);
			});

			it("should create a single Asaas customer when two requests for different plans run at the same time", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions(db);

				await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload()),
					service.createSubscription(buildUser(), buildPayload({ planId: PROMO_ID })),
				]);

				expect(payment.createCustomer).toHaveBeenCalledTimes(1);
			});

			it("should record a single redemption when the same user sends the same code twice at the same time", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions(db);
				const promo = arrangeLockedPromo(db);

				await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				]);

				expect(promo.redeemed).toBe(1);
				expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(1);
			});

			it("should let only one of two simultaneous users take the last redemption", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions(db);
				const promo = arrangeLockedPromo(db, { maxRedemptionsGlobal: 1 });
				arrangeAnyUser(db);

				const results = await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
					service.createSubscription(
						buildUser({ id: PROMO_ID }),
						buildPayload({ discountCode: "FAKE10" }),
					),
				]);

				const rejected = results.filter((result) => result.status === "rejected");
				expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
				expect(rejected[0]?.reason).toBeInstanceOf(BadRequestException);
				expect(promo.redeemed).toBe(1);
			});

			it("should not leave a subscription behind for the user who lost the last redemption", async () => {
				arrangeHappyPath();
				const rows = arrangeStatefulSubscriptions(db);
				arrangeLockedPromo(db, { maxRedemptionsGlobal: 1 });
				arrangeAnyUser(db);

				await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
					service.createSubscription(
						buildUser({ id: PROMO_ID }),
						buildPayload({ discountCode: "FAKE10" }),
					),
				]);

				// The loser's insert was rolled back with its transaction.
				expect(rows).toHaveLength(1);
				expect(db.ran("insert", subscriptionTable)).toHaveLength(1);
				expect(payment.createSubscription).toHaveBeenCalledTimes(1);
			});

			it("should free the redemption for the next user when Asaas fails for the first one", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions(db);
				const promo = arrangeLockedPromo(db, { maxRedemptionsGlobal: 1 });
				arrangeAnyUser(db);
				payment.createSubscription
					.mockRejectedValueOnce(new BadGatewayException("Payment provider error"))
					.mockResolvedValueOnce(buildAsaasSubscription());

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow(BadGatewayException);
				await expect(
					service.createSubscription(
						buildUser({ id: PROMO_ID }),
						buildPayload({ discountCode: "FAKE10" }),
					),
				).resolves.toBeDefined();

				expect(promo.redeemed).toBe(1);
			});

			it("should keep the last redemption reserved while the unpaid intent is inside the window", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions(db);
				arrangeLockedPromo(db, { maxRedemptionsGlobal: 1 });
				arrangeAnyUser(db);
				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				vi.setSystemTime(new Date(NOW.getTime() + PROMO_RESERVATION_MS - 1));

				await expect(
					service.createSubscription(
						buildUser({ id: PROMO_ID }),
						buildPayload({ discountCode: "FAKE10" }),
					),
				).rejects.toThrow("Maximum global request for this code");
			});

			// An unpaid intent only holds its promo slot for PROMO_RESERVATION_MS.
			it("should not let an unpaid intent hold the last redemption forever", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions(db);
				arrangeLockedPromo(db, { maxRedemptionsGlobal: 1 });
				arrangeAnyUser(db);
				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				vi.setSystemTime(new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000));

				await expect(
					service.createSubscription(
						buildUser({ id: PROMO_ID }),
						buildPayload({ discountCode: "FAKE10" }),
					),
				).resolves.toBeDefined();
			});

			// An unpaid intent no longer blocks the user: MrBeliarge cleans it up.
			it("should let the user try again when the previous intent was never paid", async () => {
				arrangeHappyPath();
				const rows = arrangeStatefulSubscriptions(db);
				// What MrBeliargeService does for an unpaid intent: removes it.
				beliarge.cleanPreviousSub.mockImplementation(async (previous) => {
					rows.splice(rows.indexOf(previous), 1);
					return CLEANUP_STATUS_ENUM.CLEANED;
				});
				await service.createSubscription(buildUser(), buildPayload());

				vi.setSystemTime(new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000));

				await expect(
					service.createSubscription(buildUser(), buildPayload()),
				).resolves.toBeDefined();
			});

			// The payment webhook can activate the subscription while this request
			// is still running. If a later step then fails, the subscription the
			// user already paid for must be left alone.
			it("should not touch a subscription that was paid while the request was still running", async () => {
				vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
				arrangeHappyPath();
				let status: SubscriptionRow["status"] = "PENDING";
				payment.createSubscription.mockImplementation(async () => {
					status = "ACTIVE"; // webhook delivered right after Asaas created it
					return buildAsaasSubscription();
				});

				db.on("update", subscriptionTable)
					.mockResolvedValueOnce([])
					.mockRejectedValueOnce(new Error("connection terminated"));

				await service.createSubscription(buildUser(), buildPayload()).catch(() => undefined);

				expect(status).toBe("ACTIVE");
				expect(db.ran("delete", subscriptionTable)).toHaveLength(0);
				expect(failedMarks()).toHaveLength(0);
				vi.restoreAllMocks();
			});
		});
	});

	describe("listPlans", () => {
		it("should return the active plans", async () => {
			const plans = [buildPlan(), buildPlan({ id: PROMO_ID, name: "Free", price: 0 })];
			db.on("select", planTable).mockResolvedValue(plans);

			await expect(service.listPlans()).resolves.toEqual(plans);
		});

		it("should filter by is_active true", async () => {
			await service.listPlans();

			const [query] = db.ran("select", planTable);
			expect(whereParams(query)).toEqual([true]);
		});

		it("should return an empty array when there is no active plan", async () => {
			db.on("select", planTable).mockResolvedValue([]);

			await expect(service.listPlans()).resolves.toEqual([]);
		});

		it("should reject when the query fails", async () => {
			db.on("select", planTable).mockRejectedValue(new Error("connection terminated"));

			await expect(service.listPlans()).rejects.toThrow("connection terminated");
		});

		it("should not call Asaas", async () => {
			await service.listPlans();

			expect(payment.createCustomer).not.toHaveBeenCalled();
			expect(payment.createSubscription).not.toHaveBeenCalled();
			expect(payment.listSubscriptionPayments).not.toHaveBeenCalled();
		});
	});
});
