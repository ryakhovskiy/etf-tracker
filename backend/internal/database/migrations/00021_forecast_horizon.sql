-- +goose Up
-- The forecast length in whole years (5..60) per portfolio. Rows saved before
-- this column existed read as the default, 44.
ALTER TABLE forecast_settings ADD COLUMN horizon_years INTEGER NOT NULL DEFAULT 44 CHECK(horizon_years BETWEEN 5 AND 60);

-- +goose Down
ALTER TABLE forecast_settings DROP COLUMN horizon_years;
