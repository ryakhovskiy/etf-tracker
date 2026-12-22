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
	"sort"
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

	// The forecast model and the market events of the advanced model.
	ForecastModelSimple   = "SIMPLE"
	ForecastModelAdvanced = "ADVANCED"
	// ForecastModelMonteCarlo is never stored in forecast_model (its CHECK allows
	// only SIMPLE and ADVANCED): it is the effective model while the flag of
	// forecast_monte_carlo is set.
	ForecastModelMonteCarlo = "MONTE_CARLO"
	CycleBear               = "BEAR"
	CycleBull               = "BULL"

	ForecastMaxCycles         = 40
	forecastMinCycleYear      = 2000
	forecastMaxCycleYear      = 2200
	forecastMaxCycleMonths    = 240
	forecastMinCyclePercentE2 = 1     // 0.01 %
	forecastMaxBearPercentE2  = 9999  // 99.99 %
	forecastMaxBullPercentE2  = 10000 // 100.00 %

	// The Monte Carlo overrides: at most 100, return -20.00..30.00 and volatility
	// 1.00..100.00 percent p.a.
	ForecastMaxMonteCarlo   = 100
	forecastMinReturnE2     = -2000
	forecastMaxReturnE2     = 3000
	forecastMinVolatilityE2 = 100
	forecastMaxVolatilityE2 = 10000
)

// clearCyclesSQL removes all saved events of one portfolio (one ? argument: the
// portfolio id). It runs before a new list is inserted and when the list is reset.
const clearCyclesSQL = "DELETE FROM forecast_cycles WHERE portfolio_id = ?"

// clearMonteCarloParamsSQL removes all saved overrides of one portfolio (one ?
// argument: the portfolio id). It runs before a new list is inserted, and only
// when overrides exist.
const clearMonteCarloParamsSQL = "DELETE FROM forecast_monte_carlo_params WHERE portfolio_id = ?"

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
	// Model is SIMPLE, ADVANCED or MONTE_CARLO. It is always set in a response; on
	// a PUT, nil (omitted or null) keeps the stored value.
	Model *string `json:"model"`
	// MonteCarlo are the per-ticker overrides of the Monte Carlo model, sorted by
	// instrument id; a response always has an array (empty for none). On a PUT,
	// omitted or null keeps the stored list and an array (also an empty one)
	// replaces it.
	MonteCarlo []ForecastMonteCarloParam `json:"monteCarlo"`
	// Cycles are the market events of the advanced model, sorted by start. In a
	// response nil (JSON null) means the user never saved a list and the frontend
	// shows its default schedule; otherwise it is the saved list, possibly empty.
	// On a PUT, omitted keeps the stored list, null resets it to "never saved"
	// and an array (also an empty one) replaces it.
	Cycles []ForecastCycle `json:"cycles"`
	// cyclesNull is set by UnmarshalJSON for an explicit "cycles": null.
	cyclesNull bool
}

// ForecastMonteCarloParam overrides the estimated return and volatility (percent
// p.a., two decimals) of one portfolio item; nil follows the estimate.
type ForecastMonteCarloParam struct {
	InstrumentID   int64   `json:"instrumentId"`
	ExpectedReturn *string `json:"expectedReturn"`
	Volatility     *string `json:"volatility"`
}

// ForecastCycle is one bear or bull market. Start is "YYYY-MM"; Percent is the
// total decline of a bear market or the growth p.a. of a bull market, with two
// decimals.
type ForecastCycle struct {
	Kind           string `json:"kind"`
	Start          string `json:"start"`
	DurationMonths int    `json:"durationMonths"`
	Percent        string `json:"percent"`
}

// UnmarshalJSON decodes an event strictly: unknown keys and a durationMonths
// that is not a JSON number (or null) are body errors. A number that is no whole
// number, or too large for int, becomes an out-of-range duration that
// parseForecastSettings reports as the field error cycles[i].durationMonths.
func (c *ForecastCycle) UnmarshalJSON(b []byte) error {
	type plain ForecastCycle
	aux := struct {
		plain
		DurationMonths durationInput `json:"durationMonths"`
	}{}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&aux); err != nil {
		return err
	}
	*c = ForecastCycle(aux.plain)
	c.DurationMonths = int(aux.DurationMonths)
	return nil
}

// durationInput decodes an event's durationMonths. Any JSON number or null is
// accepted here; whether it is a whole number from 1 to 240 is a field check, so
// 1.5, 1e2 and a value beyond int all read as 0 (out of range).
type durationInput int

func (d *durationInput) UnmarshalJSON(b []byte) error {
	switch {
	case string(b) == "null":
		*d = 0
	case isInteger(b):
		n, err := strconv.ParseInt(string(b), 10, strconv.IntSize)
		if err != nil {
			n = 0
		}
		*d = durationInput(n)
	case len(b) > 0 && (b[0] == '-' || (b[0] >= '0' && b[0] <= '9')):
		*d = 0
	default:
		return fmt.Errorf("durationMonths must be a number")
	}
	return nil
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
		HorizonYears *horizonInput   `json:"horizonYears"` // nil: omitted or null
		Cycles       json.RawMessage `json:"cycles"`       // empty: omitted; "null": reset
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
	s.Cycles, s.cyclesNull = nil, false
	switch raw := bytes.TrimSpace(aux.Cycles); {
	case len(raw) == 0:
	case string(raw) == "null":
		s.cyclesNull = true
	default:
		list := []ForecastCycle{}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&list); err != nil {
			return err
		}
		s.Cycles = list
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
	horizon  *int    // nil: keep the stored value
	model    *string // nil: keep the stored value
	cycles   cyclesChange
	// monteCarlo is the complete new override list (entries without a value
	// removed, sorted by instrument id) when mcReplace is set; otherwise the stored
	// overrides are kept.
	monteCarlo []parsedMonteCarlo
	mcReplace  bool
	// mcIDs are the instrument ids of every sent entry, for the membership check.
	mcIDs []int64
}

type parsedMonteCarlo struct {
	id                   int64
	returnE2, volatility *int64
}

// cyclesChange is what a PUT does to the saved event list.
type cyclesChange struct {
	mode  cyclesMode
	items []parsedCycle // sorted by start; for cyclesReplace
}

type cyclesMode int

const (
	cyclesKeep cyclesMode = iota
	cyclesReset
	cyclesReplace
)

type parsedCycle struct {
	kind, start       string
	months, percentE2 int
}

var (
	cycleStartPattern = regexp.MustCompile(`^([0-9]{4})-(0[1-9]|1[0-2])$`)
	percentPattern    = regexp.MustCompile(`^[0-9]{1,3}(\.[0-9]{1,2})?$`)
)

// monthIndex is the month number of a "YYYY-MM" start, counted from year 0.
func monthIndex(ym string) int {
	y, _ := strconv.Atoi(ym[:4])
	m, _ := strconv.Atoi(ym[5:7])
	return y*12 + m - 1
}

func cycleName(c parsedCycle) string {
	return fmt.Sprintf("the %d-month %s market starting %s", c.months, strings.ToLower(c.kind), c.start)
}

// parseCycles validates the events one by one, the count and the overlaps,
// writing field errors, and returns the valid events sorted by start.
func parseCycles(in []ForecastCycle, fields map[string]string) []parsedCycle {
	if len(in) > ForecastMaxCycles {
		fields["cycles"] = fmt.Sprintf("Use at most %d events.", ForecastMaxCycles)
	}
	var out []parsedCycle
	var whole []parsedCycle // events with a valid start and duration, for the overlap check
	for i, c := range in {
		key := fmt.Sprintf("cycles[%d].", i)
		p := parsedCycle{kind: c.Kind, start: c.Start, months: c.DurationMonths}
		kindOK := c.Kind == CycleBear || c.Kind == CycleBull
		if !kindOK {
			fields[key+"kind"] = "Choose a bear or a bull market."
		}
		startOK := false
		if m := cycleStartPattern.FindStringSubmatch(c.Start); m != nil {
			y, _ := strconv.Atoi(m[1])
			startOK = y >= forecastMinCycleYear && y <= forecastMaxCycleYear
		}
		if !startOK {
			fields[key+"start"] = fmt.Sprintf("Enter a start month from %d-01 to %d-12.", forecastMinCycleYear, forecastMaxCycleYear)
		}
		monthsOK := c.DurationMonths >= 1 && c.DurationMonths <= forecastMaxCycleMonths
		if !monthsOK {
			fields[key+"durationMonths"] = fmt.Sprintf("Enter a whole number of months from 1 to %d.", forecastMaxCycleMonths)
		}
		maxPercent, hint := forecastMaxBullPercentE2, "0.01 to 100"
		if c.Kind == CycleBear {
			maxPercent, hint = forecastMaxBearPercentE2, "0.01 to 99.99"
		}
		percentOK := false
		if percentPattern.MatchString(c.Percent) {
			n, ok := parseE2(c.Percent)
			percentOK = ok && n >= forecastMinCyclePercentE2 && n <= int64(maxPercent)
			p.percentE2 = int(n)
		}
		if !percentOK {
			fields[key+"percent"] = "Enter " + hint + " with up to 2 decimals."
		}
		if kindOK && startOK && monthsOK {
			whole = append(whole, p)
		}
		if kindOK && startOK && monthsOK && percentOK {
			out = append(out, p)
		}
	}
	sort.SliceStable(whole, func(i, j int) bool { return whole[i].start < whole[j].start })
	if _, taken := fields["cycles"]; !taken {
		for i := 1; i < len(whole); i++ {
			a, b := whole[i-1], whole[i]
			if monthIndex(a.start)+a.months > monthIndex(b.start) {
				fields["cycles"] = fmt.Sprintf("Events must not overlap: %s overlaps %s.", cycleName(a), cycleName(b))
				break
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].start < out[j].start })
	return out
}

// parseMonteCarloValue reads an override: nil follows the estimate, otherwise a
// decimal with up to two decimals within [lo, hi] (x100).
func parseMonteCarloValue(v *string, lo, hi int64) (n *int64, ok bool) {
	if v == nil {
		return nil, true
	}
	e2, ok := parseE2(*v)
	if !ok || e2 < lo || e2 > hi {
		return nil, false
	}
	return &e2, true
}

// parseMonteCarlo validates the overrides one by one and the count, writing field
// errors, and returns the entries that carry a value, sorted by instrument id.
func parseMonteCarlo(in []ForecastMonteCarloParam, fields map[string]string) []parsedMonteCarlo {
	if len(in) > ForecastMaxMonteCarlo {
		fields["monteCarlo"] = fmt.Sprintf("Use at most %d overrides.", ForecastMaxMonteCarlo)
	}
	out := []parsedMonteCarlo{}
	seen := map[int64]bool{}
	for i, e := range in {
		key := fmt.Sprintf("monteCarlo[%d].", i)
		if e.InstrumentID < 1 || seen[e.InstrumentID] {
			fields[key+"instrumentId"] = "Each item may appear once."
		}
		seen[e.InstrumentID] = true
		ret, retOK := parseMonteCarloValue(e.ExpectedReturn, forecastMinReturnE2, forecastMaxReturnE2)
		if !retOK {
			fields[key+"expectedReturn"] = "Enter -20 to 30 with up to 2 decimals, or leave it empty."
		}
		vol, volOK := parseMonteCarloValue(e.Volatility, forecastMinVolatilityE2, forecastMaxVolatilityE2)
		if !volOK {
			fields[key+"volatility"] = "Enter 1 to 100 with up to 2 decimals, or leave it empty."
		}
		if retOK && volOK && (ret != nil || vol != nil) {
			out = append(out, parsedMonteCarlo{e.InstrumentID, ret, vol})
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].id < out[j].id })
	return out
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
	if in.Model != nil {
		out.model = in.Model
		if *in.Model != ForecastModelSimple && *in.Model != ForecastModelAdvanced && *in.Model != ForecastModelMonteCarlo {
			fields["model"] = "Choose the Simple, Advanced or Monte Carlo model."
		}
	}
	switch {
	case in.Cycles != nil:
		out.cycles = cyclesChange{mode: cyclesReplace, items: parseCycles(in.Cycles, fields)}
	case in.cyclesNull:
		out.cycles.mode = cyclesReset
	}
	if in.MonteCarlo != nil {
		out.mcReplace, out.monteCarlo, out.mcIDs = true, parseMonteCarlo(in.MonteCarlo, fields), nil
		for _, e := range in.MonteCarlo {
			out.mcIDs = append(out.mcIDs, e.InstrumentID)
		}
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
	model := ForecastModelSimple
	out := ForecastSettings{Scenario: ForecastRealistic, Savings: []ForecastSaving{}, HorizonYears: &horizon, Model: &model}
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
	cycles, err := readForecastModel(ctx, q, id, &model)
	if err != nil {
		return out, err
	}
	out.Cycles = cycles
	if selected, err := monteCarloSelected(ctx, q, id); err != nil {
		return out, err
	} else if selected {
		model = ForecastModelMonteCarlo
	}
	if out.MonteCarlo, err = readMonteCarloParams(ctx, q, id); err != nil {
		return out, err
	}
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

// monteCarloSelected reports whether Monte Carlo is the chosen model.
func monteCarloSelected(ctx context.Context, q forecastQuerier, id int64) (bool, error) {
	var selected int
	err := q.QueryRowContext(ctx, `SELECT selected FROM forecast_monte_carlo WHERE portfolio_id=?`, id).Scan(&selected)
	if err == sql.ErrNoRows {
		return false, nil
	}
	return selected == 1, err
}

// readMonteCarloParams reads the overrides sorted by instrument id (never nil).
func readMonteCarloParams(ctx context.Context, q forecastQuerier, id int64) ([]ForecastMonteCarloParam, error) {
	rows, err := q.QueryContext(ctx, `SELECT instrument_id,expected_return_e2,volatility_e2 FROM forecast_monte_carlo_params WHERE portfolio_id=? ORDER BY instrument_id`, id)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	list := []ForecastMonteCarloParam{}
	for rows.Next() {
		var p ForecastMonteCarloParam
		var ret, vol sql.NullInt64
		if err := rows.Scan(&p.InstrumentID, &ret, &vol); err != nil {
			return nil, err
		}
		if ret.Valid {
			p.ExpectedReturn = ptr(signedE2(ret.Int64))
		}
		if vol.Valid {
			p.Volatility = ptr(signedE2(vol.Int64))
		}
		list = append(list, p)
	}
	return list, rows.Err()
}

// readForecastModel reads the model into model and returns the saved events:
// nil when the user never saved a list, otherwise the list sorted by start
// (never nil, possibly empty).
func readForecastModel(ctx context.Context, q forecastQuerier, id int64, model *string) ([]ForecastCycle, error) {
	var saved int
	err := q.QueryRowContext(ctx, `SELECT model,cycles_saved FROM forecast_model WHERE portfolio_id=?`, id).Scan(model, &saved)
	if err == sql.ErrNoRows || (err == nil && saved == 0) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	rows, err := q.QueryContext(ctx, `SELECT kind,start_ym,duration_months,percent_e2 FROM forecast_cycles WHERE portfolio_id=? ORDER BY start_ym`, id)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	list := []ForecastCycle{}
	for rows.Next() {
		var c ForecastCycle
		var e2 int64
		if err := rows.Scan(&c.Kind, &c.Start, &c.DurationMonths, &e2); err != nil {
			return nil, err
		}
		c.Percent = signedE2(e2)
		list = append(list, c)
	}
	return list, rows.Err()
}

// writeForecastModel applies the model and event changes of a PUT inside the
// save's transaction: omitted fields keep what is stored.
func writeForecastModel(ctx context.Context, c *sql.Conn, id int64, p forecastParsed) error {
	model, saved, exists := ForecastModelSimple, 0, true
	err := c.QueryRowContext(ctx, `SELECT model,cycles_saved FROM forecast_model WHERE portfolio_id=?`, id).Scan(&model, &saved)
	if err == sql.ErrNoRows {
		exists = false
	} else if err != nil {
		return err
	}
	hadList := saved == 1
	// Monte Carlo is a flag in its own table; forecast_model keeps the last
	// Simple or Advanced choice. A PUT with another model clears the flag.
	flagBefore, err := monteCarloSelected(ctx, c, id)
	if err != nil {
		return err
	}
	flag := flagBefore
	if p.model != nil {
		if *p.model == ForecastModelMonteCarlo {
			flag = true
		} else {
			model, flag = *p.model, false
		}
	}
	if flag != flagBefore {
		sel := 0
		if flag {
			sel = 1
		}
		if _, err := c.ExecContext(ctx, `INSERT INTO forecast_monte_carlo(portfolio_id,selected) VALUES(?,?) ON CONFLICT(portfolio_id) DO UPDATE SET selected=excluded.selected`, id, sel); err != nil {
			return err
		}
	}
	switch p.cycles.mode {
	case cyclesReset:
		saved = 0
	case cyclesReplace:
		saved = 1
	}
	if exists || model != ForecastModelSimple || saved != 0 {
		if _, err := c.ExecContext(ctx, `INSERT INTO forecast_model(portfolio_id,model,cycles_saved) VALUES(?,?,?) ON CONFLICT(portfolio_id) DO UPDATE SET model=excluded.model,cycles_saved=excluded.cycles_saved`, id, model, saved); err != nil {
			return err
		}
	}
	if p.cycles.mode == cyclesKeep {
		return nil
	}
	// Event rows exist only while a list is saved, so a first save has nothing to clear.
	if hadList {
		if _, err := c.ExecContext(ctx, clearCyclesSQL, id); err != nil {
			return err
		}
	}
	for _, ev := range p.cycles.items {
		if _, err := c.ExecContext(ctx, `INSERT INTO forecast_cycles(portfolio_id,start_ym,kind,duration_months,percent_e2) VALUES(?,?,?,?,?)`, id, ev.start, ev.kind, ev.months, ev.percentE2); err != nil {
			return err
		}
	}
	return nil
}

// writeMonteCarloParams replaces the stored overrides when the PUT sent a list
// and keeps them otherwise.
func writeMonteCarloParams(ctx context.Context, c *sql.Conn, id int64, p forecastParsed) error {
	if !p.mcReplace {
		return nil
	}
	var existing int
	if err := c.QueryRowContext(ctx, `SELECT COUNT(*) FROM forecast_monte_carlo_params WHERE portfolio_id=?`, id).Scan(&existing); err != nil {
		return err
	}
	// Nothing to clear on a first save.
	if existing > 0 {
		if _, err := c.ExecContext(ctx, clearMonteCarloParamsSQL, id); err != nil {
			return err
		}
	}
	for _, e := range p.monteCarlo {
		if _, err := c.ExecContext(ctx, `INSERT INTO forecast_monte_carlo_params(portfolio_id,instrument_id,expected_return_e2,volatility_e2) VALUES(?,?,?,?)`, id, e.id, e.returnE2, e.volatility); err != nil {
			return err
		}
	}
	return nil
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
		for i, mid := range p.mcIDs {
			var n int
			if err := c.QueryRowContext(ctx, `SELECT COUNT(*) FROM portfolio_items WHERE portfolio_id=? AND instrument_id=?`, id, mid).Scan(&n); err != nil {
				return err
			}
			if n == 0 {
				fields[fmt.Sprintf("monteCarlo[%d].instrumentId", i)] = "This item is not in the portfolio."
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
		if err := writeForecastModel(ctx, c, id, p); err != nil {
			return err
		}
		if err := writeMonteCarloParams(ctx, c, id, p); err != nil {
			return err
		}
		saved, err = readForecastSettings(ctx, c, id)
		return err
	})
	return saved, err
}
