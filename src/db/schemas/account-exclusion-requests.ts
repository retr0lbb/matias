import { index, pgTable, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { userTable } from "./user.js";

export const accountExclusionRequestTable = pgTable(
	"account_exclusion_requests",
	{
		id: uuid().defaultRandom().primaryKey().notNull(),
		userId: uuid().references(() => userTable.id),
		tokenHash: varchar("token_hash").notNull(),
		expiresAt: timestamp("expires_at").notNull(),
		usedIn: timestamp("used_in"),
	},
	(table) => [index("token_hash_index").on(table.tokenHash)],
);
