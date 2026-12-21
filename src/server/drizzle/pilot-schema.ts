// Wave 0C proof only. Wave 0B will replace this projection with the generated schema.
import { pgTable, text, uuid } from "drizzle-orm/pg-core";

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey(),
  timezone: text("timezone").notNull(),
});
