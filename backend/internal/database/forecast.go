package database

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strconv"
	"strings"

	"holdings/backend/internal/marketdata"
)

// Forecast scenarios, in the order the API lists them.
const (
	ForecastOptimistic  = "OPTIMISTIC"
	ForecastRealistic   = "REALISTIC"
	ForecastNormal      = "NORMAL"
	ForecastPessimistic = "PESSIMISTIC"

	// ErrCodeForecastSettings is the stable code of a rejected settings body.
	ErrCodeForecastSettings = "INVALID_FORECAST_SETTINGS"

	forecastMinSavingE2 = 100    // EUR 1.00
	forecastMaxSavingE2 = 500000 // EUR 5000.00
	forecastMaxRateE2   = 5000   // 50.00 %

	// The forecast length in whole years. The default must match the column
	// default of migration 00021.
	ForecastDefaultHorizonYears = 44
	ForecastMinHorizonYears     = 5
	ForecastMaxHorizonYears     = 60
)

var forecastScenarios = []string{ForecastOptimistic, ForecastRealistic, ForecastNormal, ForecastPessimistic}

var forecastDefaultRatesE2 = map[string]int64{ForecastOptimistic: 700, ForecastRealistic: 500, ForecastNormal: 200, ForecastPessimistic: -300}

// ForecastItem is one portfolio item as the projection starts. PriceEUR is nil
// when no usable price exists (PriceSource and QuoteDate are then nil too).
// AnnualDividendPerUnitEUR is nil when the item has no dividend data at all and
// "0.0000" when it was synced and paid nothing in the last 365 days.
type ForecastItem struct {
	InstrumentID             int64   `json:"instrumentId"`
	Ticker                   string  `json:"ticker"`
	Name                     string  `json:"name"`
	Units                    string  `json:"units"`
	PriceEUR                 *string `json:"priceEur"`
	PriceSource              *string `json:"priceSource"`
	QuoteDate                *string `json:"quoteDate"`
	AnnualDividendPerUnitEUR *string `json:"annualDividendPerUnitEur"`
	// Invested is the sum of this item's transaction amounts in the portfolio
	// and DividendsReceived its share of the basis' DividendsReceived, both EUR
	// with two decimals ("0.00" when none).
	Invested          string `json:"invested"`
	DividendsReceived string `json:"dividendsReceived"`
}

// ForecastBasis is the read-only starting point of the projection.
type ForecastBasis struct {
	AsOf                string         `json:"asOf"`
	Invested            string         `json:"invested"`
	DividendsReceived   string         `json:"dividendsReceived"`
	DividendsIncomplete bool           `json:"dividendsIncomplete"`
	Items               []ForecastItem `json:"items"`
}

// ReceivedDividends sums the totals of all actual dividend events of the
// snapshot's items that went ex on or before today, for the units held strictly
// before the ex-date, in EUR gross as the dividend calendar converts them. It
// covers every year the stored events cover, paid and pending alike. Incomplete
// is true when a held event has no EUR conversion (its total is then missing).
func ReceivedDividends(snap DividendSnapshot, today string, rates FXRates) (total *big.Rat, incomplete bool) {
	_, total, incomplete = ReceivedDividendsByItem(snap, today, rates)
	return total, incomplete
}

// ReceivedDividendsByItem is ReceivedDividends split by instrument: the same
// events, the same rules, summed per instrument, plus the total over all
// instruments. An instrument without a counted event is absent from perItem.
func ReceivedDividendsByItem(snap DividendSnapshot, today string, rates FXRates) (perItem map[int64]*big.Rat, total *big.Rat, incomplete bool) {
	perItem = map[int64]*big.Rat{}
	total = new(big.Rat)
	first := yearOf(today) + 1
	for _, events := range snap.Events {
		for _, ev := range events {
			if y := yearOf(ev.ExDate); y < first && ev.ExDate <= today {
				first = y
			}
		}
	}
	for year := first; year <= yearOf(today); year++ {
		cal := BuildDividendCalendar(snap, year, today, rates)
		for _, m := range cal.Months {
			for _, e := range m.ExEntries {
				if e.Kind != DividendActual || e.ExDate > today || !e.Held {
					continue
				}
				if e.Total == nil {
					incomplete = true
					continue
				}
				v, _ := new(big.Rat).SetString(*e.Total)
				if perItem[e.InstrumentID] == nil {
					perItem[e.InstrumentID] = new(big.Rat)
				}
				perItem[e.InstrumentID].Add(perItem[e.InstrumentID], v)
				total.Add(total, v)
			}
		}
	}
	return perItem, total, incomplete
}

// AnnualDividendsPerUnit returns, per item, the EUR dividend per unit of the
// actual events of the last forecastBasisDays (the dividend calendar's forecast
// basis), each event converted at today's latest rate and rounded to 4 decimals
// like the calendar does. An item without any dividend data is absent from the
// result; incomplete is true when a basis event could not be converted (it is
// left out of the sum).
func AnnualDividendsPerUnit(snap DividendSnapshot, today string, rates FXRates) (perItem map[int64]int64, incomplete bool) {
	basisFrom := dayTime(today).AddDate(0, 0, -forecastBasisDays).Format("2006-01-02")
	type basisEvent struct {
		item int64
		p    plannedDividend
	}
	var planned []plannedDividend
	var events []basisEvent
	perItem = map[int64]int64{}
	for _, it := range snap.Items {
		if st := snap.Sync[it.InstrumentID]; st.LastSyncedAt.IsZero() && len(snap.Events[it.InstrumentID]) == 0 {
			continue
		}
		perItem[it.InstrumentID] = 0
		for _, ev := range snap.Events[it.InstrumentID] {
			if ev.ExDate < basisFrom || ev.ExDate > today {
				continue
			}
			div := int64(1)
			if marketdata.MinorUnit(ev.Currency) {
				div = 100
			}
			p := plannedDividend{amountE6: ev.AmountE6, fxDate: today, currency: marketdata.MajorUnit(ev.Currency), divisor: div}
			planned = append(planned, p)
			events = append(events, basisEvent{it.InstrumentID, p})
		}
	}
	loaded := loadFX(planned, rates)
	for _, e := range events {
		perUnit, _, warning := e.p.perUnitEUR(loaded)
		if warning != nil {
			incomplete = true
			continue
		}
		perItem[e.item] += halfUp(new(big.Rat).Mul(perUnit, big.NewRat(10000, 1))).Int64()
	}
	return perItem, incomplete
}

// ForecastBasis assembles the forecast's starting point: units and current EUR
// price of every portfolio item, the amount invested so far, the dividends
// received so far and each item's annual dividend per unit. It makes no
// provider call except the FX lookups behind rates.
func (s *Store) ForecastBasis(ctx context.Context, user string, id int64, today string, rates FXRates) (ForecastBasis, error) {
	out := ForecastBasis{AsOf: today, Items: []ForecastItem{}}
	lines, err := s.transactionRows(ctx, user, id)
	if err != nil {
		return out, err
	}
	perf := purchasePerformance(lines)
	out.Invested = perf.Invested
	latest := map[int64]TransactionRow{}
	investedE2 := map[int64]*big.Int{}
	for _, l := range lines {
		latest[l.InstrumentID] = l
		if investedE2[l.InstrumentID] == nil {
			investedE2[l.InstrumentID] = new(big.Int)
		}
		investedE2[l.InstrumentID].Add(investedE2[l.InstrumentID], big.NewInt(l.a))
	}
	plan, err := s.SavingPlan(ctx, user, id)
	if err != nil {
		return out, err
	}
	snap, err := s.DividendSnapshot(ctx, user, id)
	if err != nil {
		return out, err
	}
	receivedByItem, received, incomplete := ReceivedDividendsByItem(snap, today, rates)
	annual, annualIncomplete := AnnualDividendsPerUnit(snap, today, rates)
	out.DividendsReceived, out.DividendsIncomplete = money(received), incomplete || annualIncomplete
	for _, p := range plan {
		item := ForecastItem{InstrumentID: p.InstrumentID, Ticker: p.Ticker, Name: p.Name, Units: "0", Invested: "0.00", DividendsReceived: "0.00"}
		if v := investedE2[p.InstrumentID]; v != nil {
			item.Invested = money(new(big.Rat).SetFrac(v, big.NewInt(100)))
		}
		if v := receivedByItem[p.InstrumentID]; v != nil {
			item.DividendsReceived = money(v)
		}
		held := perf.held[p.InstrumentID]
		var price string
		if held != nil && held.Sign() > 0 {
			units := new(big.Rat).SetFrac(held, big.NewInt(1000000))
			item.Units = units.FloatString(6)
			cur, q, err := s.currentItem(ctx, p.InstrumentID, units, latest[p.InstrumentID])
			if err != nil {
				return out, err
			}
			price, item.PriceSource = cur.PriceEUR, ptr(cur.Source)
			if q != nil {
				item.QuoteDate = ptr(q.QuoteDate)
			}
		} else if p.QuoteID > 0 {
			price, item.PriceSource = p.DefaultPrice, ptr("DEFAULT")
			item.QuoteDate = ptr(p.QuoteDate)
		}
		if v, ok := new(big.Rat).SetString(price); ok && v.Sign() > 0 {
			item.PriceEUR = ptr(price)
		} else {
			item.PriceSource, item.QuoteDate = nil, nil
		}
		if e4, ok := annual[p.InstrumentID]; ok {
			item.AnnualDividendPerUnitEUR = ptr(decimalString(e4, 4))
		} else {
			out.DividendsIncomplete = true
		}
		out.Items = append(out.Items, item)
	}
	return out, nil
}

// ForecastSaving is the monthly saving of one portfolio item in EUR.
type ForecastSaving struct {
	InstrumentID int64  `json:"instrumentId"`
	Amount       string `json:"amount"`
}

// ForecastSettings is what a user saved for a portfolio's Forecast tab.
type ForecastSettings struct {
	Scenario string           `json:"scenario"`
	Rates    ForecastRates    `json:"rates"`
	Savings  []ForecastSaving `json:"savings"`
	// HorizonYears is the forecast length in whole years. It is always set in a
	// response; on a PUT, nil (omitted or null) keeps the stored value.
	HorizonYears *int `json:"horizonYears"`
}

// horizonInput decodes horizonYears: a JSON integer only. One too large for int
// is not a malformed body but a saturated, out-of-range value that
// parseForecastSettings reports as a field error.
type horizonInput int

func (h *horizonInput) UnmarshalJSON(b []byte) error {
	n, err := strconv.ParseInt(string(b), 10, strconv.IntSize)
	// ParseInt reports a range error as soon as the digits overflow, before it
	// sees a trailing fraction or exponent, so an overflow is accepted only for a
	// token that is all digits (after an optional minus).
	if err != nil && (!errors.Is(err, strconv.ErrRange) || !isInteger(b)) {
		return fmt.Errorf("horizonYears must be a whole number")
	}
	*h = horizonInput(n)
	return nil
}

// isInteger reports whether the JSON number token is an optional minus and digits.
func isInteger(b []byte) bool {
	b = bytes.TrimPrefix(b, []byte("-"))
	for _, c := range b {
		if c < '0' || c > '9' {
			return false
		}
	}
	return len(b) > 0
}

// UnmarshalJSON decodes a settings body strictly (unknown keys are errors, as
// with the API's body decoder) and reads horizonYears through horizonInput.
func (s *ForecastSettings) UnmarshalJSON(b []byte) error {
	type plain ForecastSettings
	aux := struct {
		plain
		HorizonYears *horizonInput `json:"horizonYears"` // nil: omitted or null
	}{}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&aux); err != nil {
		return err
	}
	*s = ForecastSettings(aux.plain)
	s.HorizonYears = nil
	if aux.HorizonYears != nil {
		n := int(*aux.HorizonYears)
		s.HorizonYears = &n
	}
	return nil
}

// ForecastRates holds the growth rate in percent p.a. of each scenario. A
// struct, so that the strict body decoder rejects an unknown scenario key.
type ForecastRates struct {
	Optimistic  string `json:"OPTIMISTIC"`
	Realistic   string `json:"REALISTIC"`
	Normal      string `json:"NORMAL"`
	Pessimistic string `json:"PESSIMISTIC"`
}

func (r ForecastRates) get(scenario string) string {
	return map[string]string{ForecastOptimistic: r.Optimistic, ForecastRealistic: r.Realistic, ForecastNormal: r.Normal, ForecastPessimistic: r.Pessimistic}[scenario]
}

// signedE2 formats an integer holding a value x100 with two decimals.
func signedE2(n int64) string {
	sign := ""
	if n < 0 {
		sign, n = "-", -n
	}
	return fmt.Sprintf("%s%d.%02d", sign, n/100, n%100)
}

var e2Pattern = regexp.MustCompile(`^-?[0-9]{1,9}(\.[0-9]{1,2})?$`)

// parseE2 reads a decimal string with at most two decimals as an integer x100.
func parseE2(v string) (int64, bool) {
	if !e2Pattern.MatchString(v) {
		return 0, false
	}
	whole, frac, _ := strings.Cut(v, ".")
	frac = (frac + "00")[:2]
	n, err := strconv.ParseInt(strings.Replace(whole, "-", "", 1)+frac, 10, 64)
	if err != nil {
		return 0, false
	}
	if strings.HasPrefix(v, "-") {
		n = -n
	}
	return n, true
}

type forecastParsed struct {
	scenario string
	rates    map[string]int64
	savings  []struct{ id, amount int64 }
	horizon  *int // nil: keep the stored value
}

func forecastInvalid(fields map[string]string) error {
	return &ValidationError{ErrCodeForecastSettings, "Check the highlighted fields.", fields}
}

// parseForecastSettings validates the shape of a settings body: the scenario,
// the four rates and the savings' amounts and unique instrument ids. Whether the
// items belong to the portfolio is checked at the write.
func parseForecastSettings(in ForecastSettings) (forecastParsed, error) {
	fields := map[string]string{}
	out := forecastParsed{scenario: in.Scenario, rates: map[string]int64{}, horizon: in.HorizonYears}
	known := false
	for _, sc := range forecastScenarios {
		known = known || sc == in.Scenario
	}
	if !known {
		fields["scenario"] = "Choose Optimistic, Realistic, Normal or Pessimistic."
	}
	for _, sc := range forecastScenarios {
		raw := in.Rates.get(sc)
		n, ok := parseE2(raw)
		switch {
		case raw == "":
			fields["rates."+sc] = "Enter a growth rate."
		case !ok || n < -forecastMaxRateE2 || n > forecastMaxRateE2:
			fields["rates."+sc] = "Enter a rate from -50 to 50 with up to 2 decimals."
		default:
			out.rates[sc] = n
		}
	}
	if h := in.HorizonYears; h != nil && (*h < ForecastMinHorizonYears || *h > ForecastMaxHorizonYears) {
		fields["horizonYears"] = fmt.Sprintf("Enter a whole number of years from %d to %d.", ForecastMinHorizonYears, ForecastMaxHorizonYears)
	}
	if in.Savings == nil {
		fields["savings"] = "Send the savings list, empty ([]) for none."
	}
	seen := map[int64]bool{}
	for i, sv := range in.Savings {
		n, ok := parseE2(sv.Amount)
		if !ok || n < forecastMinSavingE2 || n > forecastMaxSavingE2 {
			fields[fmt.Sprintf("savings[%d].amount", i)] = "Enter 1.00 to 5000.00 with up to 2 decimals, or leave it empty."
		}
		if sv.InstrumentID < 1 || seen[sv.InstrumentID] {
			fields[fmt.Sprintf("savings[%d].instrumentId", i)] = "Each item may appear once."
		}
		seen[sv.InstrumentID] = true
		out.savings = append(out.savings, struct{ id, amount int64 }{sv.InstrumentID, n})
	}
	if len(fields) > 0 {
		return out, forecastInvalid(fields)
	}
	return out, nil
}

// ForecastSettings returns the saved settings or, with nothing saved, the
// defaults (Realistic; 7, 5, 2 and -3 percent; 44 years) and no savings.
func (s *Store) ForecastSettings(ctx context.Context, user string, id int64) (ForecastSettings, error) {
	// One read transaction: owner, settings and savings come from the same snapshot.
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return ForecastSettings{}, err
	}
	defer func() { _ = tx.Rollback() }()
	var owned int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM portfolios WHERE id=? AND user_id=?`, id, user).Scan(&owned); err != nil {
		return ForecastSettings{}, err
	}
	if owned == 0 {
		return ForecastSettings{}, ErrNotFound
	}
	return readForecastSettings(ctx, tx, id)
}

type forecastQuerier interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func readForecastSettings(ctx context.Context, q forecastQuerier, id int64) (ForecastSettings, error) {
	horizon := ForecastDefaultHorizonYears
	out := ForecastSettings{Scenario: ForecastRealistic, Savings: []ForecastSaving{}, HorizonYears: &horizon}
	rates := map[string]int64{}
	for k, v := range forecastDefaultRatesE2 {
		rates[k] = v
	}
	var r [4]int64
	err := q.QueryRowContext(ctx, `SELECT scenario,rate_optimistic_e2,rate_realistic_e2,rate_normal_e2,rate_pessimistic_e2,horizon_years FROM forecast_settings WHERE portfolio_id=?`, id).Scan(&out.Scenario, &r[0], &r[1], &r[2], &r[3], &horizon)
	switch {
	case err == sql.ErrNoRows:
	case err != nil:
		return out, err
	default:
		for i, sc := range forecastScenarios {
			rates[sc] = r[i]
		}
	}
	out.Rates = ForecastRates{signedE2(rates[ForecastOptimistic]), signedE2(rates[ForecastRealistic]), signedE2(rates[ForecastNormal]), signedE2(rates[ForecastPessimistic])}
	rows, err := q.QueryContext(ctx, `SELECT instrument_id,amount_e2 FROM forecast_savings WHERE portfolio_id=? ORDER BY instrument_id`, id)
	if err != nil {
		return out, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var instrument, amount int64
		if err := rows.Scan(&instrument, &amount); err != nil {
			return out, err
		}
		out.Savings = append(out.Savings, ForecastSaving{InstrumentID: instrument, Amount: signedE2(amount)})
	}
	return out, rows.Err()
}

// SaveForecastSettings validates and atomically replaces the whole setting of a
// portfolio and returns it as saved. Another user's portfolio is ErrNotFound; an
// invalid body is a *ValidationError with code INVALID_FORECAST_SETTINGS.
func (s *Store) SaveForecastSettings(ctx context.Context, user string, id int64, in ForecastSettings) (ForecastSettings, error) {
	if _, err := s.Portfolio(ctx, user, id); err != nil {
		return ForecastSettings{}, err
	}
	p, err := parseForecastSettings(in)
	if err != nil {
		return ForecastSettings{}, err
	}
	var saved ForecastSettings
	err = s.write(ctx, func(c *sql.Conn) error {
		var owned int
		if err := c.QueryRowContext(ctx, `SELECT COUNT(*) FROM portfolios WHERE id=? AND user_id=?`, id, user).Scan(&owned); err != nil {
			return err
		}
		if owned == 0 {
			return ErrNotFound
		}
		fields := map[string]string{}
		for i, sv := range p.savings {
			var n int
			if err := c.QueryRowContext(ctx, `SELECT COUNT(*) FROM portfolio_items WHERE portfolio_id=? AND instrument_id=?`, id, sv.id).Scan(&n); err != nil {
				return err
			}
			if n == 0 {
				fields[fmt.Sprintf("savings[%d].instrumentId", i)] = "This item is not in the portfolio."
			}
		}
		if len(fields) > 0 {
			return forecastInvalid(fields)
		}
		// A nil horizon inserts the default and, on an update, keeps the stored value.
		var horizon any
		if p.horizon != nil {
			horizon = *p.horizon
		}
		if _, err := c.ExecContext(ctx, `INSERT INTO forecast_settings(portfolio_id,scenario,rate_optimistic_e2,rate_realistic_e2,rate_normal_e2,rate_pessimistic_e2,horizon_years,updated_at) VALUES(?,?,?,?,?,?,COALESCE(?,?),CURRENT_TIMESTAMP) ON CONFLICT(portfolio_id) DO UPDATE SET scenario=excluded.scenario,rate_optimistic_e2=excluded.rate_optimistic_e2,rate_realistic_e2=excluded.rate_realistic_e2,rate_normal_e2=excluded.rate_normal_e2,rate_pessimistic_e2=excluded.rate_pessimistic_e2,horizon_years=COALESCE(?,forecast_settings.horizon_years),updated_at=CURRENT_TIMESTAMP`,
			id, p.scenario, p.rates[ForecastOptimistic], p.rates[ForecastRealistic], p.rates[ForecastNormal], p.rates[ForecastPessimistic], horizon, ForecastDefaultHorizonYears, horizon); err != nil {
			return err
		}
		if _, err := c.ExecContext(ctx, `DELETE FROM forecast_savings WHERE portfolio_id=?`, id); err != nil {
			return err
		}
		for _, sv := range p.savings {
			if _, err := c.ExecContext(ctx, `INSERT INTO forecast_savings(portfolio_id,instrument_id,amount_e2) VALUES(?,?,?)`, id, sv.id, sv.amount); err != nil {
				return err
			}
		}
		saved, err = readForecastSettings(ctx, c, id)
		return err
	})
	return saved, err
}
