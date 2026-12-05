-- The body area the user chose for a generation ("fit zone" in the app). It is sent to
-- Magic Hour as garment_type. NULL means "auto": use the template's own garment_type.
ALTER TABLE "generations" ADD COLUMN IF NOT EXISTS "garment_type" varchar(16);
--> statement-breakpoint
ALTER TABLE "generations" DROP CONSTRAINT IF EXISTS "generations_garment_type_check";
--> statement-breakpoint
ALTER TABLE "generations" ADD CONSTRAINT "generations_garment_type_check"
  CHECK ("garment_type" IS NULL OR "garment_type" IN ('entire_outfit', 'upper_body', 'lower_body'));
