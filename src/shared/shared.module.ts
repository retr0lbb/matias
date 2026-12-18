import { PasswordHasher } from "@nestjs/authentication";
import { Module } from "@nestjs/common";
import { PaymentModule } from "../payment/payment.module.js";
import { CredentialService } from "./services/credentials.js";
import { EmailService } from "./services/email.js";
import { SubscriptionLifecycleService } from "./services/subscription-lifetime.js";

@Module({
	imports: [PaymentModule],
	providers: [CredentialService, EmailService, PasswordHasher, SubscriptionLifecycleService],
	exports: [CredentialService, EmailService, SubscriptionLifecycleService],
})
export class SharedModule {}
