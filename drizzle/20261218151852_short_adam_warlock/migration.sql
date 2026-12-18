CREATE TYPE "account_status_enum" AS ENUM('ACTIVE', 'INACTIVE');--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "account_status" "account_status_enum" DEFAULT 'ACTIVE'::"account_status_enum";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "updated_at" timestamp DEFAULT now();