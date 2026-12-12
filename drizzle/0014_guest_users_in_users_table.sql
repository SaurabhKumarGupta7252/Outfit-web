-- Unified user identity: guest users get a shadow row in the users table so admins
-- can see and filter them alongside registered users. Guests can also purchase credits
-- without signing up — their shadow user_id links to purchases and transactions.

-- 1. Add kind column: 'user' for registered accounts, 'guest' for device-only sessions.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "kind" varchar(8) NOT NULL DEFAULT 'user';
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_kind_check" CHECK ("kind" IN ('user', 'guest'));
--> statement-breakpoint

-- 2. Make email nullable — guest users have no email.
--    The UNIQUE constraint still works: NULLs don't conflict in PostgreSQL.
ALTER TABLE "users" ALTER COLUMN "email" DROP NOT NULL;
--> statement-breakpoint

-- 3. Link each guest user row back to its guest_session (1:1).
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "guest_session_id" uuid UNIQUE
  REFERENCES "guest_sessions"("id") ON DELETE SET NULL;
--> statement-breakpoint

-- 4. Index for fast admin filtering and guest_session lookups.
CREATE INDEX IF NOT EXISTS "users_kind_idx" ON "users" ("kind", "created_at" DESC);
--> statement-breakpoint

-- 5. Backfill: create a shadow user row for every active guest session that doesn't have one.
INSERT INTO "users" ("kind", "guest_session_id", "created_at")
SELECT 'guest', gs.id, gs.created_at
  FROM "guest_sessions" gs
 WHERE gs.status = 'active'
   AND NOT EXISTS (SELECT 1 FROM "users" u WHERE u.guest_session_id = gs.id)
ON CONFLICT ("guest_session_id") DO NOTHING;
