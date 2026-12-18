import { CurrentUser, SignInService } from "@nestjs/authentication";
import { Controller, Delete, Get } from "@nestjs/common";
import { type User } from "../db/schemas/user.js";
import { AuthService } from "./auth.service.js";

@Controller("me")
export class MeController {
	constructor(
		private readonly authService: AuthService,
		private readonly signinService: SignInService,
	) {}

	@Get()
	async getMe(@CurrentUser() { passwordHash, ...rest }: User) {
		return { rest };
	}

	@Delete()
	async deleteMe(@CurrentUser() user: User) {
		await this.authService.deleteUserAccount(user.id);
		await this.signinService.signOutEverywhere(user.id);
	}
}
