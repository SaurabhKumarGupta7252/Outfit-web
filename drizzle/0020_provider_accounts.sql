CREATE TABLE provider_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider IN ('magic_hour', 'youcam')),
  account_name text NOT NULL,
  api_key_encrypted text NOT NULL,
  secret_key_encrypted text,
  key_hint text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 100 CHECK (priority >= 0),
  health text NOT NULL DEFAULT 'unknown' CHECK (health IN ('unknown', 'ready', 'exhausted', 'invalid')),
  credits numeric,
  credits_checked_at timestamptz,
  last_error text,
  last_used_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE generations ADD COLUMN provider_account_id uuid REFERENCES provider_accounts(id);
--> statement-breakpoint
ALTER TABLE generations ADD COLUMN actor_type_at_creation text;
--> statement-breakpoint
CREATE FUNCTION generation_capture_actor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.actor_type_at_creation := CASE WHEN NEW.guest_session_id IS NOT NULL OR NEW.user_id IS NULL
    OR EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND kind = 'guest') THEN 'guest' ELSE 'user' END;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER generation_capture_actor BEFORE INSERT ON generations
FOR EACH ROW EXECUTE FUNCTION generation_capture_actor();
--> statement-breakpoint
CREATE INDEX generations_provider_created_idx ON generations(provider, created_at DESC);
--> statement-breakpoint
CREATE INDEX generations_status_created_idx ON generations(status, created_at DESC);
