-- Admin controls for generated images: hide from user view or delete permanently.
ALTER TABLE "generations"
  ADD COLUMN "admin_hidden" boolean NOT NULL DEFAULT false,
  ADD COLUMN "admin_hidden_at" timestamp with time zone,
  ADD COLUMN "admin_hidden_reason" text;
