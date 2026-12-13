-- Provider fallback: a generation keeps one credit reservation while the backend may try
-- several image providers (Magic Hour, YouCam). Each attempt is recorded, and a failed
-- attempt can send the generation back to RESERVED so the next provider picks it up.
-- Hand-written migration (uses PL/pgSQL). Do not regenerate with drizzle-kit.

ALTER TABLE "generations"
  ADD COLUMN "provider_attempts" jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
-- Same as 0003, plus SUBMITTED | PROCESSING -> RESERVED for switching to another provider.
CREATE OR REPLACE FUNCTION "generations_check_transition"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NOT (
       (OLD.status = 'PENDING'    AND NEW.status IN ('RESERVED', 'FAILED'))
    OR (OLD.status = 'RESERVED'   AND NEW.status IN ('SUBMITTED', 'REFUNDED'))
    OR (OLD.status = 'SUBMITTED'  AND NEW.status IN ('PROCESSING', 'COMPLETED', 'REFUNDED', 'RESERVED'))
    OR (OLD.status = 'PROCESSING' AND NEW.status IN ('COMPLETED', 'REFUNDED', 'RESERVED'))
    OR (OLD.status = 'FAILED'     AND NEW.status = 'REFUNDED')
  ) THEN
    RAISE EXCEPTION 'INVALID_GENERATION_TRANSITION: % -> %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END;
$$;
