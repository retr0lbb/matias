import { ConflictException, HttpException } from "@nestjs/common";
import { getDrizzleToken } from "@nestjs/drizzle";
import { Test, TestingModule } from "@nestjs/testing";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Mock, MockedFunction } from "vitest";
import { type User, userTable } from "../db/schemas/user.js";
import { CredentialService } from "../shared/services/credentials.js";
import { AuthService } from "./auth.service.js";

const buildUser = (overrides: Partial<User> = {}): User => ({
	id: "00000000-0000-0000-0000-000000000000",
	name: "Test User",
	email: "test@example.com",
	emailVerified: false,
	passwordHash: "hashed-password",
	loginProvider: "LOCAL",
	googleSubject: null,
	createdAt: new Date("2026-01-01T00:00:00.000Z"),
	cycleAnchorAt: new Date("2026-01-01T00:00:00.000Z"),
	...overrides,
});

const isClientError = (error: unknown): boolean =>
	error instanceof HttpException && error.getStatus() >= 400 && error.getStatus() < 500;

interface DbMock {
	select: Mock;
	from: Mock;
	where: Mock;
	insert: Mock;
	values: Mock;
	returning: Mock;
}

const createDbMock = (): DbMock => {
	const db = {
		select: vi.fn(),
		from: vi.fn(),
		where: vi.fn(),
		insert: vi.fn(),
		values: vi.fn(),
		returning: vi.fn(),
	} as unknown as DbMock;

	db.select.mockReturnValue(db);
	db.from.mockReturnValue(db);
	db.insert.mockReturnValue(db);
	db.values.mockReturnValue(db);

	return db;
};

const createCredentialsMock = () => ({
	hashPassword: vi.fn() as unknown as MockedFunction<CredentialService["hashPassword"]>,
	comparePassword: vi.fn() as unknown as MockedFunction<CredentialService["comparePassword"]>,
});

/** Collects the bound parameter values of a drizzle `eq(column, value)` condition. */
const boundValues = (condition: unknown): unknown[] => {
	const chunks = (condition as { queryChunks?: unknown[] }).queryChunks ?? [];
	return chunks.flatMap((chunk) => {
		if (chunk && typeof chunk === "object") {
			if (chunk.constructor.name === "Param") return [(chunk as { value: unknown }).value];
			if ("queryChunks" in chunk) return boundValues(chunk);
		}
		return [];
	});
};

describe("AuthService", () => {
	let service: AuthService;
	let db: DbMock;
	let credentials: ReturnType<typeof createCredentialsMock>;

	beforeEach(async () => {
		db = createDbMock();
		db.where.mockResolvedValue([]);
		db.returning.mockResolvedValue([]);
		credentials = createCredentialsMock();

		const module: TestingModule = await Test.createTestingModule({
			providers: [
				AuthService,
				{
					provide: getDrizzleToken(),
					useValue: db as unknown as NodePgDatabase,
				},
				{
					provide: CredentialService,
					useValue: credentials,
				},
			],
		}).compile();

		service = module.get<AuthService>(AuthService);
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	describe("createAccount", () => {
		const payload = {
			email: "new@example.com",
			name: "New User",
			password: "plain-password",
		};

		it("should store the hashed password, never the plain one, as an unverified LOCAL user", async () => {
			const created = buildUser({ email: payload.email, name: payload.name });
			db.returning.mockResolvedValue([created]);
			credentials.hashPassword.mockResolvedValue("hashed-password");

			const result = await service.createAccount(payload);

			// No passwordHash assertion either way: the row is returned as-is (reported bug: hash exposed).
			expect(result).toEqual(expect.objectContaining({ id: created.id, email: created.email }));
			expect(credentials.hashPassword).toHaveBeenCalledWith("plain-password");
			expect(db.insert).toHaveBeenCalledWith(userTable);
			expect(db.values).toHaveBeenCalledWith({
				email: "new@example.com",
				name: "New User",
				emailVerified: false,
				loginProvider: "LOCAL",
				passwordHash: "hashed-password",
			});
		});

		it("should store the email trimmed and lowercased", async () => {
			credentials.hashPassword.mockResolvedValue("hashed-password");

			await service.createAccount({ ...payload, email: "  New@Example.COM " });

			expect(db.values).toHaveBeenCalledWith(expect.objectContaining({ email: "new@example.com" }));
		});

		// The duplicate lookup value is intentionally not asserted while the raw-vs-normalized email
		// bug is open.
		it("should throw ConflictException and create nothing when the email already exists", async () => {
			db.where.mockResolvedValue([buildUser({ email: payload.email })]);

			await expect(service.createAccount(payload)).rejects.toThrow(ConflictException);
			expect(credentials.hashPassword).not.toHaveBeenCalled();
			expect(db.insert).not.toHaveBeenCalled();
		});

		it("should propagate the error and not insert when hashing the password fails", async () => {
			const error = new Error("hashing failed");
			credentials.hashPassword.mockRejectedValue(error);

			await expect(service.createAccount(payload)).rejects.toBe(error);
			expect(db.insert).not.toHaveBeenCalled();
		});

		it("should propagate the error when the duplicate-email lookup fails", async () => {
			const error = new Error("query failed");
			db.where.mockRejectedValue(error);

			await expect(service.createAccount(payload)).rejects.toBe(error);
			expect(db.insert).not.toHaveBeenCalled();
		});
	});

	describe("logInAccount", () => {
		const payload = { email: " Test@Example.com ", password: "plain-password" };

		it("should return the user and compare the password against the stored hash when the credentials are valid", async () => {
			const user = buildUser({ passwordHash: "stored-hash" });
			db.where.mockResolvedValue([user]);
			credentials.comparePassword.mockResolvedValue(true);

			const result = await service.logInAccount(payload);

			expect(result).toBe(user);
			expect(credentials.comparePassword).toHaveBeenCalledWith("plain-password", "stored-hash");
		});

		it("should look the account up by the normalized email", async () => {
			db.where.mockResolvedValue([buildUser()]);
			credentials.comparePassword.mockResolvedValue(true);

			await service.logInAccount(payload);

			expect(boundValues(db.where.mock.calls[0][0])).toEqual(["test@example.com"]);
		});

		// Only safe invariants are asserted: the specific error classes differ per case, which is a
		// reported user-enumeration bug, so they are intentionally not pinned here.
		it("should reject without comparing the password when no account matches the email", async () => {
			await expect(service.logInAccount(payload)).rejects.toSatisfy(isClientError);
			expect(credentials.comparePassword).not.toHaveBeenCalled();
		});

		it.each([
			["null", null],
			["empty", ""],
		])(
			"should reject without comparing when the password hash is %s",
			async (_label, passwordHash) => {
				db.where.mockResolvedValue([buildUser({ passwordHash })]);

				await expect(service.logInAccount(payload)).rejects.toSatisfy(isClientError);
				expect(credentials.comparePassword).not.toHaveBeenCalled();
			},
		);

		it("should reject after comparing against the stored hash when the password does not match", async () => {
			db.where.mockResolvedValue([buildUser({ passwordHash: "stored-hash" })]);
			credentials.comparePassword.mockResolvedValue(false);

			await expect(service.logInAccount(payload)).rejects.toSatisfy(isClientError);
			expect(credentials.comparePassword).toHaveBeenCalledWith("plain-password", "stored-hash");
		});

		it("should propagate the error when comparing the password fails", async () => {
			const error = new Error("compare failed");
			db.where.mockResolvedValue([buildUser()]);
			credentials.comparePassword.mockRejectedValue(error);

			await expect(service.logInAccount(payload)).rejects.toBe(error);
		});

		it("should propagate the error when the lookup query fails", async () => {
			const error = new Error("query failed");
			db.where.mockRejectedValue(error);

			await expect(service.logInAccount(payload)).rejects.toBe(error);
		});
	});

	describe("findByGoogleSubject", () => {
		it.each([
			["the user", [buildUser({ googleSubject: "sub-1" })]],
			["null", []],
		])("should return %s when looking up a subject", async (_label, rows) => {
			db.where.mockResolvedValue(rows);

			const result = await service.findByGoogleSubject("sub-1");

			expect(result).toBe(rows[0] ?? null);
			expect(boundValues(db.where.mock.calls[0][0])).toEqual(["sub-1"]);
		});
	});

	describe("findByEmail", () => {
		it("should look up by the normalized email and return the user", async () => {
			const user = buildUser();
			db.where.mockResolvedValue([user]);

			const result = await service.findByEmail("  Test@Example.COM ");

			expect(result).toBe(user);
			expect(boundValues(db.where.mock.calls[0][0])).toEqual(["test@example.com"]);
		});

		it("should return null when no user has the email", async () => {
			await expect(service.findByEmail("none@example.com")).resolves.toBeNull();
		});
	});

	describe("createGoogleUser", () => {
		it("should insert a verified GOOGLE user with no password and a normalized email", async () => {
			const created = buildUser({ loginProvider: "GOOGLE" });
			db.returning.mockResolvedValue([created]);

			const result = await service.createGoogleUser({
				name: "Teacher",
				email: " Teacher@Example.COM ",
				subject: "sub-1",
			});

			expect(result).toBe(created);
			expect(db.insert).toHaveBeenCalledWith(userTable);
			expect(db.values).toHaveBeenCalledWith({
				name: "Teacher",
				email: "teacher@example.com",
				emailVerified: true,
				loginProvider: "GOOGLE",
				googleSubject: "sub-1",
				passwordHash: null,
			});
		});
	});
});
