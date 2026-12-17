-- +goose Up
-- The user's own order of the portfolio tiles on the list page. position is
-- contiguous from 0 per user; the application appends on create, compacts on
-- delete and rewrites it atomically on a reorder, so it carries no UNIQUE
-- constraint (a swap would collide mid-statement). Existing portfolios keep
-- the order the list showed so far: by name (the column is COLLATE NOCASE, so
-- these comparisons are case-insensitive like the old ORDER BY), then id.
ALTER TABLE portfolios ADD COLUMN position INTEGER NOT NULL DEFAULT 0 CHECK(position >= 0);
UPDATE portfolios SET position = (
 SELECT COUNT(*) FROM portfolios o
 WHERE o.user_id = portfolios.user_id
 AND (o.name < portfolios.name OR (o.name = portfolios.name AND o.id < portfolios.id))
);
CREATE INDEX idx_portfolios_user_position ON portfolios(user_id, position);

-- +goose Down
DROP INDEX idx_portfolios_user_position;
ALTER TABLE portfolios DROP COLUMN position;
