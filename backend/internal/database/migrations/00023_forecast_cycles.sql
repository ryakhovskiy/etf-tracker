-- +goose Up
-- The Forecast tab's model and market events, in two new tables (no existing
-- table changes). A portfolio without a forecast_model row reads as SIMPLE with
-- no saved event list.
--
-- forecast_model: one row per portfolio. cycles_saved is 1 once the user saved
-- an event list (possibly empty) and 0 for "never saved", which the frontend
-- shows as its default schedule.
CREATE TABLE forecast_model (
 portfolio_id INTEGER PRIMARY KEY REFERENCES portfolios(id) ON DELETE CASCADE,
 model TEXT NOT NULL DEFAULT 'SIMPLE' CHECK(model IN ('SIMPLE','ADVANCED')),
 cycles_saved INTEGER NOT NULL DEFAULT 0 CHECK(cycles_saved IN (0,1))
);
-- The bear and bull market events of a portfolio, one row each. start_ym is the
-- first calendar month ("YYYY-MM", year 2000..2200), the event covers
-- duration_months (1..240) from there. percent_e2 is a percentage x100: for a
-- bear market the total decline (0.01..99.99), for a bull market the growth
-- p.a. (0.01..100.00). Events never overlap; the API enforces it.
CREATE TABLE forecast_cycles (
 portfolio_id INTEGER NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
 start_ym TEXT NOT NULL CHECK(start_ym GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]' AND CAST(substr(start_ym,1,4) AS INTEGER) BETWEEN 2000 AND 2200 AND CAST(substr(start_ym,6,2) AS INTEGER) BETWEEN 1 AND 12),
 kind TEXT NOT NULL CHECK(kind IN ('BEAR','BULL')),
 duration_months INTEGER NOT NULL CHECK(duration_months BETWEEN 1 AND 240),
 percent_e2 INTEGER NOT NULL CHECK(percent_e2 BETWEEN 1 AND 10000 AND (kind='BULL' OR percent_e2 <= 9999)),
 PRIMARY KEY(portfolio_id, start_ym)
);

-- +goose Down
DROP TABLE forecast_cycles;
DROP TABLE forecast_model;
