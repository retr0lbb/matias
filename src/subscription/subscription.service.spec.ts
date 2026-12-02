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
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Mock, MockedFunction, MockInstance } from "vitest";
import { paymentTables } from "../db/schemas/payments.js";
import { planTable } from "../db/schemas/plans.js";
import { promoCodeRedemptions } from "../db/schemas/promo-code-redemptions.js";
import { promoCodesTable } from "../db/schemas/promo-codes.js";
import { subscriptionTable } from "../db/schemas/subscriptions.js";
import { type User, userTable } from "../db/schemas/user.js";
import type { AsaasCustomer } from "../payment/dto/asaas-customer.dto.js";
import type { AsaasPayment, AsaasSubscription } from "../payment/dto/asaas-subscription.dto.js";
import { PaymentService } from "../payment/payment.service.js";
import {
	CLEANUP_STATUS_ENUM,
	MrBeliargeService,
} from "../shared/crons/mr_beliarge/beliarge.service.js";
import type { SubscribeDTO } from "./dto/create-subscription.dto.js";
import { PROMO_RESERVATION_MS, SubscriptionService } from "./subscription.service.js";

// Tests marked with "GAP:" describe behavior the service should have but does
// not have yet. They are expected to fail until the source is fixed.
// (None are open right now.)

const NOW = new Date("2026-11-13T12:00:00.000Z");
const USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLAN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SUBSCRIPTION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PROMO_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

type PlanRow = typeof planTable.$inferSelect;
type PromoRow = typeof promoCodesTable.$inferSelect;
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

/** Epoch ms of the timestamp bound in a WHERE clause (the reservation cutoff), or -Infinity. */
const reservationCutoffOf = (query: QueryRecord | undefined): number => {
	const param = whereParams(query).find(
		(value) =>
			value instanceof Date || (typeof value === "string" && /^\d{4}-\d{2}-\d{2}[T ]/.test(value)),
	);
	return param === undefined ? Number.NEGATIVE_INFINITY : new Date(param as Date | string).getTime();
};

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
	createCustomer: vi.fn() as unknown as MockedFunction<PaymentService["createCustomer"]>,
	createSubscription: vi.fn() as unknown as MockedFunction<PaymentService["createSubscription"]>,
	listSubscriptionPayments: vi.fn() as unknown as MockedFunction<
		PaymentService["listSubscriptionPayments"]
	>,
	updateSubscription: vi.fn() as unknown as MockedFunction<PaymentService["updateSubscription"]>,
});

type PaymentServiceMock = ReturnType<typeof createPaymentServiceMock>;

const createBeliargeMock = () => ({
	cleanPreviousSub: vi.fn() as unknown as MockedFunction<MrBeliargeService["cleanPreviousSub"]>,
});

type BeliargeMock = ReturnType<typeof createBeliargeMock>;

const buildUser = (overrides: Partial<User> = {}): User => ({
	id: USER_ID,
	name: "Fake User",
	email: "fake.user@example.com",
	emailVerified: true,
	passwordHash: "hashed-password",
	loginProvider: "LOCAL",
	googleSubject: null,
	createdAt: new Date("2026-01-01T00:00:00.000Z"),
	cycleAnchorAt: new Date("2026-01-01T00:00:00.000Z"),
	...overrides,
});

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

const buildPromo = (overrides: Partial<PromoRow> = {}): PromoRow => ({
	id: PROMO_ID,
	code: "FAKE10",
	description: null,
	discountType: "PERCENTAGE",
	durationInCicle: 3,
	discountValue: 10,
	maxRedemptionsGlobal: null,
	maxRedemptionsUser: null,
	startsAt: new Date("2026-01-01T00:00:00.000Z"),
	endsAt: new Date("2027-01-01T00:00:00.000Z"),
	isValid: true,
	createdAt: new Date("2026-01-01T00:00:00.000Z"),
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

const buildPayload = (overrides: Partial<SubscribeDTO> = {}): SubscribeDTO => ({
	planId: PLAN_ID,
	paymentMethod: "PIX",
	fullName: "Fake User Full Name",
	cpf: "529.982.247-25",
	...overrides,
});

const buildAsaasCustomer = (overrides: Partial<AsaasCustomer> = {}): AsaasCustomer => ({
	object: "customer",
	id: "cus_fake_1",
	dateCreated: "2026-11-13",
	name: "Fake User Full Name",
	cpfCnpj: "52998224725",
	personType: "FISICA",
	notificationDisabled: false,
	deleted: false,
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

const buildAsaasPayment = (overrides: Partial<AsaasPayment> = {}): AsaasPayment => ({
	object: "payment",
	id: "pay_fake_1",
	customer: "cus_fake_1",
	subscription: "sub_fake_1",
	externalReference: SUBSCRIPTION_ID,
	status: "PENDING",
	billingType: "PIX",
	value: 29.9,
	dueDate: "2026-11-13",
	invoiceUrl: "https://sandbox.asaas.example/i/fake_1",
	...overrides,
});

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
		describe("user", () => {
			it("should throw UnauthorizedException when the user no longer exists", async () => {
				arrangeHappyPath();
				db.on("select", userTable).mockResolvedValue([]);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
					UnauthorizedException,
				);
				expectNothingWritten();
			});

			it("should look the user up by the id of the authenticated user", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				expect(whereParams(db.ran("select", userTable)[0])).toEqual([USER_ID]);
			});

			it("should reject without writing anything when the user lookup fails", async () => {
				arrangeHappyPath();
				db.on("select", userTable).mockRejectedValue(new Error("connection terminated"));

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
					"connection terminated",
				);
				expectNothingWritten();
			});
		});

		describe("promo code", () => {
			it("should not query promo codes when no discount code is sent", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				expect(db.ran("select", promoCodesTable)).toHaveLength(0);
				expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(0);
			});

			it("should not query promo codes when the discount code is an empty string", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "" }));

				expect(db.ran("select", promoCodesTable)).toHaveLength(0);
			});

			it("should not query promo codes when the discount code is only spaces", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "   " }));

				expect(db.ran("select", promoCodesTable)).toHaveLength(0);
				expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(0);
			});

			it("should throw BadRequestException when the discount code does not exist", async () => {
				arrangeHappyPath();
				db.on("select", promoCodesTable).mockResolvedValue([]);

				const act = service.createSubscription(buildUser(), buildPayload({ discountCode: "NOPE" }));

				await expect(act).rejects.toThrow(BadRequestException);
				await expect(act).rejects.toThrow("Invalid promotional code");
				expectNothingWritten();
			});

			it("should look the promo code up by the code that was sent", async () => {
				arrangeHappyPath();
				arrangePromo();

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				expect(whereParams(db.ran("select", promoCodesTable)[0])).toEqual(["FAKE10"]);
			});

			it.each(["fake10", "  FAKE10  ", " FaKe10"])(
				"should look the promo code up trimmed and in upper case when '%s' is sent",
				async (discountCode) => {
					arrangeHappyPath();
					arrangePromo();

					await service.createSubscription(buildUser(), buildPayload({ discountCode }));

					expect(whereParams(db.ran("select", promoCodesTable)[0])).toEqual(["FAKE10"]);
				},
			);

			it("should lock the promo code row for update inside the transaction", async () => {
				arrangeHappyPath();
				arrangePromo();

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				const [lookup] = db.ran("select", promoCodesTable);
				expect(lookup?.lock).toBe("update");
				expect(lookup?.inTransaction).toBe(true);
			});

			it("should validate and record the code in the transaction that inserts the subscription", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsGlobal: 5, maxRedemptionsUser: 1 });
				db.on("select", promoCodeRedemptions).mockResolvedValue([{ count: 0 }]);

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				const transactional = [
					...db.ran("insert", subscriptionTable),
					...db.ran("select", promoCodesTable),
					...db.ran("select", promoCodeRedemptions),
					...db.ran("insert", promoCodeRedemptions),
				];
				expect(transactional).toHaveLength(5);
				expect(new Set(transactional.map((query) => query.transactionId)).size).toBe(1);
				expect(transactional[0]?.transactionId).toBeDefined();
			});

			it("should roll the subscription insert back when the code is rejected", async () => {
				arrangeHappyPath();
				arrangePromo({ isValid: false });
				const insertSubscription = db.on("insert", subscriptionTable);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow(BadRequestException);

				// It ran inside the transaction, and the transaction was rolled back.
				expect(insertSubscription).toHaveBeenCalledTimes(1);
				expect(db.ran("insert", subscriptionTable)).toHaveLength(0);
				expect(db.ran("update", subscriptionTable)).toHaveLength(0);
			});

			it.each([
				["false", false],
				["null", null],
			])("should throw BadRequestException when the code has isValid %s", async (_l, isValid) => {
				arrangeHappyPath();
				arrangePromo({ isValid });

				const act = service.createSubscription(
					buildUser(),
					buildPayload({ discountCode: "FAKE10" }),
				);

				await expect(act).rejects.toThrow(BadRequestException);
				await expect(act).rejects.toThrow("Discount code is invalid");
				expectNothingWritten();
			});

			it("should throw BadRequestException when the code expired one millisecond ago", async () => {
				arrangeHappyPath();
				arrangePromo({ endsAt: new Date(NOW.getTime() - 1) });

				const act = service.createSubscription(
					buildUser(),
					buildPayload({ discountCode: "FAKE10" }),
				);

				await expect(act).rejects.toThrow(BadRequestException);
				await expect(act).rejects.toThrow("Discount code is expired");
				expectNothingWritten();
			});

			it("should accept the code when it expires exactly now", async () => {
				arrangeHappyPath();
				arrangePromo({ endsAt: new Date(NOW) });

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).resolves.toBeDefined();
			});

			it("should throw BadRequestException when the code has not started yet", async () => {
				arrangeHappyPath();
				arrangePromo({ startsAt: new Date(NOW.getTime() + 60_000) });

				const act = service.createSubscription(
					buildUser(),
					buildPayload({ discountCode: "FAKE10" }),
				);

				await expect(act).rejects.toThrow(BadRequestException);
				await expect(act).rejects.toThrow("Discount code is not active yet");
				expectNothingWritten();
			});

			it("should accept a code that starts exactly now", async () => {
				arrangeHappyPath();
				arrangePromo({ startsAt: new Date(NOW) });

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).resolves.toBeDefined();
			});

			it.each([
				["equals the limit", 5, 5],
				["is above the limit", 6, 5],
				["is zero and the limit is zero", 0, 0],
			])(
				"should throw BadRequestException when the global redemption count %s",
				async (_label, redeemed, limit) => {
					arrangeHappyPath();
					arrangePromo({ maxRedemptionsGlobal: limit });
					db.on("select", promoCodeRedemptions).mockResolvedValue([{ count: redeemed }]);

					const act = service.createSubscription(
						buildUser(),
						buildPayload({ discountCode: "FAKE10" }),
					);

					await expect(act).rejects.toThrow(BadRequestException);
					await expect(act).rejects.toThrow("Maximum global request for this code");
					expectNothingWritten();
				},
			);

			it("should accept the code when the global redemption count is one below the limit", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsGlobal: 5 });
				db.on("select", promoCodeRedemptions).mockResolvedValue([{ count: 4 }]);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).resolves.toBeDefined();
			});

			it("should count APPLIED redemptions and PENDING ones reserved in the last 24 hours for the global limit", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsGlobal: 5 });
				db.on("select", promoCodeRedemptions).mockResolvedValue([{ count: 0 }]);

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				expect(whereParams(db.ran("select", promoCodeRedemptions)[0])).toEqual([
					PROMO_ID,
					"APPLIED",
					"PENDING",
					new Date(NOW.getTime() - PROMO_RESERVATION_MS).toISOString(),
				]);
			});

			it("should not count redemptions when the code has no limits", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsGlobal: null, maxRedemptionsUser: null });

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				expect(db.ran("select", promoCodeRedemptions)).toHaveLength(0);
			});

			it.each([
				["equals the limit", 1, 1],
				["is above the limit", 3, 2],
				["is zero and the limit is zero", 0, 0],
			])(
				"should throw BadRequestException when the user redemption count %s",
				async (_label, redeemed, limit) => {
					arrangeHappyPath();
					arrangePromo({ maxRedemptionsUser: limit });
					db.on("select", promoCodeRedemptions).mockResolvedValue([{ count: redeemed }]);

					const act = service.createSubscription(
						buildUser(),
						buildPayload({ discountCode: "FAKE10" }),
					);

					await expect(act).rejects.toThrow(BadRequestException);
					await expect(act).rejects.toThrow("This account already registered a coupon");
					expectNothingWritten();
				},
			);

			it("should accept the code when the user redemption count is below the limit", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsUser: 2 });
				db.on("select", promoCodeRedemptions).mockResolvedValue([{ count: 1 }]);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).resolves.toBeDefined();
			});

			it("should count the APPLIED redemptions and PENDING ones reserved in the last 24 hours of this user for the user limit", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsUser: 2 });
				db.on("select", promoCodeRedemptions).mockResolvedValue([{ count: 0 }]);

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				expect(whereParams(db.ran("select", promoCodeRedemptions)[0])).toEqual([
					PROMO_ID,
					USER_ID,
					"APPLIED",
					"PENDING",
					new Date(NOW.getTime() - PROMO_RESERVATION_MS).toISOString(),
				]);
			});

			it("should keep counting a PENDING redemption whose created_at is null", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsUser: 2 });
				db.on("select", promoCodeRedemptions).mockResolvedValue([{ count: 0 }]);

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				const [countQuery] = db.ran("select", promoCodeRedemptions);
				expect(countQuery?.where && dialect.sqlToQuery(countQuery.where).sql).toContain(
					'"promo_code_redemption"."created_at" is null',
				);
			});

			it("should check the global limit before the user limit when both are set", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsGlobal: 10, maxRedemptionsUser: 1 });
				db.on("select", promoCodeRedemptions)
					.mockResolvedValueOnce([{ count: 0 }])
					.mockResolvedValueOnce([{ count: 1 }]);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow("This account already registered a coupon");
				expect(db.ran("select", promoCodeRedemptions)).toHaveLength(2);
			});

			it("should record a PENDING redemption linked to the new subscription", async () => {
				arrangeHappyPath();
				arrangePromo({ discountType: "FIXED", discountValue: 500, durationInCicle: 2 });

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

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

			it("should send the full price and a percentage discount to Asaas when a percentage code is applied", async () => {
				arrangeHappyPath();
				arrangePromo({ discountType: "PERCENTAGE", discountValue: 10 });

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				expect(payment.createSubscription).toHaveBeenCalledWith(
					expect.objectContaining({
						value: 29.9,
						discount: { type: "PERCENTAGE", value: 10, dueDateLimitDays: 0 },
					}),
				);
			});

			it("should send a fixed discount to Asaas in BRL when a fixed code is applied", async () => {
				arrangeHappyPath();
				arrangePromo({ discountType: "FIXED", discountValue: 550 });

				await service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }));

				expect(payment.createSubscription).toHaveBeenCalledWith(
					expect.objectContaining({
						value: 29.9,
						discount: { type: "FIXED", value: 5.5, dueDateLimitDays: 0 },
					}),
				);
			});

			it("should not send a discount to Asaas when no discount code is sent", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				expect(payment.createSubscription.mock.calls[0]?.[0]).not.toHaveProperty("discount");
			});

			it("should return the discounted price rounded down to the cent when a percentage code is applied", async () => {
				arrangeHappyPath();
				arrangePromo({ discountType: "PERCENTAGE", discountValue: 33, durationInCicle: 2 });

				const result = await service.createSubscription(
					buildUser(),
					buildPayload({ discountCode: "FAKE10" }),
				);

				// 2990 * 0.67 = 2003.3
				expect(result).toMatchObject({
					originalPrice: 2990,
					discountedPrice: 2003,
					discountedCycles: 2,
				});
			});

			it("should return the price minus the discount when a fixed code is applied", async () => {
				arrangeHappyPath();
				arrangePromo({ discountType: "FIXED", discountValue: 500, durationInCicle: 1 });

				const result = await service.createSubscription(
					buildUser(),
					buildPayload({ discountCode: "FAKE10" }),
				);

				expect(result).toMatchObject({
					originalPrice: 2990,
					discountedPrice: 2490,
					discountedCycles: 1,
				});
			});

			it("should accept a code when the discounted price equals the minimum charge", async () => {
				arrangeHappyPath();
				arrangePromo({ discountType: "FIXED", discountValue: 2490 });

				const result = await service.createSubscription(
					buildUser(),
					buildPayload({ discountCode: "FAKE10" }),
				);

				expect(result).toMatchObject({ discountedPrice: 500 });
			});

			it.each([
				["leaves the price one cent below the minimum charge", "FIXED", 2491],
				["equals the plan price", "FIXED", 2990],
				["is bigger than the plan price", "FIXED", 5000],
				["is 100 percent", "PERCENTAGE", 100],
				["is more than 100 percent", "PERCENTAGE", 150],
				["leaves a percentage price below the minimum charge", "PERCENTAGE", 90],
			] as const)(
				"should throw BadRequestException without writing anything when the discount %s",
				async (_label, discountType, discountValue) => {
					arrangeHappyPath();
					arrangePromo({ discountType, discountValue });

					const act = service.createSubscription(
						buildUser(),
						buildPayload({ discountCode: "FAKE10" }),
					);

					await expect(act).rejects.toThrow(BadRequestException);
					await expect(act).rejects.toThrow("Discount code cannot be applied to this plan");
					expectNothingWritten();
				},
			);

			it.each([
				["has no discount type", { discountType: null }],
				["has a discount value of 0", { discountValue: 0 }],
				["has a negative discount value", { discountValue: -10 }],
			])(
				"should throw BadRequestException without writing anything when the code %s",
				async (_label, overrides) => {
					arrangeHappyPath();
					arrangePromo(overrides);

					const act = service.createSubscription(
						buildUser(),
						buildPayload({ discountCode: "FAKE10" }),
					);

					await expect(act).rejects.toThrow(BadRequestException);
					await expect(act).rejects.toThrow("Discount code is invalid");
					expectNothingWritten();
				},
			);

			it("should reject without writing anything when the promo lookup fails", async () => {
				arrangeHappyPath();
				db.on("select", promoCodesTable).mockRejectedValue(new Error("connection terminated"));

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow("connection terminated");
				expectNothingWritten();
			});

			it("should roll the pending subscription back when recording the redemption fails", async () => {
				arrangeHappyPath();
				arrangePromo();
				db.on("insert", promoCodeRedemptions).mockRejectedValue(new Error("connection terminated"));

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow("connection terminated");

				expectNothingWritten();
			});

			it("should not call Asaas when recording the redemption fails", async () => {
				arrangeHappyPath();
				arrangePromo();
				db.on("insert", promoCodeRedemptions).mockRejectedValue(new Error("connection terminated"));

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow();

				expect(payment.createCustomer).not.toHaveBeenCalled();
				expect(payment.createSubscription).not.toHaveBeenCalled();
			});
		});

		describe("plan", () => {
			it("should throw BadRequestException when the plan does not exist", async () => {
				arrangeHappyPath();
				db.on("select", planTable).mockResolvedValue([]);

				const act = service.createSubscription(buildUser(), buildPayload());

				await expect(act).rejects.toThrow(BadRequestException);
				await expect(act).rejects.toThrow("Cannot subscribe to this plan");
				expectNothingWritten();
			});

			it("should throw BadRequestException when the plan is inactive", async () => {
				arrangeHappyPath();
				db.on("select", planTable).mockResolvedValue([buildPlan({ is_active: false })]);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
					BadRequestException,
				);
				expectNothingWritten();
			});

			// is_active is nullable: a plan listPlans hides (null) cannot be subscribed to either.
			it("should throw BadRequestException when the plan has is_active null", async () => {
				arrangeHappyPath();
				db.on("select", planTable).mockResolvedValue([buildPlan({ is_active: null })]);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
					BadRequestException,
				);
			});

			it("should look the plan up by the planId that was sent", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				expect(whereParams(db.ran("select", planTable)[0])).toEqual([PLAN_ID]);
			});

			it.each([
				["WEEKLY", "WEEKLY"],
				["MONTHLY", "MONTHLY"],
				["MONTLY", "MONTHLY"],
				["monthly", "MONTHLY"],
				["Yearly", "YEARLY"],
				["QUARTERLY", "QUARTERLY"],
				["SEMIANNUALLY", "SEMIANNUALLY"],
			])("should bill the %s interval with the %s cycle", async (billing_interval, cycle) => {
				arrangeHappyPath();
				db.on("select", planTable).mockResolvedValue([buildPlan({ billing_interval })]);

				await service.createSubscription(buildUser(), buildPayload());

				expect(payment.createSubscription).toHaveBeenCalledWith(expect.objectContaining({ cycle }));
			});

			it.each(["DAILY", "", " MONTHLY ", "BIWEEKLY", "month"])(
				"should throw InternalServerErrorException when the plan interval is '%s'",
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
				[1999, 19.99],
				[500, 5],
				[501, 5.01],
				[10000, 100],
			])("should charge %i cents as %d on Asaas", async (price, value) => {
				arrangeHappyPath();
				db.on("select", planTable).mockResolvedValue([buildPlan({ price })]);

				await service.createSubscription(buildUser(), buildPayload());

				expect(payment.createSubscription).toHaveBeenCalledWith(expect.objectContaining({ value }));
			});

			// Asaas refuses a charge below MIN_CHARGE_CENTS (R$ 5,00).
			it.each([0, -100, 499])(
				"should throw BadRequestException without writing anything when the plan price is %i",
				async (price) => {
					arrangeHappyPath();
					db.on("select", planTable).mockResolvedValue([buildPlan({ price })]);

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
		});

		describe("existing subscription", () => {
			it.each(["PENDING", "ACTIVE", "EXPIRED"] as const)(
				"should throw ConflictException when the user already has a %s subscription to the plan",
				async (status) => {
					arrangeHappyPath();
					db.on("select", subscriptionTable).mockResolvedValue([buildSubscriptionRow({ status })]);

					const act = service.createSubscription(buildUser(), buildPayload());

					await expect(act).rejects.toThrow(ConflictException);
					await expect(act).rejects.toThrow("Subscription already exists");
					expectNothingWritten();
				},
			);

			it("should look for a subscription of the same user to the same plan that is neither INACTIVE nor FAILED", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				expect(whereParams(db.ran("select", subscriptionTable)[0])).toEqual([
					PLAN_ID,
					USER_ID,
					"INACTIVE",
					"FAILED",
				]);
			});

			it("should subscribe again when the only subscription to the plan is INACTIVE", async () => {
				arrangeHappyPath();
				const inactive = buildSubscriptionRow({ status: "INACTIVE" });
				// Answers like the database: the check filters INACTIVE rows out.
				db.on("select", subscriptionTable).mockImplementation(async (query) =>
					whereParams(query).includes("INACTIVE") ? [] : [inactive],
				);

				await expect(
					service.createSubscription(buildUser(), buildPayload()),
				).resolves.toBeDefined();
				expect(db.ran("insert", subscriptionTable)).toHaveLength(1);
			});

			it("should not try to clean up when the user has no subscription to the plan", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				expect(beliarge.cleanPreviousSub).not.toHaveBeenCalled();
			});

			it.each(["ACTIVE", "EXPIRED"] as const)(
				"should not try to clean up when the existing subscription is %s",
				async (status) => {
					arrangeHappyPath();
					db.on("select", subscriptionTable).mockResolvedValue([buildSubscriptionRow({ status })]);

					await service.createSubscription(buildUser(), buildPayload()).catch(() => undefined);

					expect(beliarge.cleanPreviousSub).not.toHaveBeenCalled();
				},
			);

			it("should hand the PENDING subscription to the cleanup when the user already has one", async () => {
				arrangeHappyPath();
				const pending = buildSubscriptionRow({ status: "PENDING" });
				db.on("select", subscriptionTable).mockResolvedValue([pending]);

				await service.createSubscription(buildUser(), buildPayload()).catch(() => undefined);

				expect(beliarge.cleanPreviousSub).toHaveBeenCalledExactlyOnceWith(pending);
			});

			it("should subscribe again when the cleanup removed the PENDING subscription", async () => {
				arrangeHappyPath();
				db.on("select", subscriptionTable).mockResolvedValue([buildSubscriptionRow()]);
				beliarge.cleanPreviousSub.mockResolvedValue(CLEANUP_STATUS_ENUM.CLEANED);

				await expect(
					service.createSubscription(buildUser(), buildPayload()),
				).resolves.toBeDefined();
				expect(db.ran("insert", subscriptionTable)).toHaveLength(1);
				expect(payment.createSubscription).toHaveBeenCalledOnce();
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
				[
					"on the error",
					Object.assign(new Error("duplicate key"), {
						code: "23505",
						constraint: "one_live_subscription_per_user",
					}),
				],
				[
					"on the cause of the error",
					new Error("Failed query", {
						cause: Object.assign(new Error("duplicate key"), {
							code: "23505",
							constraint: "one_live_subscription_per_user",
						}),
					}),
				],
			])(
				"should throw ConflictException when the insert hits the unique index with the code %s",
				async (_label, failure) => {
					arrangeHappyPath();
					db.on("insert", subscriptionTable).mockRejectedValue(failure);

					const act = service.createSubscription(buildUser(), buildPayload());

					await expect(act).rejects.toThrow(ConflictException);
					await expect(act).rejects.toThrow(
						"User already has a subscription in progress or active",
					);
					expectNothingWritten();
				},
			);

			it("should not run the cleanup deletes when the insert hits the unique index", async () => {
				arrangeHappyPath();
				db.on("insert", subscriptionTable).mockRejectedValue(
					Object.assign(new Error("duplicate key"), {
						code: "23505",
						constraint: "one_live_subscription_per_user",
					}),
				);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
					ConflictException,
				);

				// Deleting here would remove the subscription of the request that won.
				expect(db.queries.filter((query) => query.operation === "delete")).toHaveLength(0);
			});

			it.each([
				["a foreign key violation", Object.assign(new Error("fk"), { code: "23503" })],
				["a deadlock", Object.assign(new Error("deadlock detected"), { code: "40P01" })],
				["an error without a code", new Error("connection terminated")],
				["a null rejection", null],
			])("should rethrow %s from the transaction untouched", async (_label, failure) => {
				arrangeHappyPath();
				db.on("insert", subscriptionTable).mockRejectedValue(failure);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toBe(failure);
				expect(payment.createCustomer).not.toHaveBeenCalled();
			});

			// Only the one-live-subscription index means "already has a subscription".
			it("should rethrow the original error when another unique constraint is violated", async () => {
				arrangeHappyPath();
				arrangePromo();
				const failure = Object.assign(new Error("duplicate key"), {
					code: "23505",
					constraint: "promo_code_redemption_pkey",
				});
				db.on("insert", promoCodeRedemptions).mockRejectedValue(failure);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toBe(failure);
			});

			it("should rethrow the original error when a unique violation names no constraint", async () => {
				arrangeHappyPath();
				const failure = Object.assign(new Error("duplicate key"), { code: "23505" });
				db.on("insert", subscriptionTable).mockRejectedValue(failure);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toBe(failure);
			});

			it("should not record a redemption when the user is already subscribed", async () => {
				arrangeHappyPath();
				arrangePromo();
				db.on("select", subscriptionTable).mockResolvedValue([buildSubscriptionRow()]);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow(ConflictException);
				expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(0);
			});
		});

		describe("happy path", () => {
			it("should insert the local subscription as PENDING for the user and plan", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				const [insert] = db.ran("insert", subscriptionTable);
				expect(insert?.values).toEqual({ plan_id: PLAN_ID, user_id: USER_ID, status: "PENDING" });
				expect(insert?.returning).toBe(true);
			});

			it("should insert the local subscription inside a single transaction", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				expect(db.transaction).toHaveBeenCalledTimes(1);
				expect(db.ran("insert", subscriptionTable)[0]?.inTransaction).toBe(true);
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

			it("should update the local subscription outside the transaction", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				const updates = db.ran("update", subscriptionTable);
				expect(updates).toHaveLength(2);
				expect(updates.every((query) => !query.inTransaction)).toBe(true);
			});

			it("should create the Asaas customer from the body and the stored user", async () => {
				arrangeHappyPath();
				db.on("select", userTable).mockResolvedValue([buildUser({ email: "stored@example.com" })]);

				await service.createSubscription(
					buildUser({ email: "session@example.com" }),
					buildPayload({ fullName: "Fake Full Name", cpf: "529.982.247-25" }),
				);

				expect(payment.createCustomer).toHaveBeenCalledTimes(1);
				expect(payment.createCustomer).toHaveBeenCalledWith({
					name: "Fake Full Name",
					cpfCnpj: "529.982.247-25",
					email: "stored@example.com",
					externalReference: USER_ID,
				});
			});

			it("should store the Asaas customer id on the local subscription", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				const [update] = db.ran("update", subscriptionTable);
				expect(update?.set).toEqual({ customerId: "cus_fake_1" });
				expect(whereParams(update)).toEqual([SUBSCRIPTION_ID]);
			});

			it("should create the Asaas subscription for the customer with today's due date", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload({ paymentMethod: "PIX" }));

				expect(payment.createSubscription).toHaveBeenCalledTimes(1);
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

			it.each(["CREDIT_CARD", "PIX"] as const)(
				"should bill with %s when it is the chosen payment method",
				async (paymentMethod) => {
					arrangeHappyPath();

					const result = await service.createSubscription(
						buildUser(),
						buildPayload({ paymentMethod }),
					);

					expect(payment.createSubscription).toHaveBeenCalledWith(
						expect.objectContaining({ billingType: paymentMethod }),
					);
					expect(result.paymentMethod).toBe(paymentMethod);
				},
			);

			it("should store the Asaas subscription id on the local subscription", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				const [, update] = db.ran("update", subscriptionTable);
				expect(update?.set).toEqual({ asaasSubscriptionId: "sub_fake_1" });
				expect(whereParams(update)).toEqual([SUBSCRIPTION_ID]);
			});

			it("should return the subscription with the Asaas ids and the payment url", async () => {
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

			it("should read the payment url from the payments of the new Asaas subscription", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				expect(payment.listSubscriptionPayments).toHaveBeenCalledWith("sub_fake_1");
			});

			it("should use the first payment when Asaas lists more than one", async () => {
				arrangeHappyPath();
				payment.listSubscriptionPayments.mockResolvedValue([
					buildAsaasPayment({ invoiceUrl: "https://sandbox.asaas.example/i/first" }),
					buildAsaasPayment({ invoiceUrl: "https://sandbox.asaas.example/i/second" }),
				]);

				const result = await service.createSubscription(buildUser(), buildPayload());

				expect(result.paymentUrl).toBe("https://sandbox.asaas.example/i/first");
			});

			it("should not mark the intent FAILED nor release the redemption when the flow succeeds", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				expect(failedMarks()).toHaveLength(0);
				expect(db.ran("delete", subscriptionTable)).toHaveLength(0);
				expect(db.ran("delete", promoCodeRedemptions)).toHaveLength(0);
			});

			it("should write the local intent before calling Asaas and keep the documented order", async () => {
				arrangeHappyPath();
				const steps: string[] = [];
				db.on("insert", subscriptionTable).mockImplementation(async () => {
					steps.push("insert local subscription");
					return [buildSubscriptionRow()];
				});
				db.on("update", subscriptionTable).mockImplementation(async (query) => {
					steps.push(`update local ${Object.keys(query.set as object).join(",")}`);
					return [];
				});
				payment.createCustomer.mockImplementation(async () => {
					steps.push("asaas customer");
					return buildAsaasCustomer();
				});
				payment.createSubscription.mockImplementation(async () => {
					steps.push("asaas subscription");
					return buildAsaasSubscription();
				});

				await service.createSubscription(buildUser(), buildPayload());

				expect(steps).toEqual([
					"insert local subscription",
					"asaas customer",
					"update local customerId",
					"asaas subscription",
					"update local asaasSubscriptionId",
				]);
			});

			it("should use the UTC date as due date late in the Brazilian evening", async () => {
				arrangeHappyPath();
				// 22:30 on Nov 13 in Sao Paulo (UTC-3) is already Nov 14 in UTC.
				vi.setSystemTime(new Date("2026-11-14T01:30:00.000Z"));

				await service.createSubscription(buildUser(), buildPayload());

				expect(payment.createSubscription).toHaveBeenCalledWith(
					expect.objectContaining({ nextDueDate: "2026-11-14" }),
				);
			});
		});

		describe("Asaas customer reuse", () => {
			it("should reuse the customer id of a previous subscription instead of creating one", async () => {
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

			it("should look for a previous customer id among the subscriptions of the user", async () => {
				arrangeHappyPath();

				await service.createSubscription(buildUser(), buildPayload());

				const [, lookup] = db.ran("select", subscriptionTable);
				expect(whereParams(lookup)).toEqual([USER_ID]);
				expect(lookup?.limit).toBe(1);
			});

			it.each([
				["has a null customer id", [{ customerId: null }]],
				["has an empty customer id", [{ customerId: "" }]],
				["is missing", []],
			])("should create a customer when the previous subscription %s", async (_label, rows) => {
				arrangeHappyPath();
				db.on("select", subscriptionTable).mockResolvedValueOnce([]).mockResolvedValueOnce(rows);

				await service.createSubscription(buildUser(), buildPayload());

				expect(payment.createCustomer).toHaveBeenCalledTimes(1);
			});
		});

		describe("payment url", () => {
			it("should return a null payment url when Asaas lists no payment yet", async () => {
				arrangeHappyPath();
				payment.listSubscriptionPayments.mockResolvedValue([]);

				const result = await service.createSubscription(buildUser(), buildPayload());

				expect(result.paymentUrl).toBeNull();
			});

			it("should return a null payment url when the first payment has no invoice url", async () => {
				arrangeHappyPath();
				payment.listSubscriptionPayments.mockResolvedValue([
					{ ...buildAsaasPayment(), invoiceUrl: undefined } as unknown as AsaasPayment,
				]);

				const result = await service.createSubscription(buildUser(), buildPayload());

				expect(result.paymentUrl).toBeNull();
			});

			it("should keep the subscription and return a null payment url when listing payments fails", async () => {
				arrangeHappyPath();
				payment.listSubscriptionPayments.mockRejectedValue(
					new ServiceUnavailableException("Payment provider unavailable"),
				);

				const result = await service.createSubscription(buildUser(), buildPayload());

				expect(result.paymentUrl).toBeNull();
				expect(result.asaasSubscriptionId).toBe("sub_fake_1");
				expect(failedMarks()).toHaveLength(0);
				expect(db.ran("delete", promoCodeRedemptions)).toHaveLength(0);
			});
		});

		describe("Asaas failures", () => {
			it.each([
				["rejects the CPF", new BadRequestException("Invalid CPF")],
				["is down", new ServiceUnavailableException("Payment provider unavailable")],
				["answers an error", new BadGatewayException("Payment provider error")],
			])(
				"should mark the local intent FAILED and rethrow when Asaas %s on customer creation",
				async (_l, failure) => {
					arrangeHappyPath();
					arrangePromo();
					payment.createCustomer.mockRejectedValue(failure);

					await expect(
						service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
					).rejects.toBe(failure);

					expectMarkedFailed();
					expect(whereParams(db.ran("delete", promoCodeRedemptions)[0])).toEqual([
						SUBSCRIPTION_ID,
						"PENDING",
					]);
					expect(db.ran("delete", subscriptionTable)).toHaveLength(0);
					expect(payment.createSubscription).not.toHaveBeenCalled();
				},
			);

			it("should mark the intent FAILED before releasing its redemption", async () => {
				arrangeHappyPath();
				payment.createCustomer.mockRejectedValue(new BadRequestException("Invalid CPF"));

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow();

				const cleanup = db.queries.filter(
					(query) => query.operation === "update" || query.operation === "delete",
				);
				expect(cleanup.map((query) => `${query.operation} ${query.table}`)).toEqual([
					`update ${getTableName(subscriptionTable)}`,
					`delete ${getTableName(promoCodeRedemptions)}`,
				]);
			});

			it("should not store a customer id when customer creation fails", async () => {
				arrangeHappyPath();
				payment.createCustomer.mockRejectedValue(new BadRequestException("Invalid CPF"));

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow();

				// The only update is the FAILED mark.
				const updates = db.ran("update", subscriptionTable);
				expect(updates).toHaveLength(1);
				expect(updates[0]?.set).toEqual({ status: "FAILED" });
			});

			it.each([
				["rejects the data", new BadRequestException("Invalid customer")],
				["answers an error", new BadGatewayException("Payment provider error")],
			])(
				"should mark the local intent FAILED and rethrow when Asaas %s on subscription creation",
				async (_l, failure) => {
					arrangeHappyPath();
					payment.createSubscription.mockRejectedValue(failure);

					await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toBe(
						failure,
					);

					expectMarkedFailed();
					expect(db.ran("delete", promoCodeRedemptions)).toHaveLength(1);
					expect(db.ran("delete", subscriptionTable)).toHaveLength(0);
					expect(payment.listSubscriptionPayments).not.toHaveBeenCalled();
				},
			);

			// A timeout does not mean Asaas did not create it: the intent stays
			// PENDING with its redemption, and the crons look it up on Asaas by id.
			describe("when Asaas does not answer the subscription creation", () => {
				const timeout = new ServiceUnavailableException("Payment provider unavailable");
				let errorLog: MockInstance<Logger["error"]>;

				beforeEach(() => {
					errorLog = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
					arrangeHappyPath();
					arrangePromo();
					payment.createSubscription.mockRejectedValue(timeout);
				});

				afterEach(() => {
					vi.restoreAllMocks();
				});

				it("should not mark the local subscription FAILED when Asaas subscription creation times out", async () => {
					await expect(
						service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
					).rejects.toBe(timeout);

					expect(failedMarks()).toHaveLength(0);
					expect(db.ran("delete", subscriptionTable)).toHaveLength(0);
				});

				it("should keep the redemption when Asaas subscription creation times out", async () => {
					await service
						.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }))
						.catch(() => undefined);

					expect(db.ran("delete", promoCodeRedemptions)).toHaveLength(0);
				});

				it("should log the intent left PENDING when Asaas subscription creation times out", async () => {
					await service
						.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }))
						.catch(() => undefined);

					expect(errorLog.mock.calls[0]?.join(" ")).toContain(SUBSCRIPTION_ID);
				});

				it("should still mark the intent FAILED when Asaas is down on customer creation", async () => {
					payment.createCustomer.mockRejectedValue(timeout);

					await service
						.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }))
						.catch(() => undefined);

					expectMarkedFailed();
				});
			});

			// The FAILED intent keeps its customer id, so the retry finds it.
			it("should reuse the Asaas customer on the retry after subscription creation failed", async () => {
				arrangeHappyPath();
				const stored: { customerId: string | null }[] = [];
				db.on("update", subscriptionTable).mockImplementation(async (query) => {
					const set = query.set as { customerId?: string };
					if (set.customerId) stored.push({ customerId: set.customerId });
					return [];
				});
				db.on("select", subscriptionTable).mockImplementation(async (query) =>
					query.limit === 1 ? [...stored] : [],
				);
				payment.createSubscription
					.mockRejectedValueOnce(new BadGatewayException("Payment provider error"))
					.mockResolvedValueOnce(buildAsaasSubscription());

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow();
				await service.createSubscription(buildUser(), buildPayload());

				expect(payment.createCustomer).toHaveBeenCalledTimes(1);
			});
		});

		describe("database failures", () => {
			it("should mark the intent as FAILED when the previous customer lookup fails", async () => {
				arrangeHappyPath();
				const failure = new Error("connection terminated");
				db.on("select", subscriptionTable).mockResolvedValueOnce([]).mockRejectedValueOnce(failure);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toBe(failure);

				// the intent is kept, only its status changes
				expect(db.ran("delete", subscriptionTable)).toHaveLength(0);

				const [update] = db.ran("update", subscriptionTable);
				expect(update?.set).toEqual({ status: "FAILED" });
				expect(whereParams(update)).toEqual([SUBSCRIPTION_ID, "PENDING"]);

				// the reserved promo code is released
				const [redemptionDelete] = db.ran("delete", promoCodeRedemptions);
				expect(whereParams(redemptionDelete)).toEqual([SUBSCRIPTION_ID, "PENDING"]);

				expect(payment.createCustomer).not.toHaveBeenCalled();
			});

			it("should reject without writing anything when the plan lookup fails", async () => {
				arrangeHappyPath();
				db.on("select", planTable).mockRejectedValue(new Error("connection terminated"));

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
					"connection terminated",
				);
				expectNothingWritten();
			});

			it("should reject without writing anything when the existing subscription check fails", async () => {
				arrangeHappyPath();
				db.on("select", subscriptionTable).mockRejectedValue(new Error("connection terminated"));

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow(
					"connection terminated",
				);
				expectNothingWritten();
			});

			it("should not create the Asaas subscription when storing the customer id fails", async () => {
				arrangeHappyPath();
				const failure = new Error("connection terminated");
				db.on("update", subscriptionTable).mockRejectedValueOnce(failure);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toBe(failure);

				expect(payment.createSubscription).not.toHaveBeenCalled();
				expectMarkedFailed();
			});

			// The orphan: Asaas already created the subscription (and will bill it),
			// then saving its id fails. The row stays PENDING for CountOlaf, which
			// finds it on Asaas by its externalReference and links it.
			describe("when storing the Asaas subscription id fails", () => {
				const failure = new Error("connection terminated");

				const arrangeOrphan = () => {
					arrangeHappyPath();
					db.on("update", subscriptionTable)
						.mockResolvedValueOnce([]) // stores the customer id
						.mockRejectedValueOnce(failure); // stores the Asaas subscription id
				};

				beforeEach(() => {
					vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
				});

				afterEach(() => {
					vi.restoreAllMocks();
				});

				it("should not mark the local subscription FAILED when storing the Asaas subscription id fails", async () => {
					arrangeOrphan();

					await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toBe(
						failure,
					);

					expect(payment.createSubscription).toHaveBeenCalledTimes(1);
					expect(failedMarks()).toHaveLength(0);
					expect(db.ran("delete", subscriptionTable)).toHaveLength(0);
				});

				it("should keep the redemption when storing the Asaas subscription id fails", async () => {
					arrangeOrphan();
					arrangePromo();

					await expect(
						service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
					).rejects.toBe(failure);

					expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(1);
					expect(db.ran("delete", promoCodeRedemptions)).toHaveLength(0);
				});

				it("should log the orphan with both ids when storing the Asaas subscription id fails", async () => {
					const errorLog = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
					arrangeOrphan();

					await service.createSubscription(buildUser(), buildPayload()).catch(() => undefined);

					const message = errorLog.mock.calls[0]?.join(" ");
					expect(message).toContain(SUBSCRIPTION_ID);
					expect(message).toContain("sub_fake_1");
				});
			});

			// When the cleanup itself fails, the Asaas error is still the one the
			// user sees; the cleanup failure is only logged.
			it("should rethrow the Asaas error when deleting the redemption fails during cleanup", async () => {
				vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
				arrangeHappyPath();
				const asaasFailure = new BadRequestException("Invalid CPF");
				payment.createCustomer.mockRejectedValue(asaasFailure);
				db.on("delete", promoCodeRedemptions).mockRejectedValue(new Error("connection terminated"));

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toBe(
					asaasFailure,
				);
			});

			it("should still mark the subscription FAILED when releasing the redemption fails", async () => {
				vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
				arrangeHappyPath();
				payment.createCustomer.mockRejectedValue(new BadRequestException("Invalid CPF"));
				db.on("delete", promoCodeRedemptions).mockRejectedValue(new Error("connection terminated"));

				// the original error must win over the cleanup failure
				await expect(
					service.createSubscription(buildUser(), buildPayload()),
				).rejects.toBeInstanceOf(BadRequestException);

				expect(db.ran("delete", subscriptionTable)).toHaveLength(0);
				const [update] = db.ran("update", subscriptionTable);
				expect(update?.set).toEqual({ status: "FAILED" });
			});

			describe("when marking the subscription FAILED fails during cleanup", () => {
				const asaasFailure = new BadGatewayException("Payment provider error");
				let errorLog: MockInstance<Logger["error"]>;

				beforeEach(() => {
					errorLog = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
					arrangeHappyPath();
					arrangePromo();
					payment.createSubscription.mockRejectedValue(asaasFailure);
					db.on("update", subscriptionTable)
						.mockResolvedValueOnce([]) // stores the customer id
						.mockRejectedValueOnce(new Error("connection terminated")); // the FAILED mark
				});

				afterEach(() => {
					vi.restoreAllMocks();
				});

				it("should rethrow the Asaas error when marking the subscription FAILED fails during cleanup", async () => {
					await expect(
						service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
					).rejects.toBe(asaasFailure);
				});

				it("should still release the redemption when marking the subscription FAILED fails", async () => {
					await service
						.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }))
						.catch(() => undefined);

					expect(whereParams(db.ran("delete", promoCodeRedemptions)[0])).toEqual([
						SUBSCRIPTION_ID,
						"PENDING",
					]);
				});

				it("should log the cleanup failure with the subscription id", async () => {
					await service
						.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" }))
						.catch(() => undefined);

					const message = errorLog.mock.calls[0]?.join(" ");
					expect(message).toContain(SUBSCRIPTION_ID);
					expect(message).toContain("connection terminated");
				});
			});
		});

		describe("null objects", () => {
			// An insert that returns no row stops the flow before anything reaches Asaas.
			it("should not create an Asaas customer when the insert returns no row", async () => {
				arrangeHappyPath();
				db.on("insert", subscriptionTable).mockResolvedValue([]);

				await service.createSubscription(buildUser(), buildPayload()).catch(() => undefined);

				expect(payment.createCustomer).not.toHaveBeenCalled();
			});

			it("should roll back instead of recording a redemption when the insert returns no row", async () => {
				arrangeHappyPath();
				arrangePromo();
				db.on("insert", subscriptionTable).mockResolvedValue([]);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow();

				expectNothingWritten();
			});

			it("should reject when the insert returns no row", async () => {
				arrangeHappyPath();
				db.on("insert", subscriptionTable).mockResolvedValue([]);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow();
				expect(payment.createSubscription).not.toHaveBeenCalled();
			});

			// A customer without an id is never stored nor billed.
			it.each([
				["has no id", { ...buildAsaasCustomer(), id: undefined }],
				["is null", null],
			])(
				"should not create the Asaas subscription when the Asaas customer %s",
				async (_l, customer) => {
					arrangeHappyPath();
					payment.createCustomer.mockResolvedValue(customer as unknown as AsaasCustomer);

					await service.createSubscription(buildUser(), buildPayload()).catch(() => undefined);

					expect(payment.createSubscription).not.toHaveBeenCalled();
				},
			);

			// A subscription without an id is never stored nor reported as a success.
			it("should reject when the Asaas subscription has no id", async () => {
				arrangeHappyPath();
				payment.createSubscription.mockResolvedValue({
					...buildAsaasSubscription(),
					id: undefined,
				} as unknown as AsaasSubscription);

				await expect(service.createSubscription(buildUser(), buildPayload())).rejects.toThrow();
			});

			it("should reject when the redemption count query returns no row", async () => {
				arrangeHappyPath();
				arrangePromo({ maxRedemptionsGlobal: 5 });
				db.on("select", promoCodeRedemptions).mockResolvedValue([]);

				await expect(
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				).rejects.toThrow();
				expectNothingWritten();
			});
		});

		describe("race conditions", () => {
			const LIVE_STATUSES: SubscriptionRow["status"][] = ["PENDING", "ACTIVE", "EXPIRED"];

			/**
			 * Makes the fake subscriptions table remember its rows and enforce the
			 * `one_live_subscription_per_user` unique index the way Postgres does.
			 */
			const arrangeStatefulSubscriptions = () => {
				const rows: SubscriptionRow[] = [];
				const insertedBy = new Map<string, number>();
				db.on("select", subscriptionTable).mockImplementation(async (query) => {
					const params = whereParams(query);
					const ofUser = rows.filter((row) => params.includes(row.user_id));
					return query.limit === 1
						? ofUser.filter((row) => row.customerId !== null)
						: ofUser.filter(
								(row) => params.includes(row.plan_id) && !params.includes(row.status ?? ""),
							);
				});
				db.on("insert", subscriptionTable).mockImplementation(async (query) => {
					const values = query.values as { user_id: string; plan_id: string };
					const live = rows.some(
						(row) => row.user_id === values.user_id && LIVE_STATUSES.includes(row.status),
					);
					if (live) {
						// Shape of the error Drizzle throws for a pg unique violation.
						throw new Error("Failed query: insert into subscriptions", {
							cause: Object.assign(new Error("duplicate key value"), {
								code: "23505",
								constraint: "one_live_subscription_per_user",
							}),
						});
					}
					const row = buildSubscriptionRow({
						id: `cccccccc-cccc-4ccc-8ccc-00000000000${rows.length}`,
						user_id: values.user_id,
						plan_id: values.plan_id,
					});
					rows.push(row);
					if (query.transactionId !== undefined) insertedBy.set(row.id, query.transactionId);
					return [row];
				});
				db.on("update", subscriptionTable).mockImplementation(async (query) => {
					const row = rows.find((candidate) => whereParams(query).includes(candidate.id));
					if (row) Object.assign(row, query.set);
					return [];
				});
				db.on("delete", subscriptionTable).mockImplementation(async (query) => {
					const index = rows.findIndex((row) => whereParams(query).includes(row.id));
					if (index !== -1) rows.splice(index, 1);
					return [];
				});
				// A rolled back transaction takes its inserted subscription with it.
				db.onTransactionEnd((transactionId) => {
					const committed = db.queries.some(
						(query) =>
							query.transactionId === transactionId &&
							query.operation === "insert" &&
							query.table === getTableName(subscriptionTable),
					);
					const index = rows.findIndex((row) => insertedBy.get(row.id) === transactionId);
					if (!committed && index !== -1) rows.splice(index, 1);
				});
				return rows;
			};

			/**
			 * Makes the fake promo tables behave like Postgres: `select ... for
			 * update` on the code waits until the transaction holding the row ends,
			 * and a redemption only counts once its transaction commits. Like the
			 * real count, a PENDING reservation only counts when it was made after
			 * the cutoff bound in the query (the reservation window).
			 */
			const arrangeLockedPromo = (overrides: Partial<PromoRow> = {}) => {
				const state = { redeemed: 0 };
				// When each committed (PENDING) reservation was made.
				const reservedAt: number[] = [];
				const pendingByTransaction = new Map<number, number>();
				const releaseByTransaction = new Map<number, () => void>();
				let rowLock: Promise<void> = Promise.resolve();

				db.on("select", promoCodesTable).mockImplementation(async (query) => {
					const { transactionId } = query;
					if (query.lock === "update" && transactionId !== undefined) {
						const previous = rowLock;
						rowLock = new Promise<void>((resolve) => {
							releaseByTransaction.set(transactionId, resolve);
						});
						await previous;
					}
					return [buildPromo(overrides)];
				});
				db.on("select", promoCodeRedemptions).mockImplementation(async (query) => {
					const reservedSince = reservationCutoffOf(query);
					const live = reservedAt.filter((time) => time > reservedSince).length;
					return [{ count: live + (pendingByTransaction.get(query.transactionId ?? -1) ?? 0) }];
				});
				db.on("insert", promoCodeRedemptions).mockImplementation(async (query) => {
					if (query.transactionId === undefined) {
						state.redeemed += 1;
						reservedAt.push(Date.now());
					} else {
						pendingByTransaction.set(
							query.transactionId,
							(pendingByTransaction.get(query.transactionId) ?? 0) + 1,
						);
					}
					return [];
				});
				db.on("delete", promoCodeRedemptions).mockImplementation(async () => {
					state.redeemed = Math.max(0, state.redeemed - 1);
					reservedAt.pop();
					return [];
				});
				db.onTransactionEnd((transactionId) => {
					const committed = db.queries.some(
						(query) =>
							query.transactionId === transactionId &&
							query.operation === "insert" &&
							query.table === getTableName(promoCodeRedemptions),
					);
					if (committed) {
						const reserved = pendingByTransaction.get(transactionId) ?? 0;
						state.redeemed += reserved;
						for (let i = 0; i < reserved; i++) reservedAt.push(Date.now());
					}
					pendingByTransaction.delete(transactionId);
					releaseByTransaction.get(transactionId)?.();
				});

				return state;
			};

			const arrangeAnyUser = () => {
				db.on("select", userTable).mockImplementation(async (query) => [
					buildUser({ id: String(whereParams(query)[0]) }),
				]);
			};

			it("should throw ConflictException on a second request made after the first one finished", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions();

				await service.createSubscription(buildUser(), buildPayload());

				const second = service.createSubscription(buildUser(), buildPayload());
				await expect(second).rejects.toThrow(ConflictException);
				await expect(second).rejects.toThrow("Subscription already exists");
				expect(payment.createSubscription).toHaveBeenCalledTimes(1);
			});

			it("should throw ConflictException when the user subscribes to another plan while one is live", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions();

				await service.createSubscription(buildUser(), buildPayload());

				await expect(
					service.createSubscription(buildUser(), buildPayload({ planId: PROMO_ID })),
				).rejects.toThrow("User already has a subscription in progress or active");
				expect(payment.createSubscription).toHaveBeenCalledTimes(1);
			});

			it("should let two different users subscribe at the same time", async () => {
				arrangeHappyPath();
				const rows = arrangeStatefulSubscriptions();
				arrangeAnyUser();

				const results = await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload()),
					service.createSubscription(buildUser({ id: PROMO_ID }), buildPayload()),
				]);

				expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
				expect(rows).toHaveLength(2);
			});

			it("should create a single Asaas subscription when two requests run at the same time", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions();

				await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload()),
					service.createSubscription(buildUser(), buildPayload()),
				]);

				expect(payment.createSubscription).toHaveBeenCalledTimes(1);
			});

			it("should answer the losing request with ConflictException when two requests run at the same time", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions();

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
				const rows = arrangeStatefulSubscriptions();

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
				arrangeStatefulSubscriptions();

				await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload()),
					service.createSubscription(buildUser(), buildPayload({ planId: PROMO_ID })),
				]);

				expect(payment.createCustomer).toHaveBeenCalledTimes(1);
			});

			it("should record a single redemption when the same user sends the same code twice at the same time", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions();
				const promo = arrangeLockedPromo();

				await Promise.allSettled([
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
					service.createSubscription(buildUser(), buildPayload({ discountCode: "FAKE10" })),
				]);

				expect(promo.redeemed).toBe(1);
				expect(db.ran("insert", promoCodeRedemptions)).toHaveLength(1);
			});

			it("should let only one of two simultaneous users take the last redemption", async () => {
				arrangeHappyPath();
				arrangeStatefulSubscriptions();
				const promo = arrangeLockedPromo({ maxRedemptionsGlobal: 1 });
				arrangeAnyUser();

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
				const rows = arrangeStatefulSubscriptions();
				arrangeLockedPromo({ maxRedemptionsGlobal: 1 });
				arrangeAnyUser();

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
				arrangeStatefulSubscriptions();
				const promo = arrangeLockedPromo({ maxRedemptionsGlobal: 1 });
				arrangeAnyUser();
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
				arrangeStatefulSubscriptions();
				arrangeLockedPromo({ maxRedemptionsGlobal: 1 });
				arrangeAnyUser();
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
				arrangeStatefulSubscriptions();
				arrangeLockedPromo({ maxRedemptionsGlobal: 1 });
				arrangeAnyUser();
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
				const rows = arrangeStatefulSubscriptions();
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
