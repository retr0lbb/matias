import { Injectable } from "@nestjs/common";
import { Mailer } from "@nestjs/mail";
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
}
