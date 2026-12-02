import { PasswordHasher } from "@nestjs/authentication";
import { Module } from "@nestjs/common";
import { PaymentModule } from "../payment/payment.module.js";
import { CredentialService } from "./services/credentials.js";
import { SubscriptionLifecycleService } from "./services/subscription-lifetime.js";

@Module({
	imports: [PaymentModule],
	providers: [CredentialService, PasswordHasher, SubscriptionLifecycleService],
	exports: [CredentialService, SubscriptionLifecycleService],
})
export class SharedModule {}
