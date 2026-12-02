import { Module } from "@nestjs/common";
import { PaymentModule } from "../../../payment/payment.module.js";
import { SharedModule } from "../../shared.module.js";
import { MrBeliargeJob } from "./beliarge.job.js";
import { MrBeliargeService } from "./beliarge.service.js";

@Module({
	imports: [PaymentModule, SharedModule],
	providers: [MrBeliargeService, MrBeliargeJob],
	exports: [MrBeliargeService],
})
export class BeliargeModule {}
