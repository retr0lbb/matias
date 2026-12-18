# Env Validation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One zod schema validates the whole env at boot (strict in production, lenient in dev/test), every `src/` read is typed through `ConfigService<Env, true>`, and `env:check` validates a VPS env before restart.

**Architecture:** `src/config/env.ts` owns the schema, the `Env` type and `validateEnv`, plugged into `ConfigModule.forRoot({ validate })`. Mail and Authentication move to `forRootAsync` with `inject: [ConfigService]`. A compiled entry `src/config/env-check.ts` reuses the schema so it ships inside the Docker image.

**Tech Stack:** NestJS 12, `@nestjs/config` 12.0.1, zod 4, Vitest, Node 24 (ESM, `nodenext`, `.js` import suffixes).

**Spec:** `specs/env-validation.md`

## Global Constraints

- Vitest `vi.*` API only; type-only imports from `vitest`; test names `should <result> when <condition>`; `vi.clearAllMocks()` in `afterEach` (AGENTS.md).
- Only new spec in scope: `src/config/env.spec.ts`. The existing specs `payment.service.spec.ts`, `token-cipher.spec.ts`, `google-integration.service.spec.ts` must pass **unchanged**; if one breaks, stop and ask.
- Do not edit `.env` / `.env.prod` without asking the user (they hold secrets); report the renames they need instead.
- No commits unless the user asks. When asked, commit by path (`git commit -- <paths>`), message ending with the attribution line from the session.
- `NODE_ENV`: enum `development | test | production`, default `development`. Prod rules apply only to `production`.
- Empty strings count as missing; string values are trimmed.
- Sandbox URL constant: `https://api-sandbox.asaas.com/v3`. Sandbox key prefix: `$aact_hmlg_`.
- Done = `npx vitest run src/config/env.spec.ts`, `npm test`, `npm run lint`, `npx tsc --noEmit` all pass.

## Review Focus

1. A blank line like `GOOGLE_CLIENT_ID=` (how `.env.example` ships) must fail as "required", not pass as an empty string. → Task 1 test.
2. `FRONTEND_URL=https://x.com/` must not produce `//verify-email`. → Task 1 test (trailing slash stripped).
3. `NODE_ENV=prod` (typo) must fail, not silently fall back to lenient mode. → Task 1 test.
4. `RESEND_API_KEY= key` (leading space, as in today's example) must be accepted as `key`. → Task 1 test.
5. `GOOGLE_TOKEN_ENC_KEY` with non-base64 characters must fail even if `Buffer.from` would decode 32 bytes from it. → Task 1 test.

## Deviation from spec (to confirm with the user)

`PaymentService` keeps its `ASAAS_SANDBOX_URL` fallback and trailing-slash strip: `payment.service.spec.ts` asserts that behavior with `ASAAS_API_URL` unset (lines 152–160), and that spec is out of scope. The fallback is redundant at runtime (the schema already defaults it) but harmless. `EmbeddingService` has no spec, so its fallback is removed as designed.

---

### Task 1: Schema, `Env` type, `validateEnv`

**Files:**
- Create: `src/config/env.ts`
- Test: `src/config/env.spec.ts`

**Interfaces:**
- Produces:
  - `export const ASAAS_SANDBOX_URL = "https://api-sandbox.asaas.com/v3"`
  - `export const envSchema` — zod object (with prod `superRefine`)
  - `export type Env = z.output<typeof envSchema>`
  - `export function validateEnv(raw: Record<string, unknown>): Env` — throws `Error` whose message starts `Invalid environment variables:` followed by one line per issue, `  KEY: message`
  - `export function formatEnvIssues(error: z.ZodError): string` — the per-issue lines, shared with Task 4

- [ ] **Step 1: Write the failing tests** in `src/config/env.spec.ts`. Helpers in the file: `devEnv()` returns a complete valid dev env (all required vars from the spec table, `GOOGLE_TOKEN_ENC_KEY = Buffer.alloc(32, 1).toString("base64")`, `GOOGLE_REDIRECT_URL = "http://localhost:3000/auth/oidc/:provider/callback"`); `prodEnv()` returns a valid prod env (`NODE_ENV: "production"`, https non-localhost URLs, `ASAAS_API_URL: "https://api.asaas.com/v3"`, `ASAAS_API_KEY: "$aact_prod_x"`, `ASAAS_WEBHOOK_TOKEN` of 32 chars, `RESEND_API_KEY` set). One `describe("validateEnv")`, nested `describe`s per concern:

  - defaults: `should apply PORT 3000, EMBEDDING_TOKENS_PER_MINUTE 30000, NODE_ENV development and the sandbox ASAAS_API_URL when they are unset`
  - coercion: `should return numbers when PORT and EMBEDDING_TOKENS_PER_MINUTE are numeric strings` (`"8080"` → `8080`); `should throw when EMBEDDING_TOKENS_PER_MINUTE is not a positive integer` (`"0"`, `"abc"`)
  - required (parameterized `it.each` over every always-required key: `DATABASE_URL, GEMINI_API_KEY, APP_URL, FRONTEND_URL, REGRET_URL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URL, GOOGLE_TOKEN_ENC_KEY, ASAAS_API_KEY, EMAIL_FROM`): `should throw naming %s when it is missing`, and `should throw naming %s when it is an empty string` — assert `toThrow(new RegExp(\`^\\s+${key}:\`, "m"))`
  - aggregation: `should list every invalid key in one error when several are missing`
  - trimming: `should trim values when they have surrounding spaces` (`RESEND_API_KEY: " key"` → `"key"`)
  - URLs: `should strip trailing slashes when FRONTEND_URL, APP_URL or ASAAS_API_URL end with /`; `should throw when DATABASE_URL is not a postgres URL` (`"mysql://x"`)
  - `GOOGLE_REDIRECT_URL`: `should throw when it does not contain :provider` (`.../google/callback`)
  - `GOOGLE_TOKEN_ENC_KEY`: `should throw when it decodes to fewer than 32 bytes` (16 bytes); `should throw when it contains non-base64 characters` (`"!".repeat(44)`)
  - `EMAIL_FROM`: `should throw when it is not an email address` (`"resend.dev"`)
  - `ASAAS_WEBHOOK_TOKEN`: `should throw when it is shorter than 32 chars or contains spaces`
  - `NODE_ENV`: `should throw when it is not development, test or production` (`"prod"`)
  - dev leniency: `should accept a missing RESEND_API_KEY and ASAAS_WEBHOOK_TOKEN when NODE_ENV is development`; same for `test`
  - prod rules (start from `prodEnv()`): `should accept a complete production env`; `should throw naming RESEND_API_KEY / ASAAS_WEBHOOK_TOKEN when missing in production`; `should throw naming ASAAS_API_URL when it is unset or the sandbox URL in production`; `should throw naming ASAAS_API_KEY when it starts with $aact_hmlg_ in production`; `it.each` over `APP_URL, FRONTEND_URL, REGRET_URL, GOOGLE_REDIRECT_URL`: `should throw naming %s when it uses http in production`, `should throw naming %s when it points at localhost in production` (also `127.0.0.1`)
  - unknown keys: `should drop keys not in the schema when they are present` (`CHEAP_PROVIDER_KEY` absent from the result)

- [ ] **Step 2: Run to verify it fails**
  Run: `npx vitest run src/config/env.spec.ts` — Expected: FAIL, cannot resolve `./env.js`.

- [ ] **Step 3: Implement `src/config/env.ts`.** Build fields from small helpers: `str()` = preprocess (trim; `""` → `undefined`) then `z.string()`; `url()` = `str()` piped into `z.url()` with trailing `/+$` stripped. Prod rules live in one `superRefine` on the object, keyed on `NODE_ENV === "production"`, each issue with `path: [KEY]`. Base64 check: regex `^[A-Za-z0-9+/]+={0,2}$` then `Buffer.from(v, "base64").length === 32`. `validateEnv` uses `safeParse` and throws `new Error("Invalid environment variables:\n" + formatEnvIssues(error))`; `formatEnvIssues` emits `  ${issue.path.join(".")}: ${issue.message}` per issue.

- [ ] **Step 4: Run to verify it passes**
  Run: `npx vitest run src/config/env.spec.ts --coverage` — Expected: all pass, `env.ts` lines/branches ≥ 95%.

### Task 2: Wire `ConfigModule`, Mail, Authentication, `main.ts`

**Files:**
- Modify: `src/app.module.ts`, `src/main.ts`

**Interfaces:**
- Consumes: `validateEnv`, `Env` from `./config/env.js`

- [ ] **Step 1: `app.module.ts`**
  - `ConfigModule.forRoot({ isGlobal: true, validate: validateEnv })`.
  - `MailModule.forRootAsync({ inject: [ConfigService], useFactory: (config: ConfigService<Env, true>) => …})`: transport `ResendTransport({ apiKey, timeout: 10_000 })` when `RESEND_API_KEY` is set, else `LogMailTransport` (drop the "test only" comment; comment that only dev can reach it); `from: \`Contato <${EMAIL_FROM}>\``.
  - `DrizzleModule` factory: `ConfigService<Env, true>`, `get("DATABASE_URL", { infer: true })`.
  - `AuthenticationModule.forRoot(...)` → `forRootAsync({ inject: [ConfigService], useFactory })` returning the same options; `emailVerification.url = \`${FRONTEND_URL}/verify-email\``; `oidc.callbackUrl = GOOGLE_REDIRECT_URL` as-is; `redirectAfterLogin = APP_URL`; Google `clientId`/`clientSecret` from config.
  - Delete `oidcCallbackUrl()` and its doc comment. `grep -n "process.env" src/app.module.ts` must print nothing.
- [ ] **Step 2: `main.ts`** — `app.listen(app.get(ConfigService<Env, true>).get("PORT", { infer: true }))` (use `app.get(ConfigService)` typed via a local `const config: ConfigService<Env, true>`).
- [ ] **Step 3: Verify**
  Run: `npx tsc --noEmit` — Expected: no errors. Run: `npm test` — Expected: pass.
  Then `pnpm build && node dist/main.js` with the local `.env` — Expected: boot fails listing `FRONTEND_URL`, `EMAIL_FROM`, `REGRET_URL` (renames not yet applied). This proves validation runs at boot. Report it to the user; don't edit `.env`.

### Task 3: Typed services

**Files:**
- Modify: `src/ai/gemini.client.ts`, `src/rag/embedding.service.ts`, `src/payment/payment.service.ts`, `src/classroom/token-cipher.ts`, `src/classroom/google-integration.service.ts`

**Interfaces:**
- Consumes: `Env` (type import) from `../config/env.js`

- [ ] **Step 1:** In each file, change the constructor parameter to `ConfigService<Env, true>` and every read to `getOrThrow("KEY", { infer: true })` / `get("KEY", { infer: true })`, dropping the `<string>` generics. Keep `getOrThrow` where it is used today (the specs mock it).
  - `embedding.service.ts`: `tokensPerMinute = config.get("EMBEDDING_TOKENS_PER_MINUTE", { infer: true })`; delete the `TOKENS_PER_MINUTE` constant.
  - `payment.service.ts`: types only; keep the `ASAAS_SANDBOX_URL` fallback, the slash strip and `|| undefined` (see Deviation).
  - `token-cipher.ts`: keep the 32-byte check (defense in depth for direct construction in tests).
- [ ] **Step 2: Verify**
  Run: `npx vitest run src/payment src/classroom` — Expected: pass with no spec edits. If any fails, stop and ask.
  Run: `npx tsc --noEmit && npm run lint` — Expected: clean (watch `typescript(unbound-method)`).

### Task 4: `env:check` and `drizzle.config.ts`

**Files:**
- Create: `src/config/env-check.ts`
- Modify: `package.json`, `drizzle.config.ts`

**Interfaces:**
- Consumes: `envSchema`, `formatEnvIssues` from `./env.js`

- [ ] **Step 1: `src/config/env-check.ts`** — top-level script, no Nest. Input: optional `process.argv[2]` file path → read with `readFileSync` and parse with `util.parseEnv` (handles quotes); no argument → use `process.env`. `NODE_ENV` precedence: shell, then file. On success print `env OK (<NODE_ENV>)` and exit 0; on failure print `Invalid environment variables:` plus `formatEnvIssues` and exit 1.
- [ ] **Step 2: `package.json`** script `"env:check": "node dist/config/env-check.js"` (it ships in `dist/`, so on the VPS: `docker compose -f docker-compose.prod.yaml run --rm backend node dist/config/env-check.js`, which validates the container env from `.env.prod`).
- [ ] **Step 3: `drizzle.config.ts`** — validate only `DATABASE_URL` inline with zod (`z.string().regex(/^postgres(ql)?:\/\//)`) and throw a clear message. Don't import from `src/`: drizzle-kit runs in the Docker migrate stage with its own loader.
- [ ] **Step 4: Verify**
  `pnpm build && node dist/config/env-check.js .env.example` — Expected: exit 1 listing the blank required keys.
  `NODE_ENV=production node dist/config/env-check.js .env.prod` — Expected: lists only the renamed or new keys (`FRONTEND_URL`, `EMAIL_FROM`, `REGRET_URL`) and anything else prod is missing; report the output to the user.
  `npx drizzle-kit check` — Expected: no config error.

### Task 5: `.env.example` and final checks

**Files:**
- Modify: `.env.example`

- [ ] **Step 1:** Rewrite `.env.example` in sections `APP`, `DB`, `AI`, `GOOGLE`, `PAYMENT (Asaas)`, `EMAIL`, `DOCKER-ONLY (not read by the app)`. Every schema key appears once. Each var gets a one-line comment: required / optional, the default, and any dev-vs-prod rule. Keep the useful existing notes (single quotes around the `$` key, the webhook header name, `openssl rand -base64 32`, the `:provider` callback). Removed: `CHEAP_PROVIDER_KEY`, `EXPENSIVE_PROVIDER_KEY`, `ASAAS_WALLET_ID`. Example values must be safe dev values, never secrets.
- [ ] **Step 2: Cross-check** — every key in `envSchema.shape` appears in `.env.example` and vice versa (except DOCKER-ONLY): `node -e` one-liner or manual diff.
- [ ] **Step 3: Full checks** — `npx vitest run src/config/env.spec.ts`, `npm test`, `npm run lint`, `npx tsc --noEmit`. All pass.
- [ ] **Step 4: Report to user** — the VPS/local env changes needed: rename `EMAIL_DOMAIN`→`EMAIL_FROM` and `EMAIL_FRONTEND_URL_REDIRECT`→`FRONTEND_URL`, add `REGRET_URL` and `EMBEDDING_TOKENS_PER_MINUTE`, confirm `GOOGLE_REDIRECT_URL` contains `:provider`, remove the 3 dead keys (optional), then run `env:check` before restarting.
