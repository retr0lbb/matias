import { getDrizzleToken } from "@nestjs/drizzle";
import { Test } from "@nestjs/testing";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { paymentTables } from "../db/schemas/payments.js";
import { subscriptionTable } from "../db/schemas/subscriptions.js";
import { PaymentRecordService, type WebhookCharge } from "./payment-record.service.js";

const NOW = new Date("2026-11-13T12:00:00.000Z");
const USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SUBSCRIPTION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ASAAS_SUBSCRIPTION_ID = "sub_fake_1";
const STORED_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

type PaymentRow = typeof paymentTables.$inferInsert;

interface ConflictTarget {
	target: unknown;
}

interface ConflictUpdate extends ConflictTarget {
	set: { status?: string; paidAt?: SQL };
	setWhere?: SQL;
}

const dialect = new PgDialect();

/** SQL text and bound values of a Drizzle condition. */
const compile = (condition: SQL | undefined) => {
	if (!condition) throw new Error("expected a SQL condition, got undefined");
	return dialect.sqlToQuery(condition);
};

/**
 * Fake Drizzle client with the two chains the service uses:
 * `select().from().where().limit()` resolves with the subscriptions found, and
 * `insert().values().onConflictDo*().returning()` with the rows written.
 */
const createDbMock = () => {
	const selectChain = {
		from: vi.fn<(table: unknown) => unknown>(),
		where: vi.fn<(condition: SQL | undefined) => unknown>(),
		limit: vi.fn<(limit: number) => Promise<unknown[]>>(),
	};
	selectChain.from.mockReturnValue(selectChain);
	selectChain.where.mockReturnValue(selectChain);

	const insertChain = {
		values: vi.fn<(row: PaymentRow) => unknown>(),
		onConflictDoNothing: vi.fn<(config: ConflictTarget) => unknown>(),
		onConflictDoUpdate: vi.fn<(config: ConflictUpdate) => unknown>(),
		returning: vi.fn<(fields: unknown) => Promise<unknown[]>>(),
	};
	insertChain.values.mockReturnValue(insertChain);
	insertChain.onConflictDoNothing.mockReturnValue(insertChain);
	insertChain.onConflictDoUpdate.mockReturnValue(insertChain);

	return {
		select: vi.fn<(fields: unknown) => unknown>(() => selectChain),
		insert: vi.fn<(table: unknown) => unknown>(() => insertChain),
		selectChain,
		insertChain,
	};
};

/** A charge as the webhook hands it over after the body was parsed. */
const buildCharge = (overrides: Partial<WebhookCharge> = {}): WebhookCharge => ({
	id: "pay_fake_1",
	customer: "cus_fake_1",
	subscription: ASAAS_SUBSCRIPTION_ID,
	externalReference: SUBSCRIPTION_ID,
	billingType: "PIX",
	value: 29.9,
	dueDate: "2026-12-13",
	...overrides,
});

describe("PaymentRecordService", () => {
	let service: PaymentRecordService;
	let db: ReturnType<typeof createDbMock>;

	/** The row handed to `insert().values()`. */
	const insertedRow = () => db.insertChain.values.mock.calls[0]?.[0];
	/** The config handed to `onConflictDoUpdate()`. */
	const conflictUpdate = () => db.insertChain.onConflictDoUpdate.mock.calls[0]?.[0];

	beforeEach(async () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);

		db = createDbMock();
		db.selectChain.limit.mockResolvedValue([{ id: SUBSCRIPTION_ID, userId: USER_ID }]);
		db.insertChain.returning.mockResolvedValue([{ id: STORED_ID }]);

		const module = await Test.createTestingModule({
			providers: [PaymentRecordService, { provide: getDrizzleToken(), useValue: db }],
		}).compile();

		service = module.get(PaymentRecordService);
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.useRealTimers();
	});

	describe("recordFromWebhook", () => {
		describe("events", () => {
			it.each([
				["PAYMENT_CREATED", "PENDING", null],
				["PAYMENT_CONFIRMED", "PAID", NOW],
				["PAYMENT_RECEIVED", "PAID", NOW],
				["PAYMENT_OVERDUE", "OVERDUE", null],
				["PAYMENT_REFUNDED", "REFUNDED", null],
				["PAYMENT_CHARGEBACK_REQUESTED", "REFUNDED", null],
				["PAYMENT_DELETED", "FAILED", null],
				["PAYMENT_CREDIT_CARD_CAPTURE_REFUSED", "FAILED", null],
			])("should store the charge of %s as %s", async (event, status, paidAt) => {
				const result = await service.recordFromWebhook(event, buildCharge());

				expect(result).toBe(true);
				expect(db.insert).toHaveBeenCalledWith(paymentTables);
				expect(insertedRow()?.status).toBe(status);
				expect(insertedRow()?.paidAt).toEqual(paidAt);
			});

			it.each(["PAYMENT_UPDATED", "SUBSCRIPTION_CREATED", "payment_created", "", "toString"])(
				"should write nothing when the event is '%s'",
				async (event) => {
					const result = await service.recordFromWebhook(event, buildCharge());

					expect(result).toBe(false);
					expect(db.insert).not.toHaveBeenCalled();
				},
			);
		});

		describe("subscription lookup", () => {
			it("should look the subscription up by the local id when the external reference is ours", async () => {
				await service.recordFromWebhook("PAYMENT_CREATED", buildCharge());

				const condition = compile(db.selectChain.where.mock.calls[0]?.[0]);
				expect(db.selectChain.from).toHaveBeenCalledWith(subscriptionTable);
				expect(condition.sql).toContain('"id"');
				expect(condition.params).toEqual([SUBSCRIPTION_ID]);
			});

			it.each([
				["is missing", null],
				["is not one of our ids", "056984"],
			])(
				"should look the subscription up by the Asaas id when the external reference %s",
				async (_label, externalReference) => {
					await service.recordFromWebhook("PAYMENT_CREATED", buildCharge({ externalReference }));

					const condition = compile(db.selectChain.where.mock.calls[0]?.[0]);
					expect(condition.sql).toContain('"asaas_subscription_id"');
					expect(condition.params).toEqual([ASAAS_SUBSCRIPTION_ID]);
				},
			);

			it("should write nothing when neither id identifies a subscription", async () => {
				const result = await service.recordFromWebhook(
					"PAYMENT_RECEIVED",
					buildCharge({ externalReference: "056984", subscription: null }),
				);

				expect(result).toBe(false);
				expect(db.insert).not.toHaveBeenCalled();
			});

			it("should write nothing when the charge belongs to no local subscription", async () => {
				db.selectChain.limit.mockResolvedValue([]);

				const result = await service.recordFromWebhook("PAYMENT_RECEIVED", buildCharge());

				expect(result).toBe(false);
				expect(db.insert).not.toHaveBeenCalled();
			});

			it("should link the charge to the subscription found and to its user", async () => {
				const otherSubscription = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
				const otherUser = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
				db.selectChain.limit.mockResolvedValue([{ id: otherSubscription, userId: otherUser }]);

				await service.recordFromWebhook(
					"PAYMENT_CREATED",
					buildCharge({ externalReference: null }),
				);

				expect(insertedRow()).toMatchObject({
					subscriptionId: otherSubscription,
					userId: otherUser,
				});
			});

			it("should propagate the error when reading the subscription fails", async () => {
				const failure = new Error("connection terminated");
				db.selectChain.limit.mockRejectedValue(failure);

				await expect(service.recordFromWebhook("PAYMENT_RECEIVED", buildCharge())).rejects.toBe(
					failure,
				);
				expect(db.insert).not.toHaveBeenCalled();
			});
		});

		describe("stored row", () => {
			it("should store every field of a new charge", async () => {
				await service.recordFromWebhook("PAYMENT_CREATED", buildCharge());

				expect(insertedRow()).toEqual({
					userId: USER_ID,
					subscriptionId: SUBSCRIPTION_ID,
					asaasPaymentId: "pay_fake_1",
					customerId: "cus_fake_1",
					billingType: "PIX",
					dueDate: "2026-12-13",
					status: "PENDING",
					value: 2990,
					paidAt: null,
				});
			});

			it.each([
				["BOLETO", "BOLETO"],
				["CREDIT_CARD", "CARTAO_DE_CREDITO"],
			])("should store the Asaas billing type %s as %s", async (billingType, stored) => {
				await service.recordFromWebhook("PAYMENT_CREATED", buildCharge({ billingType }));

				expect(insertedRow()?.billingType).toBe(stored);
			});

			it.each([
				[19.99, 1999],
				[0.01, 1],
			])("should store the value %d BRL as %i cents", async (value, cents) => {
				await service.recordFromWebhook("PAYMENT_CREATED", buildCharge({ value }));

				expect(insertedRow()?.value).toBe(cents);
			});

			it.each([
				["is missing", undefined],
				["is in the Brazilian format", "13/12/2026"],
			])("should store no due date when it %s", async (_label, dueDate) => {
				const result = await service.recordFromWebhook("PAYMENT_CREATED", buildCharge({ dueDate }));

				expect(result).toBe(true);
				expect(insertedRow()?.dueDate).toBeNull();
			});
		});

		describe("charges missing required data", () => {
			it.each<[string, Partial<WebhookCharge>]>([
				["no id", { id: null }],
				["no customer", { customer: null }],
				["no billing type", { billingType: null }],
				["a billing type we do not store", { billingType: "DEBIT_CARD" }],
				["no value", { value: null }],
				["a value that is not a number", { value: Number.NaN }],
				["an infinite value", { value: Number.POSITIVE_INFINITY }],
			])("should write nothing when the charge has %s", async (_label, overrides) => {
				const result = await service.recordFromWebhook("PAYMENT_RECEIVED", buildCharge(overrides));

				expect(result).toBe(false);
				expect(db.insert).not.toHaveBeenCalled();
			});
		});

		describe("new charges", () => {
			it("should never overwrite a charge that is already stored", async () => {
				await service.recordFromWebhook("PAYMENT_CREATED", buildCharge());

				expect(db.insertChain.onConflictDoNothing).toHaveBeenCalledWith({
					target: paymentTables.asaasPaymentId,
				});
				expect(db.insertChain.onConflictDoUpdate).not.toHaveBeenCalled();
			});

			it("should return false when the charge was already stored", async () => {
				db.insertChain.returning.mockResolvedValue([]);

				await expect(service.recordFromWebhook("PAYMENT_CREATED", buildCharge())).resolves.toBe(
					false,
				);
			});
		});

		describe("status changes", () => {
			it.each([
				["PAYMENT_CONFIRMED", "PAID"],
				["PAYMENT_RECEIVED", "PAID"],
				["PAYMENT_OVERDUE", "OVERDUE"],
				["PAYMENT_REFUNDED", "REFUNDED"],
				["PAYMENT_CHARGEBACK_REQUESTED", "REFUNDED"],
				["PAYMENT_DELETED", "FAILED"],
				["PAYMENT_CREDIT_CARD_CAPTURE_REFUSED", "FAILED"],
			])("should move the stored charge to the status of %s", async (event, status) => {
				await service.recordFromWebhook(event, buildCharge());

				expect(conflictUpdate()?.target).toBe(paymentTables.asaasPaymentId);
				expect(conflictUpdate()?.set.status).toBe(status);
				expect(db.insertChain.onConflictDoNothing).not.toHaveBeenCalled();
			});

			it.each([
				["PAYMENT_CONFIRMED", '"status" <> ', ["REFUNDED"]],
				["PAYMENT_RECEIVED", '"status" <> ', ["REFUNDED"]],
				["PAYMENT_OVERDUE", '"status" = ', ["PENDING"]],
				["PAYMENT_DELETED", '"status" in ', ["PENDING", "OVERDUE"]],
				["PAYMENT_CREDIT_CARD_CAPTURE_REFUSED", '"status" in ', ["PENDING", "OVERDUE"]],
			])(
				"should only apply %s to a charge in an allowed status",
				async (event, sqlPart, allowedFrom) => {
					await service.recordFromWebhook(event, buildCharge());

					const guard = compile(conflictUpdate()?.setWhere);
					expect(guard.sql).toContain(sqlPart);
					expect(guard.params).toEqual(allowedFrom);
				},
			);

			it.each(["PAYMENT_REFUNDED", "PAYMENT_CHARGEBACK_REQUESTED"])(
				"should mark the charge as refunded whatever its status on %s",
				async (event) => {
					await service.recordFromWebhook(event, buildCharge());

					expect(conflictUpdate()?.setWhere).toBeUndefined();
				},
			);

			it.each(["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED"])(
				"should keep the first payment time of a stored charge on %s",
				async (event) => {
					await service.recordFromWebhook(event, buildCharge());

					const paidAt = compile(conflictUpdate()?.set.paidAt);
					expect(paidAt.sql).toBe('coalesce("payments"."paid_at", now())');
				},
			);

			it("should not touch the payment time of a stored charge when it is not paid", async () => {
				await service.recordFromWebhook("PAYMENT_OVERDUE", buildCharge());

				expect(conflictUpdate()?.set).toEqual({ status: "OVERDUE" });
			});

			it("should return false when the change would move the charge backwards", async () => {
				db.insertChain.returning.mockResolvedValue([]);

				await expect(service.recordFromWebhook("PAYMENT_OVERDUE", buildCharge())).resolves.toBe(
					false,
				);
			});
		});

		describe("write failures", () => {
			it.each(["PAYMENT_CREATED", "PAYMENT_RECEIVED"])(
				"should propagate the error when writing the charge of %s fails",
				async (event) => {
					const failure = new Error("connection terminated");
					db.insertChain.returning.mockRejectedValue(failure);

					await expect(service.recordFromWebhook(event, buildCharge())).rejects.toBe(failure);
				},
			);
		});
	});
});
