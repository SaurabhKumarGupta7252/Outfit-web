-- Persist why a welcome-credit attempt was granted or refused.
ALTER TABLE device_installations
  ADD COLUMN free_credit_status varchar(24) NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN free_credit_reason varchar(64),
  ADD COLUMN free_credit_checked_at timestamp with time zone,
  ADD COLUMN free_credit_attempts integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE device_installations
  ADD CONSTRAINT device_installations_free_credit_status_check
  CHECK (free_credit_status IN ('UNKNOWN', 'GRANTED', 'DENIED'));
--> statement-breakpoint
UPDATE device_installations
   SET free_credit_status = CASE WHEN free_credit_claimed THEN 'GRANTED' ELSE 'UNKNOWN' END,
       free_credit_reason = CASE WHEN free_credit_claimed THEN 'GRANTED' ELSE 'NOT_RECORDED' END,
       free_credit_checked_at = free_credit_claimed_at
 WHERE free_credit_claimed OR free_credit_reason IS NULL;
