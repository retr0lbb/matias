import { CurrentUser, SignInService } from "@nestjs/authentication";
import { Controller, Delete, Get } from "@nestjs/common";
import { type User } from "../db/schemas/user.js";
import { EmailService } from "../shared/services/email.js";
import { AuthService } from "./auth.service.js";

@Controller("me")
export class MeController {
	constructor(
		private readonly authService: AuthService,
		private readonly signinService: SignInService,
		private readonly emailService: EmailService,
	) {}

	@Get()
	async getMe(@CurrentUser() { passwordHash, ...rest }: User) {
		return { rest };
	}

	@Delete()
	async deleteMe(@CurrentUser() user: User) {
		await this.emailService.sendAccountExclusion({
			to: user.email,
			email: user.email,
			name: user.name,
			regretUrl: "/auth/me/reactivate",
		}); // if fail, invalids all
		await this.signinService.signOutEverywhere(user.id);
		await this.authService.deleteUserAccount(user.id);
	}
}
