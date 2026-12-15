-- +goose Up
-- Forecast tab settings, one row per portfolio: the selected scenario and the
-- growth rate of each scenario in percent p.a. x100 (-5000..5000).
CREATE TABLE forecast_settings (
 portfolio_id INTEGER PRIMARY KEY REFERENCES portfolios(id) ON DELETE CASCADE,
 scenario TEXT NOT NULL CHECK(scenario IN ('OPTIMISTIC','REALISTIC','NORMAL','PESSIMISTIC')),
 rate_optimistic_e2 INTEGER NOT NULL CHECK(rate_optimistic_e2 BETWEEN -5000 AND 5000),
 rate_realistic_e2 INTEGER NOT NULL CHECK(rate_realistic_e2 BETWEEN -5000 AND 5000),
 rate_normal_e2 INTEGER NOT NULL CHECK(rate_normal_e2 BETWEEN -5000 AND 5000),
 rate_pessimistic_e2 INTEGER NOT NULL CHECK(rate_pessimistic_e2 BETWEEN -5000 AND 5000),
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- The monthly saving (EUR x100, 1.00..5000.00) per portfolio item. Removing the
-- item or the portfolio removes the saving.
CREATE TABLE forecast_savings (
 portfolio_id INTEGER NOT NULL,
 instrument_id INTEGER NOT NULL,
 amount_e2 INTEGER NOT NULL CHECK(amount_e2 BETWEEN 100 AND 500000),
 PRIMARY KEY(portfolio_id, instrument_id),
 FOREIGN KEY(portfolio_id, instrument_id) REFERENCES portfolio_items(portfolio_id, instrument_id) ON DELETE CASCADE
);

-- +goose Down
DROP TABLE forecast_savings;
DROP TABLE forecast_settings;
