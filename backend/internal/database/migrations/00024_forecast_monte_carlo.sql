-- +goose Up
-- The Forecast tab's Monte Carlo model, in two new tables (no existing table
-- changes; forecast_model keeps allowing only SIMPLE and ADVANCED).
--
-- forecast_monte_carlo: one row per portfolio, written the first time the model
-- is selected. selected is 1 while Monte Carlo is the chosen model; the effective
-- model is MONTE_CARLO then and forecast_model.model otherwise.
CREATE TABLE forecast_monte_carlo (
 portfolio_id INTEGER PRIMARY KEY REFERENCES portfolios(id) ON DELETE CASCADE,
 selected INTEGER NOT NULL DEFAULT 0 CHECK(selected IN (0,1))
);
-- The user's per-ticker overrides of the estimated return and volatility, in
-- percent p.a. x100 (return -20.00..30.00, volatility 1.00..100.00). NULL means
-- "follows the estimate". An entry with both values NULL is never stored.
CREATE TABLE forecast_monte_carlo_params (
 portfolio_id INTEGER NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
 instrument_id INTEGER NOT NULL,
 expected_return_e2 INTEGER CHECK(expected_return_e2 BETWEEN -2000 AND 3000),
 volatility_e2 INTEGER CHECK(volatility_e2 BETWEEN 100 AND 10000),
 PRIMARY KEY(portfolio_id, instrument_id),
 CHECK(expected_return_e2 IS NOT NULL OR volatility_e2 IS NOT NULL),
 FOREIGN KEY(portfolio_id, instrument_id) REFERENCES portfolio_items(portfolio_id, instrument_id) ON DELETE CASCADE
);

-- +goose Down
DROP TABLE forecast_monte_carlo_params;
DROP TABLE forecast_monte_carlo;
