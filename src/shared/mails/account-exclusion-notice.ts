import { Injectable } from "@nestjs/common";
import type { Mailable } from "@nestjs/mail";

export interface AccountExclusionData {
	email: string;
	name: string;
	regretUrl: string;
}

@Injectable()
export class AccountExclusionMail implements Mailable<AccountExclusionData> {
	render({ email, name, regretUrl }: AccountExclusionData) {
		return {
			subject: "Confirme o Seu Email",
			template: "account-ex",
			context: { email, name, regretUrl },
		};
	}
}
