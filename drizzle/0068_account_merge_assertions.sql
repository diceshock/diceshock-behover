-- A single-row-per-merge assertion table. Each merge inserts one row with
-- `ok = 1`; a failed prerequisite/subsequent-invariant check inserts 0 and
-- violates the CHECK constraint, aborting (and rolling back) the whole D1
-- batch. The last statement deletes the rows after every assertion passed.
CREATE TABLE IF NOT EXISTS account_merge_assertions (
  ok INTEGER NOT NULL CHECK (ok = 1)
);
