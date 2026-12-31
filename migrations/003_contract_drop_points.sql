BEGIN;
SET LOCAL lock_timeout = '2s';

ALTER TABLE scores
  ADD CONSTRAINT chk_scores_score_value_not_null CHECK (score_value IS NOT NULL) NOT VALID;

COMMIT;

-- Validate without blocking concurrent reads or writes on large tables.
ALTER TABLE scores VALIDATE CONSTRAINT chk_scores_score_value_not_null;

BEGIN;
SET LOCAL lock_timeout = '2s';

ALTER TABLE scores ALTER COLUMN score_value SET NOT NULL;
ALTER TABLE scores DROP CONSTRAINT chk_scores_score_value_not_null;
ALTER TABLE scores DROP COLUMN IF EXISTS points;

COMMIT;
