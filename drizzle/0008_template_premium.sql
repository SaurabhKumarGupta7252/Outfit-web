-- Premium flag for templates, set from the admin panel. The app shows a "Premium" tag
-- on these looks; it does not change what a generation costs.
ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "is_premium" boolean NOT NULL DEFAULT false;
