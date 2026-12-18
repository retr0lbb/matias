# Env validation (zod + ConfigModule)

Status: design, awaiting approval — 2026-12-18

## Why

`.env.example` mixes current, legacy and dead variables, and nothing validates the env at boot:
required values fail late (`getOrThrow` when a service is built), raw `process.env` reads in
`app.module.ts` fail silently (`Contato <undefined>`, `undefined/verify-email`, emails logged
instead of sent). Goal: one zod schema as the single source of truth, the app refuses to boot
with a clear list of problems, and `.env.example` mirrors the schema. Production (the VPS) is the
priority; dev is more lenient.

## Goals

- `src/config/env.ts`: zod 4 schema, `type Env = z.infer<...>`, `validateEnv(raw)` for `ConfigModule`.
- Strict in `NODE_ENV=production`, lenient elsewhere (`development` default, `test` = lenient).
- All `src/` reads go through `ConfigService<Env, true>` (typed, `{ infer: true }`); no raw `process.env` in `src/`.
- `pnpm env:check [file]` validates a dotenv file against the same schema and prints every problem at once (to run on the VPS before restarting).
- `.env.example` rewritten, grouped by section, one comment per var.

## Non-goals

- No grouped config class (`config.asaas.apiKey`) — approach C rejected.
- No new behavior for features (except the dev/prod rules below); the REGRET_URL feature itself is not built here, only its var.
- Not touching unrelated specs. If the 3 ConfigService specs (payment, token-cipher, google-integration) break, stop and ask.

## Approaches

- **A (picked): schema in `ConfigModule.forRoot({ validate })`, services inject `ConfigService<Env, true>`.**
  Smallest diff, Nest-native, existing specs keep mocking `getOrThrow`.
- B: Fastify style `export const env = parse(process.env)` — rejected: parse at import makes every unit test need a full env, breaks DI-based specs.
- C: typed `AppConfig` class with groups — rejected: rewrites every service and spec for 20 vars.

## Variables

| Var                                                | Dev / test                              | Production                                  | Validation                               |
| -------------------------------------------------- | --------------------------------------- | ------------------------------------------- | ---------------------------------------- |
| `NODE_ENV`                                         | default `development`                   | `production`                                | enum `development \| test \| production` |
| `PORT`                                             | default 3000                            | default 3000                                | coerce int, positive                     |
| `DATABASE_URL`                                     | required                                | required                                    | url, `postgres(ql)://`                   |
| `GEMINI_API_KEY`                                   | required                                | required                                    | non-empty                                |
| `EMBEDDING_TOKENS_PER_MINUTE`                      | default 30000                           | default 30000                               | coerce int, positive                     |
| `APP_URL`                                          | required                                | required + https, no localhost              | url, trailing `/` stripped               |
| `FRONTEND_URL` (was `EMAIL_FRONTEND_URL_REDIRECT`) | required                                | required + https, no localhost              | url, trailing `/` stripped               |
| `REGRET_URL` (new)                                 | required                                | required + https, no localhost              | url                                      |
| `GOOGLE_CLIENT_ID`                                 | required                                | required                                    | non-empty                                |
| `GOOGLE_CLIENT_SECRET`                             | required                                | required                                    | non-empty                                |
| `GOOGLE_REDIRECT_URL`                              | required                                | required + https, no localhost              | url, must contain `:provider`            |
| `GOOGLE_TOKEN_ENC_KEY`                             | required                                | required                                    | base64 decoding to exactly 32 bytes      |
| `ASAAS_API_KEY`                                    | required                                | required, must not start with `$aact_hmlg_` | non-empty                                |
| `ASAAS_API_URL`                                    | default sandbox URL                     | required, must not be sandbox               | url, trailing `/` stripped               |
| `ASAAS_WEBHOOK_TOKEN`                              | optional (webhooks rejected, as today)  | required                                    | 32–255 chars, no spaces                  |
| `RESEND_API_KEY`                                   | optional (missing → `LogMailTransport`) | required                                    | non-empty                                |
| `EMAIL_FROM` (was `EMAIL_DOMAIN`)                  | required                                | required                                    | email                                    |

Empty strings are treated as missing. Unknown keys are ignored (zod strips them), so leftovers on
the VPS don't crash. Prod-only rules run in a `superRefine` keyed on `NODE_ENV`.

Removed: `CHEAP_PROVIDER_KEY`, `EXPENSIVE_PROVIDER_KEY`, `ASAAS_WALLET_ID` (never read).
Kept in `.env.example` but not in the schema (Docker-only): `PGADMIN_DEFAULT_EMAIL`, `PGADMIN_DEFAULT_PASSWORD`.

## Code changes

- `src/config/env.ts` — schema, `Env`, `validateEnv` (throws one error listing every issue as `KEY: message`).
- `src/app.module.ts` — `ConfigModule.forRoot({ isGlobal: true, validate: validateEnv })`;
  `MailModule.forRootAsync` and `AuthenticationModule.forRootAsync` with `inject: [ConfigService]`;
  delete `oidcCallbackUrl()`; email verification URL = `${FRONTEND_URL}/verify-email`;
  `from: \`Contato <${EMAIL_FROM}>\``; transport = Resend when key present, else log (only reachable in dev).
- `src/main.ts` — `app.get(ConfigService).get("PORT", { infer: true })`.
- Services (`embedding.service.ts`, `payment.service.ts`, `token-cipher.ts`, `google-integration.service.ts`, `gemini.client.ts`)
  — `ConfigService<Env, true>`, keep `getOrThrow`/`get` with `{ infer: true }`; drop in-code fallbacks
  (`TOKENS_PER_MINUTE`, `ASAAS_SANDBOX_URL`) now that the schema owns defaults.
- `drizzle.config.ts` — validate only `DATABASE_URL` (via `envSchema.pick`) so migrations don't need every key.
- `scripts/env-check.ts` + `package.json` script `env:check` — loads the given file (default `.env`) with
  `process.loadEnvFile`/dotenv into an object, runs `envSchema.safeParse`, prints issues, exits 1 on failure.
  Honors `NODE_ENV` from the file or the shell (`NODE_ENV=production pnpm env:check .env.prod`).
- `.env.example` — sections: APP, DB, AI, GOOGLE, PAYMENT (Asaas), EMAIL, DOCKER-ONLY; each var commented with
  required/optional and the dev vs prod rule.
- `.github/workflows/ci.yaml` (e2e job) — add fake values for the required vars if the e2e boots `AppModule`.

## Tests

- New `src/config/env.spec.ts` for the schema: each required var missing → error; defaults applied;
  dev optional vars; each prod-only rule (sandbox URL, sandbox key, http/localhost, missing Resend/webhook token);
  `:provider` rule; 32-byte key rule; trailing-slash stripping.
- Existing ConfigService specs: expected to pass unchanged; if not, stop and ask (AGENTS.md).
- Checks: `npx vitest run src/config/env.spec.ts`, `npm test`, `npm run lint`, `npx tsc --noEmit`.

## Rollout (VPS)

Same deploy must update the VPS env: rename `EMAIL_DOMAIN`→`EMAIL_FROM`,
`EMAIL_FRONTEND_URL_REDIRECT`→`FRONTEND_URL`, add `REGRET_URL`, `EMBEDDING_TOKENS_PER_MINUTE`,
ensure `GOOGLE_REDIRECT_URL` contains `:provider`, `NODE_ENV=production` (already set by the Dockerfile).
Run `pnpm env:check` against the VPS env before restarting.

## Left to the builder

- Exact error message wording; whether `env:check` uses `node:process.loadEnvFile` or `dotenv` (prefer whatever is already installed).
- Whether the CI e2e boots `AppModule` (only then add fake vars).
