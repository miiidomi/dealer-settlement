CREATE TABLE promotion_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE
);
--> statement-breakpoint
ALTER TABLE merchants ADD COLUMN promotion_items TEXT;
