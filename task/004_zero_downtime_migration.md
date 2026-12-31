# Problem
During a rolling update, with order: start-first, version 1 and 2 of application run at the same time against same db. If we have to rename a column like `ALTER TABLE scores RENAME COLUMN points TO score_value;`, it breaks version 1 if run before deploy or version 2 if run after deploy. Also alter table takes exclusive lock blocking all read and write.

# Solution
Used Expand and Contract pattern across separate, backward-compatible releases with: SET LOCAL lock_timeout = '2s';
  - Expand: Added nullable score_value but keeping points.
  - Dual-Write: Rolled out SCHEMA_MODE=v2 writing both points and score_value, and reading `COALESCE(score_value, points)`.
  - Backfill: Copied historical points values into score_value and verified zero rows remained NULL.
  - Switch: Rolled out SCHEMA_MODE=v3 reading and writing only score_value.
  - Contract: Safely enforced NOT NULL (NOT VALID → VALIDATE CONSTRAINT → SET NOT NULL) and dropped points (003_contract_drop_points.sql).
