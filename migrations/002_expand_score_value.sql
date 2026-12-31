BEGIN;
SET LOCAL lock_timeout = '2s';

ALTER TABLE scores
  ADD COLUMN IF NOT EXISTS score_value INTEGER;

COMMIT;
