import {
	AuthenticationRegistry,
	EmailVerificationHandler,
	EmailVerificationLink,
} from "@nestjs/authentication";
import { Injectable } from "@nestjs/common";
import { InjectDrizzle } from "@nestjs/drizzle";
import { eq } from "drizzle-orm";
import { NodePgDatabase } from "drizzle-orm/node-postgres";
import { userTable } from "../../db/schemas/user.js";
import { EmailService } from "../../shared/services/email.js";

@Injectable()
export class EmailVerificationMailer extends EmailVerificationHandler {
	constructor(
		@InjectDrizzle() private readonly db: NodePgDatabase,
		private readonly emailService: EmailService,
		registry: AuthenticationRegistry,
	) {
		super();
		registry.registerHandler("emailVerification", this);
	}

	async send(link: EmailVerificationLink) {
		await this.emailService.sendEmailConfirmation({ to: link.email, url: link.url });
	}

	async markVerified(userId: string, email: string): Promise<boolean> {
		const [user] = await this.db.select().from(userTable).where(eq(userTable.id, userId));

		if (!user || user.email !== email) {
			throw new Error("User not found or email dont match");
		}

		await this.db.update(userTable).set({ emailVerified: true }).where(eq(userTable.id, userId));
		return true;
	}
}
