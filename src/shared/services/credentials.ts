import crypto from "node:crypto";
import { PasswordHasher } from "@nestjs/authentication";
import { Injectable } from "@nestjs/common";

@Injectable()
export class CredentialService {
	constructor(private readonly passwordHasher: PasswordHasher) {}

	async hashPassword(pass: string) {
		return this.passwordHasher.hash(pass);
	}

	async comparePassword(pass: string, other: string) {
		return this.passwordHasher.verify(pass, other);
	}

	async generateRegretToken(): Promise<string> {
		const token = crypto.randomBytes(32).toString("base64url"); // vai na URL do e-mail
		return token;
	}

	async generateRegretTokenHash(token: string): Promise<string> {
		const hash = crypto.createHash("sha256");
		const tokenHash = hash.update(token).digest("hex");
		return tokenHash;
	}
}
