import { Logger, UnauthorizedException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type { MockedFunction } from "vitest";
import { PaymentService } from "../../payment/payment.service.js";
import { SubscriptionLifecycleService } from "../../shared/services/subscription-lifetime.js";
import { PaymentRecordService } from "../payment-record.service.js";
import { SubscriptionService } from "../subscription.service.js";
import { AsaasWebhookController } from "./asaas-webhook.controller.js";

const TOKEN = "fake-webhook-token-0123456789abcdef";
const SUBSCRIPTION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ASAAS_SUBSCRIPTION_ID = "sub_fake_1";

const createPaymentServiceMock = () => ({
	isValidWebhookToken: vi.fn() as unknown as MockedFunction<PaymentService["isValidWebhookToken"]>,
});

const createSubscriptionServiceMock = () => ({
	reactivatePastDue: vi.fn() as unknown as MockedFunction<SubscriptionService["reactivatePastDue"]>,
	markPastDue: vi.fn() as unknown as MockedFunction<SubscriptionService["markPastDue"]>,
});

const createLifecycleMock = () => ({
	activateFromPayment: vi.fn() as unknown as MockedFunction<
		SubscriptionLifecycleService["activateFromPayment"]
	>,
	deactivate: vi.fn() as unknown as MockedFunction<SubscriptionLifecycleService["deactivate"]>,
	endDiscountIfExhausted: vi.fn() as unknown as MockedFunction<
		SubscriptionLifecycleService["endDiscountIfExhausted"]
	>,
});

const createPaymentRecordServiceMock = () => ({
	recordFromWebhook: vi.fn() as unknown as MockedFunction<
		PaymentRecordService["recordFromWebhook"]
	>,
});

/** Request headers as Nest hands them over; no token means the header is absent. */
const headersWith = (token?: string): Record<string, string> => ({
	host: "fake-tunnel.ngrok-free.app",
	"content-type": "application/json",
	...(token === undefined ? {} : { "asaas-access-token": token }),
});

/** A payment event shaped like the ones Asaas sends, with fields we ignore. */
const buildEvent = (event: string, payment: Record<string, unknown> | null = {}) => ({
	id: "evt_fake_1",
	event,
	dateCreated: "2026-11-13 12:00:00",
	account: { id: "acc_fake_1", ownerId: null },
	...(payment
		? {
				payment: {
					object: "payment",
					id: "pay_fake_1",
					customer: "cus_fake_1",
					subscription: ASAAS_SUBSCRIPTION_ID,
					externalReference: SUBSCRIPTION_ID,
					status: "RECEIVED",
					billingType: "PIX",
					value: 29.9,
					dueDate: "2026-11-13",
					...payment,
				},
			}
		: {}),
});

describe("AsaasWebhookController", () => {
	let controller: AsaasWebhookController;
	let paymentService: ReturnType<typeof createPaymentServiceMock>;
	let subscriptionService: ReturnType<typeof createSubscriptionServiceMock>;
	let lifecycle: ReturnType<typeof createLifecycleMock>;
	let paymentRecords: ReturnType<typeof createPaymentRecordServiceMock>;

	beforeEach(async () => {
		paymentService = createPaymentServiceMock();
		subscriptionService = createSubscriptionServiceMock();
		lifecycle = createLifecycleMock();
		paymentService.isValidWebhookToken.mockReturnValue(true);
		lifecycle.activateFromPayment.mockResolvedValue(true);
		subscriptionService.reactivatePastDue.mockResolvedValue(false);
		subscriptionService.markPastDue.mockResolvedValue(true);
		lifecycle.deactivate.mockResolvedValue(true);
		lifecycle.endDiscountIfExhausted.mockResolvedValue(false);
		paymentRecords = createPaymentRecordServiceMock();
		paymentRecords.recordFromWebhook.mockResolvedValue(true);

		const module = await Test.createTestingModule({
			controllers: [AsaasWebhookController],
			providers: [
				{ provide: PaymentService, useValue: paymentService },
				{ provide: SubscriptionService, useValue: subscriptionService },
				{ provide: PaymentRecordService, useValue: paymentRecords },
				{ provide: SubscriptionLifecycleService, useValue: lifecycle },
			],
		}).compile();

		controller = module.get(AsaasWebhookController);

		vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
		vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
	});

	describe("handle", () => {
		const expectNoSubscriptionChange = () => {
			expect(lifecycle.activateFromPayment).not.toHaveBeenCalled();
			expect(subscriptionService.reactivatePastDue).not.toHaveBeenCalled();
			expect(subscriptionService.markPastDue).not.toHaveBeenCalled();
			expect(lifecycle.deactivate).not.toHaveBeenCalled();
		};

		describe("authentication", () => {
			it("should validate the token sent in the asaas-access-token header only", async () => {
				await controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED"));
				expect(paymentService.isValidWebhookToken).toHaveBeenCalledWith(TOKEN);

				paymentService.isValidWebhookToken.mockClear();
				await controller.handle(
					{ authorization: `Bearer ${TOKEN}`, "access-token": TOKEN },
					buildEvent("PAYMENT_RECEIVED"),
				);
				expect(paymentService.isValidWebhookToken).toHaveBeenCalledWith(undefined);
			});

			it("should throw UnauthorizedException and do nothing when the token is invalid", async () => {
				paymentService.isValidWebhookToken.mockReturnValue(false);

				await expect(
					controller.handle(headersWith("wrong-token"), buildEvent("PAYMENT_RECEIVED")),
				).rejects.toThrow(UnauthorizedException);

				expectNoSubscriptionChange();
				expect(paymentRecords.recordFromWebhook).not.toHaveBeenCalled();
				expect(lifecycle.endDiscountIfExhausted).not.toHaveBeenCalled();
			});

			it("should reject an invalid token even when the body is malformed", async () => {
				paymentService.isValidWebhookToken.mockReturnValue(false);

				await expect(controller.handle(headersWith("wrong-token"), null)).rejects.toThrow(
					UnauthorizedException,
				);
			});
		});

		describe("paid events", () => {
			it.each(["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED"])(
				"should activate the subscription referenced by the payment on %s",
				async (event) => {
					const result = await controller.handle(headersWith(TOKEN), buildEvent(event));

					expect(lifecycle.activateFromPayment).toHaveBeenCalledWith(
						SUBSCRIPTION_ID,
						ASAAS_SUBSCRIPTION_ID,
					);
					expect(result).toEqual({ received: true });
				},
			);

			it("should not look for a past due subscription when the payment activated one", async () => {
				await controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED"));

				expect(subscriptionService.reactivatePastDue).not.toHaveBeenCalled();
			});

			it("should reactivate a past due subscription when there was nothing to activate", async () => {
				lifecycle.activateFromPayment.mockResolvedValue(false);
				subscriptionService.reactivatePastDue.mockResolvedValue(true);

				const result = await controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED"));

				expect(subscriptionService.reactivatePastDue).toHaveBeenCalledWith(
					SUBSCRIPTION_ID,
					ASAAS_SUBSCRIPTION_ID,
				);
				expect(result).toEqual({ received: true });
			});

			it("should acknowledge the event when there was nothing to activate or reactivate", async () => {
				lifecycle.activateFromPayment.mockResolvedValue(false);
				subscriptionService.reactivatePastDue.mockResolvedValue(false);

				await expect(
					controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED")),
				).resolves.toEqual({ received: true });
			});

			it.each([
				[
					"the external reference is null",
					{ externalReference: null },
					undefined,
					ASAAS_SUBSCRIPTION_ID,
				],
				["the Asaas subscription id is null", { subscription: null }, SUBSCRIPTION_ID, undefined],
				[
					"the reference is not ours",
					{ externalReference: "056984" },
					"056984",
					ASAAS_SUBSCRIPTION_ID,
				],
			])(
				"should pass the identifiers on as they are when %s",
				async (_label, override, reference, asaasId) => {
					await controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED", override));

					expect(lifecycle.activateFromPayment).toHaveBeenCalledWith(reference, asaasId);
				},
			);

			it("should still activate when a charge field has an unexpected type", async () => {
				await controller.handle(
					headersWith(TOKEN),
					buildEvent("PAYMENT_RECEIVED", { value: "29.90", billingType: 1, brandNewField: {} }),
				);

				expect(lifecycle.activateFromPayment).toHaveBeenCalledWith(
					SUBSCRIPTION_ID,
					ASAAS_SUBSCRIPTION_ID,
				);
			});

			it("should fail the delivery when the activation fails, so Asaas retries it", async () => {
				const failure = new Error("connection terminated");
				lifecycle.activateFromPayment.mockRejectedValue(failure);

				await expect(
					controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED")),
				).rejects.toBe(failure);
			});

			it("should fail the delivery when the reactivation fails, so Asaas retries it", async () => {
				const failure = new Error("connection terminated");
				lifecycle.activateFromPayment.mockResolvedValue(false);
				subscriptionService.reactivatePastDue.mockRejectedValue(failure);

				await expect(
					controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED")),
				).rejects.toBe(failure);
			});

			it("should not mark past due or deactivate anything on a paid event", async () => {
				await controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED"));

				expect(subscriptionService.markPastDue).not.toHaveBeenCalled();
				expect(lifecycle.deactivate).not.toHaveBeenCalled();
			});
		});

		describe("promo discount", () => {
			it.each(["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED"])(
				"should end the exhausted promo discount of the subscription on %s",
				async (event) => {
					lifecycle.endDiscountIfExhausted.mockResolvedValue(true);

					await expect(controller.handle(headersWith(TOKEN), buildEvent(event))).resolves.toEqual({
						received: true,
					});

					expect(lifecycle.endDiscountIfExhausted).toHaveBeenCalledWith(
						SUBSCRIPTION_ID,
						ASAAS_SUBSCRIPTION_ID,
					);
				},
			);

			it("should count the paid charges only after the charge was recorded", async () => {
				await controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED"));

				const recordedAt = paymentRecords.recordFromWebhook.mock.invocationCallOrder[0] ?? 0;
				const endedAt = lifecycle.endDiscountIfExhausted.mock.invocationCallOrder[0] ?? 0;
				expect(endedAt).toBeGreaterThan(recordedAt);
			});

			it.each(["PAYMENT_OVERDUE", "PAYMENT_REFUNDED", "PAYMENT_CREATED"])(
				"should not touch the discount on %s",
				async (event) => {
					await controller.handle(headersWith(TOKEN), buildEvent(event));

					expect(lifecycle.endDiscountIfExhausted).not.toHaveBeenCalled();
				},
			);

			it("should fail the delivery when ending the discount fails, so Asaas retries it", async () => {
				const failure = new Error("asaas unavailable");
				lifecycle.endDiscountIfExhausted.mockRejectedValue(failure);

				await expect(
					controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED")),
				).rejects.toBe(failure);
			});
		});

		describe("past due events", () => {
			it("should mark the subscription as past due on PAYMENT_OVERDUE", async () => {
				const result = await controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_OVERDUE"));

				expect(subscriptionService.markPastDue).toHaveBeenCalledWith(
					SUBSCRIPTION_ID,
					ASAAS_SUBSCRIPTION_ID,
				);
				expect(result).toEqual({ received: true });
				expect(lifecycle.activateFromPayment).not.toHaveBeenCalled();
				expect(lifecycle.deactivate).not.toHaveBeenCalled();
			});

			it("should acknowledge the event when there was no active subscription to mark", async () => {
				subscriptionService.markPastDue.mockResolvedValue(false);

				await expect(
					controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_OVERDUE")),
				).resolves.toEqual({ received: true });
			});

			it("should fail the delivery when marking past due fails, so Asaas retries it", async () => {
				const failure = new Error("connection terminated");
				subscriptionService.markPastDue.mockRejectedValue(failure);

				await expect(
					controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_OVERDUE")),
				).rejects.toBe(failure);
			});
		});

		describe("ended events", () => {
			it.each(["PAYMENT_REFUNDED", "PAYMENT_CHARGEBACK_REQUESTED"])(
				"should deactivate the subscription of the payment on %s",
				async (event) => {
					const result = await controller.handle(headersWith(TOKEN), buildEvent(event));

					expect(lifecycle.deactivate).toHaveBeenCalledWith(
						SUBSCRIPTION_ID,
						ASAAS_SUBSCRIPTION_ID,
						event,
					);
					expect(result).toEqual({ received: true });
					expect(lifecycle.activateFromPayment).not.toHaveBeenCalled();
					expect(subscriptionService.markPastDue).not.toHaveBeenCalled();
				},
			);

			it.each(["SUBSCRIPTION_INACTIVATED", "SUBSCRIPTION_DELETED"])(
				"should deactivate the subscription carried by %s",
				async (event) => {
					const body = {
						...buildEvent(event, null),
						subscription: {
							object: "subscription",
							id: ASAAS_SUBSCRIPTION_ID,
							externalReference: SUBSCRIPTION_ID,
							status: "INACTIVE",
						},
					};

					await controller.handle(headersWith(TOKEN), body);

					expect(lifecycle.deactivate).toHaveBeenCalledWith(
						SUBSCRIPTION_ID,
						ASAAS_SUBSCRIPTION_ID,
						event,
					);
				},
			);

			it("should send the Asaas subscription id when the subscription event has no external reference", async () => {
				const body = {
					...buildEvent("SUBSCRIPTION_DELETED", null),
					subscription: { id: ASAAS_SUBSCRIPTION_ID, externalReference: null },
				};

				await controller.handle(headersWith(TOKEN), body);

				expect(lifecycle.deactivate).toHaveBeenCalledWith(
					null,
					ASAAS_SUBSCRIPTION_ID,
					"SUBSCRIPTION_DELETED",
				);
			});

			it("should acknowledge the event when there was no live subscription to deactivate", async () => {
				lifecycle.deactivate.mockResolvedValue(false);

				await expect(
					controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_REFUNDED")),
				).resolves.toEqual({ received: true });
			});

			it("should fail the delivery when the deactivation fails, so Asaas retries it", async () => {
				const failure = new Error("connection terminated");
				lifecycle.deactivate.mockRejectedValue(failure);

				await expect(
					controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_REFUNDED")),
				).rejects.toBe(failure);
			});
		});

		describe("events that change nothing", () => {
			it.each([
				"PAYMENT_DELETED",
				"PAYMENT_CREDIT_CARD_CAPTURE_REFUSED",
				"PAYMENT_CREATED",
				"PAYMENT_UPDATED",
				"SUBSCRIPTION_CREATED",
				"SUBSCRIPTION_UPDATED",
				"payment_received",
				"PAYMENT_RECEIVED ",
				"",
			])("should acknowledge '%s' without changing the subscription", async (event) => {
				await expect(controller.handle(headersWith(TOKEN), buildEvent(event))).resolves.toEqual({
					received: true,
				});

				expectNoSubscriptionChange();
				expect(lifecycle.endDiscountIfExhausted).not.toHaveBeenCalled();
			});

			it("should acknowledge a paid event that carries no payment", async () => {
				await expect(
					controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED", null)),
				).resolves.toEqual({ received: true });

				expectNoSubscriptionChange();
				expect(lifecycle.endDiscountIfExhausted).not.toHaveBeenCalled();
			});

			it.each([
				["null", null],
				["an empty object", {}],
				["an array", [buildEvent("PAYMENT_RECEIVED")]],
				["an event that is not a string", { event: 123, payment: { id: "pay_fake_1" } }],
				["a payment that is a string", { event: "PAYMENT_RECEIVED", payment: "pay_fake_1" }],
				[
					"an external reference that is a number",
					{ event: "PAYMENT_RECEIVED", payment: { id: "pay_fake_1", externalReference: 56984 } },
				],
			])("should acknowledge and ignore a body that is %s", async (_label, body) => {
				await expect(controller.handle(headersWith(TOKEN), body)).resolves.toEqual({
					received: true,
				});

				expectNoSubscriptionChange();
				expect(paymentRecords.recordFromWebhook).not.toHaveBeenCalled();
				expect(lifecycle.endDiscountIfExhausted).not.toHaveBeenCalled();
			});
		});

		describe("payment records", () => {
			it.each([
				"PAYMENT_CREATED",
				"PAYMENT_RECEIVED",
				"PAYMENT_OVERDUE",
				"PAYMENT_REFUNDED",
				"PAYMENT_DELETED",
			])("should hand the charge of '%s' to the payment records", async (event) => {
				await controller.handle(headersWith(TOKEN), buildEvent(event));

				expect(paymentRecords.recordFromWebhook).toHaveBeenCalledWith(event, {
					id: "pay_fake_1",
					customer: "cus_fake_1",
					subscription: ASAAS_SUBSCRIPTION_ID,
					externalReference: SUBSCRIPTION_ID,
					billingType: "PIX",
					value: 29.9,
					dueDate: "2026-11-13",
				});
			});

			it("should record the charge after the subscription was activated", async () => {
				await controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED"));

				const activatedAt = lifecycle.activateFromPayment.mock.invocationCallOrder[0] ?? 0;
				const recordedAt = paymentRecords.recordFromWebhook.mock.invocationCallOrder[0] ?? 0;
				expect(recordedAt).toBeGreaterThan(activatedAt);
			});

			it("should fail the delivery when recording the charge fails, so Asaas retries it", async () => {
				const failure = new Error("connection terminated");
				paymentRecords.recordFromWebhook.mockRejectedValue(failure);

				await expect(
					controller.handle(headersWith(TOKEN), buildEvent("PAYMENT_RECEIVED")),
				).rejects.toBe(failure);
				expect(lifecycle.endDiscountIfExhausted).not.toHaveBeenCalled();
			});

			it.each(["PAYMENT_RECEIVED", "SUBSCRIPTION_DELETED"])(
				"should record nothing when '%s' carries no payment",
				async (event) => {
					await controller.handle(headersWith(TOKEN), buildEvent(event, null));

					expect(paymentRecords.recordFromWebhook).not.toHaveBeenCalled();
				},
			);
		});
	});
});
