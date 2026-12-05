-- Home screen banners: four fixed slots the admin fills from the web panel.
-- Slot 1 is shown first. Each banner has its own private Cloudinary image, served
-- through /api/v1/home/banners/:slot/image, and an optional tap action.
CREATE TABLE "home_banners" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "slot" smallint NOT NULL,
  "title" varchar(80),
  "subtitle" varchar(160),
  "cta_label" varchar(40),
  "action_type" varchar(16) NOT NULL DEFAULT 'none',
  "action_value" text,
  "is_active" boolean NOT NULL DEFAULT false,
  "image_public_id" text,
  "image_format" varchar(16),
  "image_mime_type" varchar(64),
  "image_width" integer,
  "image_height" integer,
  "image_updated_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "home_banners_slot_check" CHECK ("slot" BETWEEN 1 AND 4),
  -- Deferrable so two banners can swap slots in a single UPDATE.
  CONSTRAINT "home_banners_slot_unique" UNIQUE ("slot") DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT "home_banners_action_check" CHECK (
    ("action_type" = 'none' AND "action_value" IS NULL)
    OR ("action_type" IN ('category', 'template', 'url') AND "action_value" IS NOT NULL)
  ),
  -- A banner can only be live once it has an image.
  CONSTRAINT "home_banners_active_needs_image" CHECK (NOT "is_active" OR "image_public_id" IS NOT NULL)
);
--> statement-breakpoint
INSERT INTO "home_banners" ("slot") VALUES (1), (2), (3), (4);
