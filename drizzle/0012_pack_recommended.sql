ALTER TABLE credit_packages ADD COLUMN is_recommended boolean NOT NULL DEFAULT false;

-- Only one plan can be recommended at a time.
CREATE UNIQUE INDEX credit_packages_one_recommended
  ON credit_packages (is_recommended) WHERE is_recommended;
