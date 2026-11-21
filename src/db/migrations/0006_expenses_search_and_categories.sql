-- Trigram index for case-insensitive substring search (must match the repository expression).
CREATE INDEX IF NOT EXISTS "expenses_search_trgm_idx" ON "expenses"
  USING gin ((coalesce("description", '') || ' ' || coalesce("merchant", '') || ' ' || coalesce("notes", '')) gin_trgm_ops)
  WHERE "deleted_at" IS NULL;
--> statement-breakpoint
-- Built-in categories (user_id NULL), shared by all users.
INSERT INTO "expense_categories" ("user_id", "slug", "name") VALUES
  (NULL, 'food', 'Food & dining'),
  (NULL, 'groceries', 'Groceries'),
  (NULL, 'transport', 'Transport'),
  (NULL, 'rent', 'Rent & housing'),
  (NULL, 'utilities', 'Utilities'),
  (NULL, 'shopping', 'Shopping'),
  (NULL, 'health', 'Health'),
  (NULL, 'entertainment', 'Entertainment'),
  (NULL, 'travel', 'Travel'),
  (NULL, 'subscriptions', 'Subscriptions'),
  (NULL, 'education', 'Education'),
  (NULL, 'other', 'Other')
ON CONFLICT ON CONSTRAINT "expense_categories_user_slug_uq" DO NOTHING;
