CREATE TABLE "account_exclusion_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"token_hash" varchar NOT NULL,
	"expires_in" timestamp NOT NULL,
	"used_in" timestamp
);
--> statement-breakpoint
CREATE INDEX "token_hash_index" ON "account_exclusion_requests" ("token_hash");