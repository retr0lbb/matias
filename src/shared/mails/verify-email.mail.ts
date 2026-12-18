import { Injectable } from "@nestjs/common";
import type { Mailable } from "@nestjs/mail";

export interface VerifyEmailData {
	url: string;
}

@Injectable()
export class VerifyEmailMail implements Mailable<VerifyEmailData> {
	render({ url }: VerifyEmailData) {
		return {
			subject: "Confirme o Seu Email",
			template: "confirm-mail",
			context: { url },
		};
	}
}
