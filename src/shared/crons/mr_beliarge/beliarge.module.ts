import { forwardRef, Module } from "@nestjs/common";
import { PaymentModule } from "../../../payment/payment.module.js";
import { SubscriptionModule } from "../../../subscription/subscription.module.js";
import { MrBeliargeJob } from "./beliarge.job.js";
import { MrBeliargeService } from "./beliarge.service.js";

@Module({
	imports: [PaymentModule, forwardRef(() => SubscriptionModule)],
	providers: [MrBeliargeService, MrBeliargeJob],
	exports: [MrBeliargeService],
})
export class BeliargeModule {}
