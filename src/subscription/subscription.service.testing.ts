import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Mock, MockedFunction } from "vitest";
import { planTable } from "../db/schemas/plans.js";
import { promoCodeRedemptions } from "../db/schemas/promo-code-redemptions.js";
import { promoCodesTable } from "../db/schemas/promo-codes.js";
import { subscriptionTable } from "../db/schemas/subscriptions.js";
import { type User, userTable } from "../db/schemas/user.js";
import type { AsaasCustomer } from "../payment/dto/asaas-customer.dto.js";
import type { AsaasPayment, AsaasSubscription } from "../payment/dto/asaas-subscription.dto.js";
import type { PaymentService } from "../payment/payment.service.js";
import type { MrBeliargeService } from "../shared/crons/mr_beliarge/beliarge.service.js";
import type { SubscriptionLifecycleService } from "../shared/services/subscription-lifetime.js";
import type { SubscribeDTO } from "./dto/create-subscription.dto.js";
import { matchSubscription } from "./subscription-match.js";

const JAN_1 = new Date("2026-01-01T00:00:00.000Z");
export const NOW = new Date("2026-11-13T12:00:00.000Z");
export const USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const PLAN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const SUBSCRIPTION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
export const PROMO_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

export type PlanRow = typeof planTable.$inferSelect;
export type PromoRow = typeof promoCodesTable.$inferSelect;
export type SubscriptionRow = typeof subscriptionTable.$inferSelect;

type Operation = "select" | "insert" | "update" | "delete";

export interface QueryRecord {
	operation: Operation;
	table: string;
	values?: unknown;
	set?: unknown;
	where?: SQL;
	limit?: number;
	returning: boolean;
	inTransaction: boolean;
	transactionId?: number;
	lock?: string;
}

type QueryHandler = Mock<(query: QueryRecord) => Promise<unknown[]>>;

export const dialect = new PgDialect();

export const whereParams = (query: QueryRecord | undefined): unknown[] =>
	query?.where ? dialect.sqlToQuery(query.where).params : [];

// Epoch ms of the timestamp bound in a WHERE (the reservation cutoff), or -Infinity.
export const reservationCutoffOf = (query: QueryRecord | undefined): number => {
	const param = whereParams(query).find(
		(value) =>
			value instanceof Date || (typeof value === "string" && /^\d{4}-\d{2}-\d{2}[T ]/.test(value)),
	);
	return param === undefined
		? Number.NEGATIVE_INFINITY
		: new Date(param as Date | string).getTime();
};

type ChainMethod = "from" | "values" | "set" | "where" | "limit" | "returning" | "for";
type Chain = PromiseLike<unknown[]> & Record<ChainMethod, (...args: never[]) => Chain>;

interface Client {
	select: Mock<(fields?: unknown) => Chain>;
	insert: Mock<(table: Table) => Chain>;
	update: Mock<(table: Table) => Chain>;
	delete: Mock<(table: Table) => Chain>;
	transaction: Mock<(callback: (tx: Client) => Promise<unknown>) => Promise<unknown>>;
}

/**
 * Fake Drizzle client: chains run when awaited, are recorded in `queries` and
 * resolve with what `on(operation, table)` returns (`[]` by default).
 * A throwing `transaction` drops its writes from `queries` (rollback).
 */
export const createDbMock = () => {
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

	const chainFor = (
		operation: Operation,
		transactionId: number | undefined,
		table?: Table,
	): Chain => {
		const query: QueryRecord = {
			operation,
			table: table ? getTableName(table) : "",
			returning: false,
			inTransaction: transactionId !== undefined,
			transactionId,
		};

		const record =
			<Key extends "values" | "set" | "where" | "limit" | "lock">(key: Key) =>
			(value: QueryRecord[Key]) => {
				query[key] = value;
				return chain;
			};

		const chain: Chain = {
			from(source: Table) {
				query.table = getTableName(source);
				return chain;
			},
			values: record("values"),
			set: record("set"),
			where: record("where"),
			limit: record("limit"),
			returning() {
				query.returning = true;
				return chain;
			},
			for: record("lock"),
			// biome-ignore lint/suspicious/noThenProperty: Drizzle builders are thenables
			// oxlint-disable-next-line unicorn/no-thenable -- Drizzle builders are thenables
			then<Fulfilled = unknown[], Rejected = never>(
				onFulfilled?: ((rows: unknown[]) => Fulfilled | PromiseLike<Fulfilled>) | null,
				onRejected?: ((reason: unknown) => Rejected | PromiseLike<Rejected>) | null,
			) {
				queries.push(query);
				return handlerFor(query.operation, query.table)(query).then(onFulfilled, onRejected);
			},
		};

		return chain;
	};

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
		on: (operation: Operation, table: Table) => handlerFor(operation, getTableName(table)),
		ran: (operation: Operation, table: Table) =>
			queries.filter(
				(query) => query.operation === operation && query.table === getTableName(table),
			),
		onTransactionEnd: (listener: (transactionId: number) => void) => {
			transactionEndListeners.push(listener);
		},
	};
};

export type DbMock = ReturnType<typeof createDbMock>;

const mockFn = <Fn extends (...args: never[]) => unknown>() =>
	vi.fn() as unknown as MockedFunction<Fn>;

export const createPaymentServiceMock = () => ({
	createCustomer: mockFn<PaymentService["createCustomer"]>(),
	createSubscription: mockFn<PaymentService["createSubscription"]>(),
	listSubscriptionPayments: mockFn<PaymentService["listSubscriptionPayments"]>(),
	updateSubscription: mockFn<PaymentService["updateSubscription"]>(),
});
export type PaymentServiceMock = ReturnType<typeof createPaymentServiceMock>;

export const createBeliargeMock = () => ({
	cleanPreviousSub: mockFn<MrBeliargeService["cleanPreviousSub"]>(),
});
export type BeliargeMock = ReturnType<typeof createBeliargeMock>;

export const createLifecycleMock = () => ({
	matchSubscription: vi.fn(matchSubscription) as unknown as MockedFunction<
		SubscriptionLifecycleService["matchSubscription"]
	>,
});

export const buildUser = (overrides: Partial<User> = {}): User => ({
	id: USER_ID,
	name: "Fake User",
	email: "fake.user@example.com",
	emailVerified: true,
	passwordHash: "hashed-password",
	loginProvider: "LOCAL",
	googleSubject: null,
	createdAt: JAN_1,
	cycleAnchorAt: JAN_1,
	...overrides,
});

export const buildPlan = (overrides: Partial<PlanRow> = {}): PlanRow => ({
	id: PLAN_ID,
	slug: "pro",
	name: "Pro",
	description: null,
	price: 2990,
	currency: "BRL",
	billing_interval: "MONTHLY",
	is_active: true,
	limits: null,
	createdAt: JAN_1,
	updatedAt: JAN_1,
	...overrides,
});

export const buildPromo = (overrides: Partial<PromoRow> = {}): PromoRow => ({
	id: PROMO_ID,
	code: "FAKE10",
	description: null,
	discountType: "PERCENTAGE",
	durationInCicle: 3,
	discountValue: 10,
	maxRedemptionsGlobal: null,
	maxRedemptionsUser: null,
	startsAt: JAN_1,
	endsAt: new Date("2027-01-01T00:00:00.000Z"),
	isValid: true,
	createdAt: JAN_1,
	...overrides,
});

export const buildSubscriptionRow = (
	overrides: Partial<SubscriptionRow> = {},
): SubscriptionRow => ({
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

export const buildPayload = (overrides: Partial<SubscribeDTO> = {}): SubscribeDTO => ({
	planId: PLAN_ID,
	paymentMethod: "PIX",
	fullName: "Fake User Full Name",
	cpf: "529.982.247-25",
	...overrides,
});

export const buildAsaasCustomer = (overrides: Partial<AsaasCustomer> = {}): AsaasCustomer => ({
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

export const buildAsaasSubscription = (
	overrides: Partial<AsaasSubscription> = {},
): AsaasSubscription => ({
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

export const buildAsaasPayment = (overrides: Partial<AsaasPayment> = {}): AsaasPayment => ({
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

const LIVE_STATUSES: SubscriptionRow["status"][] = ["PENDING", "ACTIVE", "EXPIRED"];

const insertedIn = (db: DbMock, transactionId: number, table: Table) =>
	db.queries.some(
		(query) =>
			query.transactionId === transactionId &&
			query.operation === "insert" &&
			query.table === getTableName(table),
	);

// Stateful subscriptions table enforcing `one_live_subscription_per_user` like Postgres.
export const arrangeStatefulSubscriptions = (db: DbMock) => {
	const rows: SubscriptionRow[] = [];
	const insertedBy = new Map<string, number>();
	db.on("select", subscriptionTable).mockImplementation(async (query) => {
		const params = whereParams(query);
		const ofUser = rows.filter((row) => params.includes(row.user_id));
		return query.limit === 1
			? ofUser.filter((row) => row.customerId !== null)
			: ofUser.filter((row) => params.includes(row.plan_id) && !params.includes(row.status ?? ""));
	});
	db.on("insert", subscriptionTable).mockImplementation(async (query) => {
		const values = query.values as { user_id: string; plan_id: string };
		const live = rows.some(
			(row) => row.user_id === values.user_id && LIVE_STATUSES.includes(row.status),
		);
		if (live) {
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
	db.onTransactionEnd((transactionId) => {
		const committed = insertedIn(db, transactionId, subscriptionTable);
		const index = rows.findIndex((row) => insertedBy.get(row.id) === transactionId);
		if (!committed && index !== -1) rows.splice(index, 1);
	});
	return rows;
};

// Promo tables like Postgres: `for update` waits for the row holder, redemptions count on commit.
export const arrangeLockedPromo = (db: DbMock, overrides: Partial<PromoRow> = {}) => {
	const state = { redeemed: 0 };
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
		const committed = insertedIn(db, transactionId, promoCodeRedemptions);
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

export const arrangeAnyUser = (db: DbMock) => {
	db.on("select", userTable).mockImplementation(async (query) => [
		buildUser({ id: String(whereParams(query)[0]) }),
	]);
};
