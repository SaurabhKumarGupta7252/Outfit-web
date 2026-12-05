-- Reports users file against a generated look ("Report image" in the app), and how the
-- admin closed them. A report keeps a snapshot of the look so the evidence survives even
-- if the generation or its images are deleted later.
CREATE TABLE IF NOT EXISTS "generation_reports" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "generation_id" uuid REFERENCES "generations"("id") ON DELETE SET NULL,
  "user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "guest_session_id" uuid REFERENCES "guest_sessions"("id") ON DELETE SET NULL,
  "reason" varchar(24) NOT NULL,
  "details" text,
  "snapshot" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "status" varchar(16) NOT NULL DEFAULT 'open',
  "resolution" varchar(24),
  "refunded_credits" integer NOT NULL DEFAULT 0,
  "admin_note" text,
  "reviewed_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "closed_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "generation_reports_reason_check" CHECK ("reason" IN
    ('wrong_result', 'offensive', 'misleading', 'privacy', 'copyright', 'other')),
  CONSTRAINT "generation_reports_status_check" CHECK ("status" IN ('open', 'in_review', 'resolved', 'dismissed')),
  CONSTRAINT "generation_reports_resolution_check" CHECK ("resolution" IS NULL OR "resolution" IN
    ('image_hidden', 'credits_refunded', 'hidden_and_refunded', 'no_action')),
  CONSTRAINT "generation_reports_details_length" CHECK ("details" IS NULL OR char_length("details") <= 1000),
  CONSTRAINT "generation_reports_refund_non_negative" CHECK ("refunded_credits" >= 0),
  -- Closed reports always have a close time and a resolution; open ones have neither.
  CONSTRAINT "generation_reports_closed_consistent" CHECK (
    ("status" IN ('resolved', 'dismissed')) = ("closed_at" IS NOT NULL)
    AND ("status" IN ('resolved', 'dismissed')) = ("resolution" IS NOT NULL)
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "generation_reports_status_idx" ON "generation_reports" ("status", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "generation_reports_generation_idx" ON "generation_reports" ("generation_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "generation_reports_user_idx" ON "generation_reports" ("user_id", "created_at" DESC);
--> statement-breakpoint
-- One active (open or in review) report per look per reporter; reporting again updates it.
CREATE UNIQUE INDEX IF NOT EXISTS "generation_reports_one_active" ON "generation_reports"
  ("generation_id", (COALESCE("user_id"::text, "guest_session_id"::text)))
  WHERE "status" IN ('open', 'in_review');
