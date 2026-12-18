# Shared Email Service Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One shared `EmailService` that every feature uses to send transactional email, starting with the existing "confirm your email" message.

**Architecture:** `EmailService` (in `SharedModule`) wraps the global `Mailer` from `@nestjs/mail` and exposes one typed method per email. Callers pass only the recipient and the data (e.g. a URL), never subjects or template names. Each email is a `Mailable` class in `src/shared/mails/` paired with an HTML template in `src/mail/templates/`. `EmailVerificationMailer` stays in auth (the auth library calls it) and delegates its `send` to `EmailService`.

**Tech Stack:** NestJS, `@nestjs/mail` (`Mailer`, `Mailable`, `FileTemplateEngine`, Resend/Log transports), `@nestjs/authentication`, Vitest.

**Spec:** this file. The design was agreed in conversation on 2026-12-18 (summarized below).

## Design

**Why.** The legal work on `feat/delete` (account deletion, deletion revocation, password reset, etc.) needs to email users. Today the only sender is `EmailVerificationMailer` (`src/auth/providers/email-verification.mailer.ts`), which is tied into the auth library. A shared service lets any module send email without depending on auth.

**What the emails will be.** Two kinds: **warnings** (plain notice, e.g. "your account was deleted") and **link emails** (a clickable button, e.g. reset password, revoke account deletion, confirm email).

**Goals**
- `EmailService` in `src/shared/services/email.ts`, exported from `SharedModule`.
- One method per email, typed input, `Promise<void>`.
- The confirmation email moves behind it with **no change** in what users receive.

**Non-goals (this plan)**
- New emails (warnings, password reset, deletion revocation). They come later, following "Adding a new email" below.
- Token generation for links. Links are built by the caller (the auth library builds them today) and passed in as `url`.
- Tests for `EmailVerificationMailer`, `VerifyEmailMail` or any other class (AGENTS.md: test only what is asked).

**Anti-goals**
- Swallowing send errors. A failed send must reject, as it does today, so the caller decides.
- Callers knowing template names or subjects.

**Approaches considered**
1. **One typed method per email (picked).** Callers can't misuse templates; each email is easy to find and test. Costs one method + one mail class per email.
2. Generic `send(template, to, context)`. Fewer lines, but leaks template names and untyped contexts to every caller.
3. Keep sending inside each feature module. Duplicates mail wiring and couples features to `@nestjs/mail`.

**Adding a new email (for later work).** Add a template in `src/mail/templates/<name>.html`, a `Mailable` class in `src/shared/mails/<name>.mail.ts`, and a method `send<Name>(input)` on `EmailService` with a test in `email.spec.ts`. Link emails take `{ to: string; url: string }` (plus any extra fields such as an expiry); warning emails take `{ to: string }` plus the facts the message shows.

## Global Constraints

- Vitest only (`vi.*`), no `jest.*`; import only types from `vitest`.
- Local imports use the `.js` extension (`module: nodenext`).
- Confirmation email stays exactly: subject `"Confirme o Seu Email"`, template `"confirm-mail"`, context `{ url }`.
- Do not modify `src/auth/auth.controller.ts`, `auth.service.ts`, `email-verification.controller.ts`, `me.controller.ts`, `src/db/schemas/user.ts` or `drizzle/` — they hold the user's uncommitted work. Commit only the paths each task names.
- Test names: `should <expected result> when <condition>`.

## Review Focus

1. **Mailer rejects (Resend down, timeout):** `sendEmailConfirmation` must reject with the same error, not resolve silently. → Task 1 test.
2. **Recipient passed through unchanged:** the email goes to the exact `to` given, and only the `url` reaches the template (no `userId`/`expiresAt` leakage into context). → Task 1 test.
3. **Mail class still resolvable after the move:** `Mailer` resolves mail classes itself; `VerifyEmailMail` keeps `@Injectable()` and needs no provider registration. → Task 2 manual check (register with `LogMailTransport`, see the logged mail).
4. **Circular import:** `AuthModule` already imports `SharedModule`; `SharedModule` must not import anything from `src/auth`. → Task 2 `tsc` + app start.

---

### Task 1: `EmailService` with `sendEmailConfirmation`

**Files:**
- Create: `src/shared/mails/verify-email.mail.ts` (moved `VerifyEmailMail`)
- Create: `src/shared/services/email.ts`
- Test: `src/shared/services/email.spec.ts`

**Interfaces:**
- Produces:
  - `export interface VerifyEmailData { url: string }`
  - `export class VerifyEmailMail implements Mailable<VerifyEmailData>`: `render({ url })` returns `{ subject: "Confirme o Seu Email", template: "confirm-mail", context: { url } }` (same body as today, `@Injectable()` kept).
  - `export interface EmailConfirmationInput { to: string; url: string }`
  - `@Injectable() export class EmailService { constructor(mailer: Mailer); sendEmailConfirmation(input: EmailConfirmationInput): Promise<void> }`

- [ ] **Step 1: Write the failing test** in `src/shared/services/email.spec.ts`

Structure per `specs/TEST.md` §5: `Test.createTestingModule` with `EmailService` and `{ provide: Mailer, useValue: mailer }`, mocks rebuilt in `beforeEach`, `vi.clearAllMocks()` in `afterEach`. Mock factory:

```ts
const createMailerMock = () => ({
	send: vi.fn() as unknown as MockedFunction<Mailer["send"]>,
});
```

`describe("EmailService") > describe("sendEmailConfirmation")`:

```ts
it("should send the verify email mail to the recipient with only the url when called", async () => {
	mailer.send.mockResolvedValue({ messageId: "<id@x>", accepted: ["user@example.com"], attempts: 1 });

	await service.sendEmailConfirmation({ to: "user@example.com", url: "https://app.test/verify-email?token=abc" });

	expect(mailer.send).toHaveBeenCalledWith(VerifyEmailMail, {
		to: "user@example.com",
		data: { url: "https://app.test/verify-email?token=abc" },
	});
});

it("should reject with the mailer error when sending fails", async () => {
	const error = new Error("Resend timeout");
	mailer.send.mockRejectedValue(error);

	await expect(
		service.sendEmailConfirmation({ to: "user@example.com", url: "https://app.test/verify-email?token=abc" }),
	).rejects.toBe(error);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/shared/services/email.spec.ts`
Expected: FAIL — cannot resolve `./email.js` / `../mails/verify-email.mail.js`.

- [ ] **Step 3: Create `src/shared/mails/verify-email.mail.ts`** with `VerifyEmailData` and `VerifyEmailMail` as in Interfaces (copy the class from `src/auth/providers/email-verification.mailer.ts`, typed on `VerifyEmailData` instead of `EmailVerificationLink`).

- [ ] **Step 4: Implement `EmailService.sendEmailConfirmation({ to, url }): Promise<void>`** in `src/shared/services/email.ts`: `await this.mailer.send(VerifyEmailMail, { to, data: { url } })`; do not catch.

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run src/shared/services/email.spec.ts`
Expected: 2 passed.

- [ ] **Step 6: Coverage**

Run: `npx vitest run src/shared/services/email.spec.ts --coverage`
Expected: `email.ts` 100% lines.

- [ ] **Step 7: Commit**

```bash
git add -- src/shared/mails/verify-email.mail.ts src/shared/services/email.ts src/shared/services/email.spec.ts
git commit -m "feat: add shared EmailService for transactional email" -- src/shared/mails/verify-email.mail.ts src/shared/services/email.ts src/shared/services/email.spec.ts
```

### Task 2: Wire `EmailService` into `SharedModule` and the auth handler

**Files:**
- Modify: `src/shared/shared.module.ts`
- Modify: `src/auth/providers/email-verification.mailer.ts`

**Interfaces:**
- Consumes: `EmailService.sendEmailConfirmation({ to, url })` from Task 1.
- Produces: `SharedModule` exports `EmailService` (alongside `CredentialService`, `SubscriptionLifecycleService`).

- [ ] **Step 1: Register and export** `EmailService` in `SharedModule` (`providers` and `exports`). `Mailer` is global (`MailModule` is `isGlobal` by default), so no import is needed.

- [ ] **Step 2: Delegate in `EmailVerificationMailer`**: delete the `VerifyEmailMail` class from this file; replace the `Mailer` constructor dependency with `EmailService`; `send(link)` becomes `await this.emailService.sendEmailConfirmation({ to: link.email, url: link.url })`. `markVerified` is unchanged.

- [ ] **Step 3: Verify nothing else imports the old class**

Run: `grep -rn "VerifyEmailMail" src`
Expected: only `src/shared/mails/verify-email.mail.ts` and `src/shared/services/email.ts` (+ its spec).

- [ ] **Step 4: Full checks**

Run, all must pass:
```bash
npm test
npm run lint
npx tsc --noEmit
```
If an unrelated spec fails, stop and report it (AGENTS.md) — do not fix it.

- [ ] **Step 5: Manual check (Review Focus 3 & 4)**

Unset `RESEND_API_KEY` so `LogMailTransport` is used, start the API, `POST /auth/register` with a new email. Expected: the app starts with no DI/circular errors and the log shows one mail to that address with subject `Confirme o Seu Email` and the `/verify-email?token=` link.

- [ ] **Step 6: Commit**

```bash
git add -- src/shared/shared.module.ts src/auth/providers/email-verification.mailer.ts
git commit -m "refactor: send email confirmation through shared EmailService" -- src/shared/shared.module.ts src/auth/providers/email-verification.mailer.ts
```
