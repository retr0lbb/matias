import {
	EmailVerificationService,
	type IssuedSession,
	SignInService,
} from "@nestjs/authentication";
import { UnauthorizedException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import type { MockedFunction } from "vitest";
import type { User } from "../db/schemas/user.js";
import { AuthController } from "./auth.controller.js";
import { AuthService } from "./auth.service.js";

const buildUser = (overrides: Partial<User> = {}): User => ({
	id: "00000000-0000-0000-0000-000000000000",
	name: "Test User",
	email: "test@example.com",
	emailVerified: false,
	passwordHash: "hashed-password",
	loginProvider: "LOCAL",
	googleSubject: null,
	accountStatus: "ACTIVE",
	updatedAt: null,
	createdAt: new Date("2026-01-01T00:00:00.000Z"),
	cycleAnchorAt: new Date("2026-01-01T00:00:00.000Z"),
	...overrides,
});

const buildIssuedSession = (mfa: string): IssuedSession =>
	({
		session: { mfa },
		token: "token",
		cookie: "cookie",
	}) as unknown as IssuedSession;

const createAuthServiceMock = () => ({
	createAccount: vi.fn() as unknown as MockedFunction<AuthService["createAccount"]>,
	logInAccount: vi.fn() as unknown as MockedFunction<AuthService["logInAccount"]>,
});

const createSignInServiceMock = () => ({
	signIn: vi.fn() as unknown as MockedFunction<SignInService["signIn"]>,
	signOut: vi.fn() as unknown as MockedFunction<SignInService["signOut"]>,
});

const createEmailVerificationServiceMock = () => ({
	send: vi.fn() as unknown as MockedFunction<EmailVerificationService["send"]>,
});

describe("AuthController", () => {
	let controller: AuthController;
	let authService: ReturnType<typeof createAuthServiceMock>;
	let signInService: ReturnType<typeof createSignInServiceMock>;
	let emailVerificationService: ReturnType<typeof createEmailVerificationServiceMock>;

	beforeEach(async () => {
		authService = createAuthServiceMock();
		signInService = createSignInServiceMock();
		emailVerificationService = createEmailVerificationServiceMock();

		signInService.signIn.mockResolvedValue(buildIssuedSession("none"));
		emailVerificationService.send.mockResolvedValue({ expiresAt: new Date() });
		// Silences the console.log(session) in loginUser (reported bug).
		vi.spyOn(console, "log").mockImplementation(() => undefined);

		const module: TestingModule = await Test.createTestingModule({
			controllers: [AuthController],
			providers: [
				{ provide: AuthService, useValue: authService },
				{ provide: SignInService, useValue: signInService },
				{ provide: EmailVerificationService, useValue: emailVerificationService },
			],
		}).compile();

		controller = module.get<AuthController>(AuthController);
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
	});

	describe("registerUser", () => {
		const body = {
			email: "new@example.com",
			name: "New User",
			password: "plain-password",
		};

		it("should create the account, sign that user in, send the verification email and return the user", async () => {
			const user = buildUser({ id: "new-user-id", email: body.email, name: body.name });
			authService.createAccount.mockResolvedValue(user);

			const result = await controller.registerUser(body);

			expect(authService.createAccount).toHaveBeenCalledWith(body);
			expect(signInService.signIn).toHaveBeenCalledWith("new-user-id", { method: "password" });
			expect(emailVerificationService.send).toHaveBeenCalledWith(user);
			// No passwordHash assertion either way: the row is returned as-is (reported bug: hash exposed).
			expect(result).toEqual(expect.objectContaining({ id: user.id, email: user.email }));
		});

		it("should propagate the error and open no session when creating the account fails", async () => {
			const error = new Error("Email already exists");
			authService.createAccount.mockRejectedValue(error);

			await expect(controller.registerUser(body)).rejects.toBe(error);
			expect(signInService.signIn).not.toHaveBeenCalled();
		});

		it("should propagate the error and send no verification email when signing in fails", async () => {
			const error = new Error("sign in failed");
			authService.createAccount.mockResolvedValue(buildUser());
			signInService.signIn.mockRejectedValue(error);

			await expect(controller.registerUser(body)).rejects.toBe(error);
			expect(emailVerificationService.send).not.toHaveBeenCalled();
		});

		it("should propagate the error when sending the verification email fails", async () => {
			const error = new Error("smtp down");
			authService.createAccount.mockResolvedValue(buildUser());
			emailVerificationService.send.mockRejectedValue(error);

			await expect(controller.registerUser(body)).rejects.toBe(error);
		});
	});

	describe("loginUser", () => {
		const body = { email: "test@example.com", password: "plain-password" };

		it.each([
			["none", false],
			["pending", true],
		])(
			"should sign the user in and report mfaRequired for a %s MFA session",
			async (mfa, expected) => {
				const user = buildUser({ id: "logged-user-id" });
				authService.logInAccount.mockResolvedValue(user);
				signInService.signIn.mockResolvedValue(buildIssuedSession(mfa));

				const result = await controller.loginUser(body);

				expect(authService.logInAccount).toHaveBeenCalledWith(body);
				expect(signInService.signIn).toHaveBeenCalledWith("logged-user-id", { method: "password" });
				expect(result).toEqual({ mfaRequired: expected });
			},
		);

		it("should throw UnauthorizedException and open no session when the service returns no user", async () => {
			authService.logInAccount.mockResolvedValue(undefined as unknown as User);

			await expect(controller.loginUser(body)).rejects.toThrow(UnauthorizedException);
			expect(signInService.signIn).not.toHaveBeenCalled();
		});

		it("should propagate the error and open no session when the credentials are rejected", async () => {
			const error = new UnauthorizedException("Invalid credentials");
			authService.logInAccount.mockRejectedValue(error);

			await expect(controller.loginUser(body)).rejects.toBe(error);
			expect(signInService.signIn).not.toHaveBeenCalled();
		});

		it("should propagate the error when signing in fails", async () => {
			const error = new Error("sign in failed");
			authService.logInAccount.mockResolvedValue(buildUser());
			signInService.signIn.mockRejectedValue(error);

			await expect(controller.loginUser(body)).rejects.toBe(error);
		});
	});

	describe("logoutUser", () => {
		it("should end the current session", async () => {
			signInService.signOut.mockResolvedValue(undefined as never);

			await expect(controller.logoutUser()).resolves.toBeUndefined();
			expect(signInService.signOut).toHaveBeenCalledTimes(1);
		});

		it("should propagate the error when ending the session fails", async () => {
			const error = new Error("sign out failed");
			signInService.signOut.mockRejectedValue(error);

			await expect(controller.logoutUser()).rejects.toBe(error);
		});
	});
});
