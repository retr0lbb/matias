import {
	BadRequestException,
	ConflictException,
	Injectable,
	NotFoundException,
	UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectDrizzle } from "@nestjs/drizzle";
import { and, eq, isNull } from "drizzle-orm";
import { NodePgDatabase } from "drizzle-orm/node-postgres";
import { accountExclusionRequestTable } from "../db/schemas/account-exclusion-requests.js";
import { User, userTable } from "../db/schemas/user.js";
import { CredentialService } from "../shared/services/credentials.js";
import { EmailService } from "../shared/services/email.js";

@Injectable()
export class AuthService {
	constructor(
		@InjectDrizzle() private readonly db: NodePgDatabase,
		private readonly credSerivice: CredentialService,
		private readonly emailService: EmailService,
		private readonly configService: ConfigService,
	) {}

	private normalize = (email: string) => email.trim().normalize("NFC").toLowerCase();

	async createAccount(payload: { email: string; name: string; password: string }) {
		const [alreadyExistsWithEmail] = await this.db
			.select()
			.from(userTable)
			.where(eq(userTable.email, payload.email));

		if (alreadyExistsWithEmail) {
			throw new ConflictException("Email already exists");
		}

		const hashedPass = await this.credSerivice.hashPassword(payload.password);

		const [user] = await this.db
			.insert(userTable)
			.values({
				email: this.normalize(payload.email),
				name: payload.name,
				emailVerified: false,
				loginProvider: "LOCAL",
				passwordHash: hashedPass,
			})
			.returning();

		return user;
	}

	async logInAccount(payload: { email: string; password: string }) {
		const [user] = await this.db
			.select()
			.from(userTable)
			.where(eq(userTable.email, this.normalize(payload.email)));

		if (!user) {
			throw new NotFoundException("User not found");
		}

		if (!user.passwordHash) {
			throw new BadRequestException("Account created with google");
		}

		if (!(await this.credSerivice.comparePassword(payload.password, user.passwordHash))) {
			throw new UnauthorizedException("Invalid credentials");
		}

		return user;
	}

	async findByGoogleSubject(subject: string): Promise<User | null> {
		const [user] = await this.db
			.select()
			.from(userTable)
			.where(eq(userTable.googleSubject, subject));
		return user ?? null;
	}

	async findByEmail(email: string): Promise<User | null> {
		const normalizedEmail = email.trim().normalize("NFC").toLowerCase();
		const [user] = await this.db
			.select()
			.from(userTable)
			.where(eq(userTable.email, normalizedEmail));

		return user ?? null;
	}

	async createGoogleUser(payload: { name: string; email: string; subject: string }) {
		const [user] = await this.db
			.insert(userTable)
			.values({
				name: payload.name,
				email: payload.email.trim().normalize("NFC").toLowerCase(),
				emailVerified: true,
				loginProvider: "GOOGLE",
				googleSubject: payload.subject,
				passwordHash: null,
			})
			.returning();

		return user;
	}

	async deleteUserAccount(userId: string) {
		const [user] = await this.db.select().from(userTable).where(eq(userTable.id, userId));

		if (!user) {
			throw new NotFoundException();
		}

		const token = await this.credSerivice.generateRegretToken();
		const tokenHash = await this.credSerivice.generateRegretTokenHash(token);

		if (user.accountStatus === "INACTIVE") {
			await this.db.transaction(async (tx) => {
				await this.sendRegretEmail(user, token);
				await tx
					.update(accountExclusionRequestTable)
					.set({ tokenHash }) // NÃO mexe no expiresIn
					.where(
						and(
							eq(accountExclusionRequestTable.userId, user.id),
							isNull(accountExclusionRequestTable.usedIn),
						),
					);
			});
			return;
		}

		await this.db.transaction(async (tx) => {
			await tx.insert(accountExclusionRequestTable).values({
				expiresAt: new Date(new Date().setDate(new Date().getDate() + 7)),
				tokenHash: tokenHash,
				userId: user.id,
			});

			await tx.update(userTable).set({ accountStatus: "INACTIVE" }).where(eq(userTable.id, userId));

			await this.sendRegretEmail(user, token);
		});
	}

	protected async sendRegretEmail(user: User, token: string) {
		const baseUrl = this.configService.get<string>("REGRET_URL") ?? "http://localhost:3001/regret";
		const regretUrl = new URL(baseUrl);
		regretUrl.searchParams.set("token", token);

		await this.emailService.sendAccountExclusion({
			to: user.email,
			name: user.name,
			email: user.email,
			regretUrl: regretUrl.toString(),
		});
	}
}
