import { Injectable } from "@nestjs/common";
import { Mailer } from "@nestjs/mail";
import { AccountExclusionData, AccountExclusionMail } from "../mails/account-exclusion-notice.js";
import { VerifyEmailMail } from "../mails/verify-email.mail.js";

export interface EmailConfirmationInput {
	to: string;
	url: string;
}

@Injectable()
export class EmailService {
	constructor(private readonly mailer: Mailer) {}

	async sendEmailConfirmation({ to, url }: EmailConfirmationInput): Promise<void> {
		await this.mailer.send(VerifyEmailMail, { to, data: { url } });
	}

	async sendAccountExclusion({
		to,
		email,
		name,
		regretUrl,
	}: AccountExclusionData & { to: string }) {
		await this.mailer.send(AccountExclusionMail, { to, data: { email, name, regretUrl } });
	}
}
