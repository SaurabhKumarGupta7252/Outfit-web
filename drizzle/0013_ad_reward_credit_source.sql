-- Add AD_REWARD as an allowed credit source for rewarded-ad credits.
ALTER TABLE "credit_transactions"
  DROP CONSTRAINT "credit_transactions_source_check",
  ADD  CONSTRAINT "credit_transactions_source_check" CHECK ("credit_source" IN (
    'FREE_CREDIT', 'GENERATION_DEBIT', 'GENERATION_REFUND', 'CREDIT_PURCHASE',
    'ADMIN_ADJUSTMENT', 'PURCHASE_REVERSAL', 'GUEST_TRANSFER_OUT', 'GUEST_TRANSFER_IN',
    'AD_REWARD'));
