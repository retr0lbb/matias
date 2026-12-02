import { timingSafeEqual } from "node:crypto";
import {
	BadGatewayException,
	BadRequestException,
	Injectable,
	Logger,
	ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type {
	AsaasCustomer,
	AsaasErrorResponse,
	CreateAsaasCustomerInput,
} from "./dto/asaas-customer.dto.js";
import type {
	AsaasPayment,
	AsaasSubscription,
	CreateAsaasSubscriptionInput,
	UpdateAsaasSubscriptionInput,
} from "./dto/asaas-subscription.dto.js";

const ASAAS_SANDBOX_URL = "https://api-sandbox.asaas.com/v3";
// Asaas requires a User-Agent identifying the application.
const USER_AGENT = "MATIAS/1.0.0";
const REQUEST_TIMEOUT_MS = 10_000;

@Injectable()
export class PaymentService {
	private readonly logger = new Logger(PaymentService.name);
	private readonly apiKey: string;
	private readonly baseUrl: string;
	private readonly webhookToken: string | undefined;

	constructor(configService: ConfigService) {
		this.webhookToken = configService.get<string>("ASAAS_WEBHOOK_TOKEN") || undefined;
		this.apiKey = configService.getOrThrow<string>("ASAAS_API_KEY");
		this.baseUrl = (configService.get<string>("ASAAS_API_URL") || ASAAS_SANDBOX_URL).replace(
			/\/+$/,
			"",
		);
	}

	/**
	 * Creates a customer on Asaas and returns it. Asaas does not dedupe
	 * customers: callers must store the returned `id` and reuse it.
	 */
	async createCustomer(input: CreateAsaasCustomerInput): Promise<AsaasCustomer> {
		const customer = await this.post<AsaasCustomer | null>("/customers", {
			...input,
			cpfCnpj: input.cpfCnpj.replace(/\D/g, ""),
		});
		return this.requireId(customer, "POST /customers");
	}

	/**
	 * Creates a recurring subscription on Asaas. This does not confirm any
	 * payment: Asaas generates one charge per cycle.
	 */
	async createSubscription(input: CreateAsaasSubscriptionInput): Promise<AsaasSubscription> {
		const subscription = await this.post<AsaasSubscription | null>("/subscriptions", input);
		return this.requireId(subscription, "POST /subscriptions");
	}

	/** Changes an existing Asaas subscription (`sub_...`). */
	async updateSubscription(
		subscriptionId: string,
		input: UpdateAsaasSubscriptionInput,
	): Promise<AsaasSubscription> {
		return this.request<AsaasSubscription>(
			"PUT",
			`/subscriptions/${encodeURIComponent(subscriptionId)}`,
			input,
		);
	}

	/**
	 * Deactivates an Asaas subscription (`sub_...`) without deleting it: Asaas
	 * stops generating charges but the subscription and its history remain.
	 */
	async deactivateSubscription(subscriptionId: string): Promise<AsaasSubscription> {
		return this.updateSubscription(subscriptionId, { status: "INACTIVE" });
	}

	/**
	 * Reads an Asaas subscription (`sub_...`). Returns null when Asaas does not
	 * know the id (404); every other failure throws like the other calls.
	 */
	async findSubscription(subscriptionId: string): Promise<AsaasSubscription | null> {
		return this.request<AsaasSubscription | null>(
			"GET",
			`/subscriptions/${encodeURIComponent(subscriptionId)}`,
			undefined,
			{ nullOn404: true },
		);
	}

	/**
	 * Finds the Asaas subscription created with this `externalReference` (our
	 * local subscription id). Returns null when there is none, or only deleted
	 * ones; every other failure throws like the other calls.
	 */
	async findSubscriptionByExternalReference(
		externalReference: string,
	): Promise<AsaasSubscription | null> {
		const list = await this.request<{ data?: AsaasSubscription[] } | null>(
			"GET",
			`/subscriptions?externalReference=${encodeURIComponent(externalReference)}`,
		);
		return list?.data?.find((subscription) => !subscription.deleted) ?? null;
	}

	/**
	 * Lists the charges Asaas already generated for a subscription. The first
	 * one exists right after the subscription is created.
	 */
	async listSubscriptionPayments(subscriptionId: string): Promise<AsaasPayment[]> {
		const list = await this.request<{ data?: AsaasPayment[] } | null>(
			"GET",
			`/subscriptions/${encodeURIComponent(subscriptionId)}/payments`,
		);
		return list?.data ?? [];
	}

	/**
	 * Checks the `asaas-access-token` header of an incoming webhook against
	 * `ASAAS_WEBHOOK_TOKEN`. Fails closed when the token is not configured.
	 */
	isValidWebhookToken(token: string | undefined): boolean {
		if (!this.webhookToken) {
			this.logger.warn("ASAAS_WEBHOOK_TOKEN is not set; rejecting Asaas webhook");
			return false;
		}
		if (!token) return false;

		if (token !== this.webhookToken) {
			return false;
		}

		return true;
	}

	/** A created resource without an id is a provider error, not a success. */
	private requireId<T extends { id?: string | null }>(resource: T | null, call: string): T {
		if (!resource?.id) {
			this.logger.error(`Asaas ${call} answered 2xx without an id`);
			throw new BadGatewayException("Payment provider error");
		}
		return resource;
	}

	private post<T>(path: string, body: object): Promise<T> {
		return this.request<T>("POST", path, body);
	}

	private async request<T>(
		method: "GET" | "POST" | "PUT",
		path: string,
		body?: object,
		options: { nullOn404?: boolean } = {},
	): Promise<T> {
		let response: Response;

		try {
			const init: RequestInit = {
				method,
				headers: {
					accept: "application/json",
					"content-type": "application/json",
					"User-Agent": USER_AGENT,
					access_token: this.apiKey,
				},
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			};
			// Asaas answers 403 to a GET that carries a body.
			if (body !== undefined) init.body = JSON.stringify(body);

			response = await fetch(`${this.baseUrl}${path}`, init);
		} catch (error) {
			this.logger.error(
				`Asaas ${method} ${path} did not respond: ${error instanceof Error ? error.message : String(error)}`,
			);
			throw new ServiceUnavailableException("Payment provider unavailable");
		}

		if (response.status === 404 && options.nullOn404) {
			return null as T;
		}

		if (!response.ok) {
			const errors = await readErrors(response);

			if (response.status === 400) {
				throw new BadRequestException(
					errors.map((error) => error.description).join("; ") || "Invalid payment data",
				);
			}

			this.logger.error(
				`Asaas ${method} ${path} failed with ${response.status}: ${errors.map((error) => error.code).join(", ") || "no error code"}`,
			);
			throw new BadGatewayException("Payment provider error");
		}

		try {
			return (await response.json()) as T;
		} catch {
			// A proxy page or a truncated body: Asaas did not give us its answer.
			this.logger.error(`Asaas ${method} ${path} answered ${response.status} with a body that is not JSON`);
			throw new BadGatewayException("Payment provider error");
		}
	}
}

async function readErrors(response: Response): Promise<AsaasErrorResponse["errors"]> {
	try {
		const payload = (await response.json()) as Partial<AsaasErrorResponse>;
		return Array.isArray(payload.errors) ? payload.errors : [];
	} catch {
		return [];
	}
}
