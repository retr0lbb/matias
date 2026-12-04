import {
	BadGatewayException,
	BadRequestException,
	Logger,
	ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import type { MockedFunction, MockInstance } from "vitest";
import type { AsaasCustomer, CreateAsaasCustomerInput } from "./dto/asaas-customer.dto.js";
import type {
	AsaasPayment,
	AsaasSubscription,
	CreateAsaasSubscriptionInput,
} from "./dto/asaas-subscription.dto.js";
import { PaymentService } from "./payment.service.js";

const API_KEY = "$aact_hmlg_fake-key-used-only-in-tests";
const WEBHOOK_TOKEN = "fake-webhook-token-0123456789abcdef";
const SANDBOX_URL = "https://api-sandbox.asaas.com/v3";

type Env = Record<string, string | undefined>;

const createConfigMock = (env: Env) => ({
	get: vi.fn((key: string) => env[key]) as unknown as MockedFunction<ConfigService["get"]>,
	getOrThrow: vi.fn((key: string) => {
		const value = env[key];
		if (value === undefined) throw new Error(`Configuration key "${key}" does not exist`);
		return value;
	}) as unknown as MockedFunction<ConfigService["getOrThrow"]>,
});

const buildService = async (env: Env = {}) => {
	const config = createConfigMock({
		ASAAS_API_KEY: API_KEY,
		ASAAS_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
		...env,
	});
	const module = await Test.createTestingModule({
		providers: [PaymentService, { provide: ConfigService, useValue: config }],
	}).compile();

	return { service: module.get(PaymentService), config };
};

const jsonResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const textResponse = (body: string, status = 200) => new Response(body, { status });

const asaasError = (...errors: { code: string; description: string }[]) => ({
	errors,
});

const buildCustomerInput = (
	overrides: Partial<CreateAsaasCustomerInput> = {},
): CreateAsaasCustomerInput => ({
	name: "Fake Person",
	cpfCnpj: "529.982.247-25",
	...overrides,
});

const buildCustomer = (overrides: Partial<AsaasCustomer> = {}): AsaasCustomer => ({
	object: "customer",
	id: "cus_fake_1",
	dateCreated: "2026-11-13",
	name: "Fake Person",
	cpfCnpj: "52998224725",
	personType: "FISICA",
	notificationDisabled: false,
	deleted: false,
	...overrides,
});

const buildSubscriptionInput = (
	overrides: Partial<CreateAsaasSubscriptionInput> = {},
): CreateAsaasSubscriptionInput => ({
	customer: "cus_fake_1",
	billingType: "PIX",
	value: 29.9,
	nextDueDate: "2026-11-13",
	cycle: "MONTHLY",
	description: "Pro",
	externalReference: "11111111-1111-4111-8111-111111111111",
	...overrides,
});

const buildSubscription = (overrides: Partial<AsaasSubscription> = {}): AsaasSubscription => ({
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

const buildPayment = (overrides: Partial<AsaasPayment> = {}): AsaasPayment => ({
	object: "payment",
	id: "pay_fake_1",
	customer: "cus_fake_1",
	subscription: "sub_fake_1",
	externalReference: "11111111-1111-4111-8111-111111111111",
	status: "PENDING",
	billingType: "PIX",
	value: 29.9,
	dueDate: "2026-11-13",
	invoiceUrl: "https://sandbox.asaas.example/i/fake_1",
	...overrides,
});

describe("PaymentService", () => {
	let fetchMock: MockedFunction<typeof fetch>;
	let errorLog: MockInstance<Logger["error"]>;

	const requestOf = (callIndex = 0) => {
		const [url, init] = fetchMock.mock.calls[callIndex] ?? [];
		return {
			url: typeof url === "string" ? url : "",
			init: init ?? {},
			headers: (init?.headers ?? {}) as Record<string, string>,
			body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
		};
	};

	beforeEach(() => {
		fetchMock = vi.fn() as unknown as MockedFunction<typeof fetch>;
		vi.stubGlobal("fetch", fetchMock);
		errorLog = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
		vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	describe("constructor", () => {
		it("should fail to build when ASAAS_API_KEY is not configured", async () => {
			await expect(buildService({ ASAAS_API_KEY: undefined })).rejects.toThrow("ASAAS_API_KEY");
		});

		it.each([
			["ASAAS_API_URL is not set", undefined, `${SANDBOX_URL}/customers`],
			["ASAAS_API_URL is an empty string", "", `${SANDBOX_URL}/customers`],
			[
				"ASAAS_API_URL has no trailing slash",
				"https://api.asaas.com/v3",
				"https://api.asaas.com/v3/customers",
			],
			[
				"ASAAS_API_URL has trailing slashes",
				"https://api.asaas.com/v3///",
				"https://api.asaas.com/v3/customers",
			],
		])("should call the expected URL when %s", async (_label, apiUrl, expectedUrl) => {
			const { service } = await buildService({ ASAAS_API_URL: apiUrl });
			fetchMock.mockResolvedValue(jsonResponse(buildCustomer()));

			await service.createCustomer(buildCustomerInput());

			expect(requestOf().url).toBe(expectedUrl);
		});
	});

	describe("createCustomer", () => {
		it("should POST the customer with only the digits of cpfCnpj and return the created customer", async () => {
			const { service } = await buildService();
			const customer = buildCustomer();
			fetchMock.mockResolvedValue(jsonResponse(customer));
			const input = buildCustomerInput({
				email: "fake.person@example.com",
				mobilePhone: "47999999999",
				externalReference: "user-1",
				notificationDisabled: true,
			});

			const result = await service.createCustomer(input);

			expect(result).toEqual(customer);
			expect(requestOf().url).toBe(`${SANDBOX_URL}/customers`);
			expect(requestOf().init.method).toBe("POST");
			expect(requestOf().body).toEqual({ ...input, cpfCnpj: "52998224725" });
			expect(input.cpfCnpj).toBe("529.982.247-25");
		});

		it("should send the api key, user agent, json headers and a timeout signal", async () => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(jsonResponse(buildCustomer()));

			await service.createCustomer(buildCustomerInput());

			expect(requestOf().headers).toEqual({
				accept: "application/json",
				"content-type": "application/json",
				"User-Agent": "MATIAS/1.0.0",
				access_token: API_KEY,
			});
			expect(requestOf().init.signal).toBeInstanceOf(AbortSignal);
		});

		it.each([
			["a punctuated CNPJ", "11.222.333/0001-81", "11222333000181"],
			["a CPF with spaces", " 529 982 247 25 ", "52998224725"],
		])("should send only the digits of cpfCnpj when given %s", async (_label, input, sent) => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(jsonResponse(buildCustomer()));

			await service.createCustomer(buildCustomerInput({ cpfCnpj: input }));

			expect(requestOf().body).toMatchObject({ cpfCnpj: sent });
		});

		it.each([
			["a network error", new TypeError("fetch failed")],
			["a timeout", new DOMException("The operation timed out", "TimeoutError")],
			["a non-Error rejection", "socket hang up"],
		])("should throw ServiceUnavailableException when fetch fails with %s", async (_l, failure) => {
			const { service } = await buildService();
			fetchMock.mockRejectedValue(failure);

			const act = service.createCustomer(buildCustomerInput());

			await expect(act).rejects.toThrow(ServiceUnavailableException);
			await expect(act).rejects.toThrow("Payment provider unavailable");
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it("should throw BadRequestException joining every Asaas description when Asaas answers 400", async () => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(
				jsonResponse(
					asaasError(
						{ code: "invalid_name", description: "Invalid name" },
						{ code: "invalid_cpfCnpj", description: "Invalid CPF" },
					),
					400,
				),
			);

			const act = service.createCustomer(buildCustomerInput());

			await expect(act).rejects.toThrow(BadRequestException);
			await expect(act).rejects.toThrow("Invalid name; Invalid CPF");
		});

		it.each([
			["has an empty errors array", () => jsonResponse({ errors: [] }, 400)],
			["has errors that is not an array", () => jsonResponse({ errors: "boom" }, 400)],
			["is not JSON", () => textResponse("<html>Bad Request</html>", 400)],
		])("should throw a generic BadRequestException when the 400 body %s", async (_l, response) => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(response());

			const act = service.createCustomer(buildCustomerInput());

			await expect(act).rejects.toThrow(BadRequestException);
			await expect(act).rejects.toThrow("Invalid payment data");
		});

		it.each([401, 404, 429, 500])(
			"should throw BadGatewayException hiding the Asaas description when Asaas answers %i",
			async (status) => {
				const { service } = await buildService();
				fetchMock.mockResolvedValue(
					jsonResponse(
						asaasError({
							code: "invalid_access_token",
							description: "The api key is invalid",
						}),
						status,
					),
				);

				const act = service.createCustomer(buildCustomerInput());

				await expect(act).rejects.toThrow(BadGatewayException);
				await expect(act).rejects.toThrow("Payment provider error");
				await expect(act).rejects.not.toThrow("The api key is invalid");
			},
		);

		it("should throw BadGatewayException when a 5xx body is not JSON", async () => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(textResponse("<html>Bad Gateway</html>", 502));

			await expect(service.createCustomer(buildCustomerInput())).rejects.toThrow(
				new BadGatewayException("Payment provider error"),
			);
		});

		it.each([
			["Asaas answers 401", () => fetchMock.mockResolvedValue(jsonResponse(asaasError(), 401))],
			["the network fails", () => fetchMock.mockRejectedValue(new TypeError("fetch failed"))],
		])("should never write the api key to the logs when %s", async (_label, arrange) => {
			const { service } = await buildService();
			arrange();

			await expect(service.createCustomer(buildCustomerInput())).rejects.toThrow();

			expect(errorLog).toHaveBeenCalled();
			expect(errorLog.mock.calls.flat().join(" ")).not.toContain(API_KEY);
		});

		it.each([
			["a non-JSON body", () => textResponse("<html>OK</html>", 200)],
			["a null body", () => jsonResponse(null)],
			["an empty object", () => jsonResponse({})],
			["a customer with a null id", () => jsonResponse({ ...buildCustomer(), id: null })],
		])("should throw BadGatewayException when Asaas answers 200 with %s", async (_l, response) => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(response());

			const act = service.createCustomer(buildCustomerInput());

			await expect(act).rejects.toThrow(BadGatewayException);
			await expect(act).rejects.toThrow("Payment provider error");
		});
	});

	describe("createSubscription", () => {
		it("should POST the subscription as given and return the created subscription", async () => {
			const { service } = await buildService();
			const subscription = buildSubscription();
			fetchMock.mockResolvedValue(jsonResponse(subscription));
			const input = buildSubscriptionInput();

			const result = await service.createSubscription(input);

			expect(result).toEqual(subscription);
			expect(requestOf().url).toBe(`${SANDBOX_URL}/subscriptions`);
			expect(requestOf().init.method).toBe("POST");
			expect(requestOf().body).toEqual(input);
		});

		it("should throw BadRequestException with the Asaas description when Asaas answers 400", async () => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(
				jsonResponse(
					asaasError({
						code: "invalid_customer",
						description: "Invalid customer",
					}),
					400,
				),
			);

			const act = service.createSubscription(buildSubscriptionInput());

			await expect(act).rejects.toThrow(BadRequestException);
			await expect(act).rejects.toThrow("Invalid customer");
		});

		// A timeout does not mean Asaas did not create the subscription, so it is
		// never retried here: SubscriptionService leaves the intent PENDING for the crons.
		it("should throw ServiceUnavailableException without retrying when Asaas times out", async () => {
			const { service } = await buildService();
			fetchMock.mockRejectedValue(new DOMException("The operation timed out", "TimeoutError"));

			await expect(service.createSubscription(buildSubscriptionInput())).rejects.toThrow(
				ServiceUnavailableException,
			);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it.each([
			["null", null],
			["an empty object", {}],
		])("should throw BadGatewayException when Asaas answers 200 with %s", async (_l, body) => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(jsonResponse(body));

			await expect(service.createSubscription(buildSubscriptionInput())).rejects.toThrow(
				BadGatewayException,
			);
		});
	});

	describe("updateSubscription", () => {
		it("should PUT the changes to the url-encoded subscription id and return the result", async () => {
			const { service } = await buildService();
			const subscription = buildSubscription({ value: 49.9 });
			fetchMock.mockResolvedValue(jsonResponse(subscription));

			const result = await service.updateSubscription("sub/../customers?x=1", {
				updatePendingPayments: true,
			});

			expect(result).toEqual(subscription);
			expect(requestOf().url).toBe(`${SANDBOX_URL}/subscriptions/sub%2F..%2Fcustomers%3Fx%3D1`);
			expect(requestOf().init.method).toBe("PUT");
			expect(requestOf().body).toEqual({ updatePendingPayments: true });
		});

		it("should throw BadGatewayException when Asaas answers 404", async () => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(jsonResponse(asaasError(), 404));

			await expect(
				service.updateSubscription("sub_missing", { updatePendingPayments: true }),
			).rejects.toThrow(BadGatewayException);
		});
	});

	describe("deactivateSubscription", () => {
		it("should PUT status INACTIVE and return the subscription", async () => {
			const { service } = await buildService();
			const subscription = buildSubscription({ status: "INACTIVE" });
			fetchMock.mockResolvedValue(jsonResponse(subscription));

			const result = await service.deactivateSubscription("sub_fake_1");

			expect(result).toEqual(subscription);
			expect(requestOf().url).toBe(`${SANDBOX_URL}/subscriptions/sub_fake_1`);
			expect(requestOf().init.method).toBe("PUT");
			expect(requestOf().body).toEqual({ status: "INACTIVE" });
		});
	});

	describe("findSubscription", () => {
		it("should GET the url-encoded subscription id without a body and return it", async () => {
			const { service } = await buildService();
			const subscription = buildSubscription({ status: "INACTIVE" });
			fetchMock.mockResolvedValue(jsonResponse(subscription));

			const result = await service.findSubscription("sub/../customers?x=1");

			expect(result).toEqual(subscription);
			expect(requestOf().url).toBe(`${SANDBOX_URL}/subscriptions/sub%2F..%2Fcustomers%3Fx%3D1`);
			expect(requestOf().init.method).toBe("GET");
			expect(requestOf().init).not.toHaveProperty("body");
		});

		it("should return null when Asaas answers 404", async () => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(jsonResponse(asaasError(), 404));

			await expect(service.findSubscription("sub_missing")).resolves.toBeNull();
		});

		it("should throw BadGatewayException instead of returning null when a 200 body is not JSON", async () => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(textResponse("<html>OK</html>", 200));

			await expect(service.findSubscription("sub_fake_1")).rejects.toThrow(BadGatewayException);
		});

		it.each([403, 500])(
			"should throw BadGatewayException when Asaas answers %i",
			async (status) => {
				const { service } = await buildService();
				fetchMock.mockResolvedValue(jsonResponse(asaasError(), status));

				await expect(service.findSubscription("sub_fake_1")).rejects.toThrow(BadGatewayException);
			},
		);

		it("should throw ServiceUnavailableException when Asaas does not respond", async () => {
			const { service } = await buildService();
			fetchMock.mockRejectedValue(new TypeError("fetch failed"));

			await expect(service.findSubscription("sub_fake_1")).rejects.toThrow(
				ServiceUnavailableException,
			);
		});
	});

	describe("findSubscriptionByExternalReference", () => {
		const REFERENCE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

		it("should GET the subscriptions filtered by the url-encoded external reference", async () => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(jsonResponse({ data: [] }));

			await service.findSubscriptionByExternalReference("x&status=ACTIVE");

			expect(requestOf().url).toBe(
				`${SANDBOX_URL}/subscriptions?externalReference=x%26status%3DACTIVE`,
			);
			expect(requestOf().init.method).toBe("GET");
			expect(requestOf().init).not.toHaveProperty("body");
		});

		it("should return the first subscription that is not deleted", async () => {
			const { service } = await buildService();
			const live = buildSubscription({ id: "sub_fake_2" });
			fetchMock.mockResolvedValue(
				jsonResponse({ data: [buildSubscription({ deleted: true }), live] }),
			);

			await expect(service.findSubscriptionByExternalReference(REFERENCE)).resolves.toEqual(live);
		});

		it.each([
			["the list is empty", { data: [] }],
			["every match is deleted", { data: [buildSubscription({ deleted: true })] }],
			["the body has no data", {}],
			["the body is null", null],
		])("should return null when %s", async (_l, body) => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(jsonResponse(body));

			await expect(service.findSubscriptionByExternalReference(REFERENCE)).resolves.toBeNull();
		});

		it("should throw BadGatewayException when Asaas answers 404", async () => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(jsonResponse(asaasError(), 404));

			await expect(service.findSubscriptionByExternalReference(REFERENCE)).rejects.toThrow(
				BadGatewayException,
			);
		});
	});

	describe("listSubscriptionPayments", () => {
		it("should GET the payments of the url-encoded subscription id without a body and return the data", async () => {
			const { service } = await buildService();
			const payments = [buildPayment({ id: "pay_1" }), buildPayment({ id: "pay_2" })];
			fetchMock.mockResolvedValue(jsonResponse({ object: "list", hasMore: false, data: payments }));

			const result = await service.listSubscriptionPayments("sub/../customers?x=1");

			expect(result).toEqual(payments);
			expect(requestOf().url).toBe(
				`${SANDBOX_URL}/subscriptions/sub%2F..%2Fcustomers%3Fx%3D1/payments`,
			);
			expect(requestOf().init.method).toBe("GET");
			expect(requestOf().init).not.toHaveProperty("body");
		});

		it.each([
			["data is missing", { object: "list" }],
			["data is null", { data: null }],
			["the body is null", null],
		])("should return an empty array when %s", async (_label, body) => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(jsonResponse(body));

			await expect(service.listSubscriptionPayments("sub_fake_1")).resolves.toEqual([]);
		});

		it("should throw BadGatewayException when Asaas answers 404", async () => {
			const { service } = await buildService();
			fetchMock.mockResolvedValue(jsonResponse(asaasError(), 404));

			await expect(service.listSubscriptionPayments("sub_missing")).rejects.toThrow(
				BadGatewayException,
			);
		});
	});

	describe("isValidWebhookToken", () => {
		it("should return true when the token matches the configured one", async () => {
			const { service } = await buildService();

			expect(service.isValidWebhookToken(WEBHOOK_TOKEN)).toBe(true);
		});

		it.each([
			["a different token of the same length", WEBHOOK_TOKEN.replace(/.$/, "X")],
			["a prefix of the token", WEBHOOK_TOKEN.slice(0, -1)],
			["the token with a trailing character", `${WEBHOOK_TOKEN}x`],
			["the api key", API_KEY],
			["an empty string", ""],
			["undefined", undefined],
		])("should return false when given %s", async (_label, token) => {
			const { service } = await buildService();

			expect(service.isValidWebhookToken(token)).toBe(false);
		});

		it.each([
			["is not set", undefined],
			["is an empty string", ""],
		])("should reject every token when ASAAS_WEBHOOK_TOKEN %s", async (_label, configured) => {
			const { service } = await buildService({
				ASAAS_WEBHOOK_TOKEN: configured,
			});

			expect(service.isValidWebhookToken(WEBHOOK_TOKEN)).toBe(false);
			expect(service.isValidWebhookToken("")).toBe(false);
			expect(service.isValidWebhookToken(undefined)).toBe(false);
		});
	});
});
