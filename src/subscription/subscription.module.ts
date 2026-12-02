import { Module } from "@nestjs/common";
import { PaymentModule } from "../payment/payment.module.js";
import { BeliargeModule } from "../shared/crons/mr_beliarge/beliarge.module.js";
import { SharedModule } from "../shared/shared.module.js";
import { PaymentRecordService } from "./payment-record.service.js";
import { SubscriptionController } from "./subscription.controller.js";
import { SubscriptionService } from "./subscription.service.js";
import { AsaasWebhookController } from "./webhooks/asaas-webhook.controller.js";

@Module({
	imports: [PaymentModule, BeliargeModule, SharedModule],
	controllers: [SubscriptionController, AsaasWebhookController],
	providers: [SubscriptionService, PaymentRecordService],
	exports: [SubscriptionService, PaymentRecordService],
})
export class SubscriptionModule {}
