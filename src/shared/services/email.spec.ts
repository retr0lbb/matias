import { Mailer } from "@nestjs/mail";
import { Test, type TestingModule } from "@nestjs/testing";
import type { MockedFunction } from "vitest";
import { VerifyEmailMail } from "../mails/verify-email.mail.js";
import { EmailService } from "./email.js";

const createMailerMock = () => ({
	send: vi.fn() as unknown as MockedFunction<Mailer["send"]>,
});

describe("EmailService", () => {
	let service: EmailService;
	let mailer: ReturnType<typeof createMailerMock>;

	beforeEach(async () => {
		mailer = createMailerMock();

		const module: TestingModule = await Test.createTestingModule({
			providers: [EmailService, { provide: Mailer, useValue: mailer }],
		}).compile();

		service = module.get(EmailService);
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	describe("sendEmailConfirmation", () => {
		it("should send the verify email mail to the recipient with only the url when called", async () => {
			mailer.send.mockResolvedValue({
				messageId: "<id@x>",
				accepted: ["user@example.com"],
				attempts: 1,
			});

			await service.sendEmailConfirmation({
				to: "user@example.com",
				url: "https://app.test/verify-email?token=abc",
			});

			expect(mailer.send).toHaveBeenCalledWith(VerifyEmailMail, {
				to: "user@example.com",
				data: { url: "https://app.test/verify-email?token=abc" },
			});
		});

		it("should reject with the mailer error when sending fails", async () => {
			const error = new Error("Resend timeout");
			mailer.send.mockRejectedValue(error);

			await expect(
				service.sendEmailConfirmation({
					to: "user@example.com",
					url: "https://app.test/verify-email?token=abc",
				}),
			).rejects.toBe(error);
		});
	});
});
