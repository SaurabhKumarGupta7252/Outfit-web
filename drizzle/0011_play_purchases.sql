-- Google Play credit purchases.
--  * credit_packages are the plans the admin manages (product id must match a Play Console
--    in-app product; Google Play sets the price). badge/description are shown in the app.
--  * purchases records every purchase token the app sends, what Google said about it, and
--    whether credits were added or taken back (refund/chargeback).
ALTER TABLE "credit_packages" ADD COLUMN IF NOT EXISTS "badge" varchar(24);
--> statement-breakpoint
ALTER TABLE "credit_packages" ADD COLUMN IF NOT EXISTS "description" varchar(120);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "purchases" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "wallet_id" uuid REFERENCES "wallets"("id") ON DELETE SET NULL,
  "package_id" uuid REFERENCES "credit_packages"("id") ON DELETE SET NULL,
  "product_id" varchar(64) NOT NULL,
  "credits" integer NOT NULL,
  "purchase_token" text NOT NULL,
  "order_id" text,
  "status" varchar(16) NOT NULL DEFAULT 'pending',
  "play_state" jsonb,
  "error_code" varchar(64),
  "error_message" text,
  "credited_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "revoked_credits" integer NOT NULL DEFAULT 0,
  "admin_note" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "purchases_token_unique" UNIQUE ("purchase_token"),
  CONSTRAINT "purchases_status_check" CHECK ("status" IN ('pending', 'credited', 'failed', 'revoked')),
  CONSTRAINT "purchases_credits_positive" CHECK ("credits" > 0),
  CONSTRAINT "purchases_revoked_non_negative" CHECK ("revoked_credits" >= 0),
  CONSTRAINT "purchases_credited_has_time" CHECK ("status" <> 'credited' OR "credited_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchases_user_idx" ON "purchases" ("user_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchases_status_idx" ON "purchases" ("status", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchases_order_idx" ON "purchases" ("order_id");
