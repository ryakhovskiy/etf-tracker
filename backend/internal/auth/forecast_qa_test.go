package auth

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"holdings/backend/internal/database"
	"holdings/backend/internal/marketdata"
)

type forecastQASaving struct {
	InstrumentID int64  `json:"instrumentId"`
	Amount       string `json:"amount"`
}

type forecastQASettings struct {
	Scenario     string             `json:"scenario"`
	Rates        map[string]string  `json:"rates"`
	Savings      []forecastQASaving `json:"savings"`
	HorizonYears int                `json:"horizonYears"`
}

func forecastQADefaults() forecastQASettings {
	return forecastQASettings{
		Scenario: "REALISTIC",
		Rates: map[string]string{
			"OPTIMISTIC": "7.00", "REALISTIC": "5.00", "NORMAL": "2.00", "PESSIMISTIC": "-3.00",
		},
		Savings:      []forecastQASaving{},
		HorizonYears: 44,
	}
}

func forecastQAJSON[T any](t *testing.T, w *httptest.ResponseRecorder, status int) T {
	t.Helper()
	var out T
	if w.Code != status {
		t.Fatalf("HTTP %d, want %d: %s", w.Code, status, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode %s: %v", w.Body.String(), err)
	}
	return out
}

type forecastQAError struct {
	Error struct {
		Code    string            `json:"code"`
		Message string            `json:"message"`
		Fields  map[string]string `json:"fields"`
	} `json:"error"`
}

func TestForecastQARoutesRequireSessionAndOwner(t *testing.T) {
	h, handler := auditHandler(t, ":memory:")
	cookies := auditLogin(t, h, handler)
	ctx := context.Background()
	if _, err := h.store.UpsertGoogleUser(ctx, "forecast-other", "forecast-other@example.com", "", ""); err != nil {
		t.Fatal(err)
	}
	foreign, err := h.store.SavePortfolio(ctx, "forecast-other", 0, "Other user's forecast")
	if err != nil {
		t.Fatal(err)
	}
	path := fmt.Sprintf("/api/portfolios/%d", foreign.ID)
	for _, route := range []struct{ method, suffix, body string }{
		{"GET", "/forecast", ""},
		{"GET", "/forecast-estimates", ""},
		{"GET", "/forecast-settings", ""},
		{"PUT", "/forecast-settings", `{"scenario":"REALISTIC","rates":{"OPTIMISTIC":"7","REALISTIC":"5","NORMAL":"2","PESSIMISTIC":"-3"},"savings":[],"horizonYears":60}`},
	} {
		t.Run(route.method+route.suffix, func(t *testing.T) {
			forecastQAJSON[forecastQAError](t, featureRequest(handler, route.method, path+route.suffix, route.body), http.StatusUnauthorized)
			out := forecastQAJSON[forecastQAError](t, featureRequest(handler, route.method, path+route.suffix, route.body, cookies...), http.StatusNotFound)
			if out.Error.Code != "NOT_FOUND" || out.Error.Message == "" {
				t.Fatalf("bad error envelope: %+v", out)
			}
		})
	}
}

func TestForecastQASettingsValidationAndAtomicReplacement(t *testing.T) {
	h, handler, cookies, _, _ := yahooSetup(t)
	path := yahooPortfolio(t, h, 1, 2)
	request := func(method string, body string) *httptest.ResponseRecorder {
		return featureRequest(handler, method, path+"/forecast-settings", body, cookies...)
	}
	assertSettings := func(t *testing.T, w *httptest.ResponseRecorder, want forecastQASettings) {
		t.Helper()
		if got := forecastQAJSON[forecastQASettings](t, w, http.StatusOK); !reflect.DeepEqual(got, want) {
			t.Fatalf("settings %+v, want %+v", got, want)
		}
	}
	put := func(t *testing.T, settings forecastQASettings) *httptest.ResponseRecorder {
		t.Helper()
		body, err := json.Marshal(settings)
		if err != nil {
			t.Fatal(err)
		}
		return request("PUT", string(body))
	}

	assertSettings(t, request("GET", ""), forecastQADefaults())
	initial := forecastQADefaults()
	initial.Scenario = "PESSIMISTIC"
	initial.Rates["OPTIMISTIC"], initial.Rates["PESSIMISTIC"] = "50", "-50"
	initial.Savings = []forecastQASaving{{2, "5000"}, {1, "1"}}
	initial.HorizonYears = 5
	saved := forecastQADefaults()
	saved.Scenario = "PESSIMISTIC"
	saved.Rates["OPTIMISTIC"], saved.Rates["PESSIMISTIC"] = "50.00", "-50.00"
	saved.Savings = []forecastQASaving{{1, "1.00"}, {2, "5000.00"}}
	saved.HorizonYears = 5
	assertSettings(t, put(t, initial), saved)
	assertSettings(t, request("GET", ""), saved)

	for _, tc := range []struct {
		name, field string
		change      func(*forecastQASettings)
	}{
		{"saving below minimum", "savings[1].amount", func(s *forecastQASettings) { s.Savings[1].Amount = "0.99" }},
		{"saving above maximum", "savings[1].amount", func(s *forecastQASettings) { s.Savings[1].Amount = "5000.01" }},
		{"saving too precise", "savings[1].amount", func(s *forecastQASettings) { s.Savings[1].Amount = "2.001" }},
		{"zero saving", "savings[1].amount", func(s *forecastQASettings) { s.Savings[1].Amount = "0" }},
		{"empty saving", "savings[1].amount", func(s *forecastQASettings) { s.Savings[1].Amount = "" }},
		{"negative saving", "savings[1].amount", func(s *forecastQASettings) { s.Savings[1].Amount = "-1" }},
		{"rate below minimum", "rates.NORMAL", func(s *forecastQASettings) { s.Rates["NORMAL"] = "-50.01" }},
		{"rate above maximum", "rates.NORMAL", func(s *forecastQASettings) { s.Rates["NORMAL"] = "50.01" }},
		{"rate too precise", "rates.NORMAL", func(s *forecastQASettings) { s.Rates["NORMAL"] = "2.001" }},
		{"rate missing", "rates.NORMAL", func(s *forecastQASettings) { delete(s.Rates, "NORMAL") }},
		{"unknown scenario", "scenario", func(s *forecastQASettings) { s.Scenario = "UNKNOWN" }},
		{"duplicate instrument", "savings[1].instrumentId", func(s *forecastQASettings) { s.Savings[1].InstrumentID = 1 }},
		{"instrument outside portfolio", "savings[1].instrumentId", func(s *forecastQASettings) { s.Savings[1].InstrumentID = 7 }},
		{"horizon below minimum", "horizonYears", func(s *forecastQASettings) { s.HorizonYears = 4 }},
		{"horizon above maximum", "horizonYears", func(s *forecastQASettings) { s.HorizonYears = 61 }},
		{"zero horizon", "horizonYears", func(s *forecastQASettings) { s.HorizonYears = 0 }},
		{"negative horizon", "horizonYears", func(s *forecastQASettings) { s.HorizonYears = -1 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Include valid edits before the invalid field so partial writes are observable.
			attempt := forecastQADefaults()
			attempt.Rates["REALISTIC"] = "11.25"
			attempt.Savings = []forecastQASaving{{1, "20.25"}, {2, "30.75"}}
			tc.change(&attempt)
			out := forecastQAJSON[forecastQAError](t, put(t, attempt), http.StatusBadRequest)
			if out.Error.Code != "INVALID_FORECAST_SETTINGS" || out.Error.Message != "Check the highlighted fields." || out.Error.Fields[tc.field] == "" {
				t.Errorf("want validation for %s, got %+v", tc.field, out)
			}
			if tc.field == "horizonYears" && out.Error.Fields[tc.field] != "Enter a whole number of years from 5 to 60." {
				t.Errorf("unexpected horizon validation message: %+v", out)
			}
			assertSettings(t, request("GET", ""), saved)
		})
	}

	t.Run("bad JSON and unknown field", func(t *testing.T) {
		for _, bad := range []string{
			`{"scenario":`,
			`{"scenario":"REALISTIC","rates":{"OPTIMISTIC":"7","REALISTIC":"5","NORMAL":"2","PESSIMISTIC":"-3"},"unknown":true}`,
			`{"scenario":"REALISTIC","rates":{"OPTIMISTIC":"7","REALISTIC":"5","NORMAL":"2","PESSIMISTIC":"-3","UNKNOWN":"1"}}`,
		} {
			out := forecastQAJSON[forecastQAError](t, request("PUT", bad), http.StatusBadRequest)
			if out.Error.Code != "INVALID_BODY" {
				t.Errorf("bad body %q: %+v", bad, out)
			}
		}
		assertSettings(t, request("GET", ""), saved)
	})

	const changedSettingsJSON = `{"scenario":"NORMAL","rates":{"OPTIMISTIC":"7","REALISTIC":"10","NORMAL":"2","PESSIMISTIC":"-3"},"savings":[{"instrumentId":2,"amount":"70"}],%s}`
	t.Run("non-integer horizons are invalid bodies and preserve settings", func(t *testing.T) {
		for _, bad := range []string{
			`"10"`, "10.5", "10.0", "1e1", "{}", "[]", "true",
			"99999999999999999999999.1", "99999999999999999999999e-2",
			"-99999999999999999999999.5", "99999999999999999999999E2",
		} {
			body := fmt.Sprintf(changedSettingsJSON, `"horizonYears":`+bad)
			out := forecastQAJSON[forecastQAError](t, request("PUT", body), http.StatusBadRequest)
			if out.Error.Code != "INVALID_BODY" {
				t.Errorf("horizon %q: want INVALID_BODY, got %+v", bad, out)
			}
			assertSettings(t, request("GET", ""), saved)
		}
	})

	t.Run("integer horizon overflow is a field error and preserves settings", func(t *testing.T) {
		for _, raw := range []string{"9223372036854775808", "-9223372036854775809", "99999999999999999999999", "-99999999999999999999999"} {
			t.Run(raw, func(t *testing.T) {
				body := fmt.Sprintf(changedSettingsJSON, `"horizonYears":`+raw)
				out := forecastQAJSON[forecastQAError](t, request("PUT", body), http.StatusBadRequest)
				if out.Error.Code != "INVALID_FORECAST_SETTINGS" ||
					out.Error.Fields["horizonYears"] != "Enter a whole number of years from 5 to 60." {
					t.Errorf("want an out-of-range horizon field error, got %+v", out)
				}
				assertSettings(t, request("GET", ""), saved)
			})
		}
	})

	t.Run("a duplicate horizon with an invalid occurrence rejects the whole body", func(t *testing.T) {
		for _, fields := range []string{`"horizonYears":"10","horizonYears":10`, `"horizonYears":10,"horizonYears":"10"`} {
			out := forecastQAJSON[forecastQAError](t, request("PUT", fmt.Sprintf(changedSettingsJSON, fields)), http.StatusBadRequest)
			if out.Error.Code != "INVALID_BODY" {
				t.Errorf("%s: want INVALID_BODY, got %+v", fields, out)
			}
			assertSettings(t, request("GET", ""), saved)
		}
	})

	t.Run("savings list is required", func(t *testing.T) {
		for _, bad := range []string{
			`{"scenario":"REALISTIC","rates":{"OPTIMISTIC":"7","REALISTIC":"5","NORMAL":"2","PESSIMISTIC":"-3"}}`,
			`{"scenario":"REALISTIC","rates":{"OPTIMISTIC":"7","REALISTIC":"5","NORMAL":"2","PESSIMISTIC":"-3"},"savings":null}`,
		} {
			out := forecastQAJSON[forecastQAError](t, request("PUT", bad), http.StatusBadRequest)
			if out.Error.Code != "INVALID_FORECAST_SETTINGS" || out.Error.Fields["savings"] == "" {
				t.Errorf("want validation for savings, got %+v", out)
			}
		}
		assertSettings(t, request("GET", ""), saved)
	})

	replacement := forecastQADefaults()
	replacement.Scenario = "NORMAL"
	replacement.Rates["NORMAL"] = "5.37"
	replacement.Savings = []forecastQASaving{{2, "123.45"}}
	replacement.HorizonYears = 60
	assertSettings(t, put(t, replacement), replacement)
	assertSettings(t, request("GET", ""), replacement)

	t.Run("old clients preserve the horizon and still replace the other settings", func(t *testing.T) {
		for _, tc := range []struct{ name, field string }{{"omitted", ""}, {"null", `,"horizonYears":null`}} {
			t.Run(tc.name, func(t *testing.T) {
				assertSettings(t, put(t, replacement), replacement)
				p, err := h.store.SavePortfolio(t.Context(), "google-user-1", 0, "Fresh "+tc.name)
				if err != nil {
					t.Fatal(err)
				}
				body := `{"scenario":"OPTIMISTIC","rates":{"OPTIMISTIC":"8","REALISTIC":"5","NORMAL":"2","PESSIMISTIC":"-3"},"savings":[]` + tc.field + "}"
				want := forecastQADefaults()
				want.Scenario = "OPTIMISTIC"
				want.Rates["OPTIMISTIC"] = "8.00"
				freshPath := fmt.Sprintf("/api/portfolios/%d/forecast-settings", p.ID)
				assertSettings(t, featureRequest(handler, "PUT", freshPath, body, cookies...), want)
				assertSettings(t, featureRequest(handler, "GET", freshPath, "", cookies...), want)
				want.HorizonYears = 60
				assertSettings(t, request("PUT", body), want)
				assertSettings(t, request("GET", ""), want)
			})
		}
	})

	assertSettings(t, put(t, forecastQADefaults()), forecastQADefaults())
	assertSettings(t, request("GET", ""), forecastQADefaults())
}

func TestForecastQARemovingAndReaddingItemClearsItsSaving(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "forecast.sqlite")
	h, handler := auditHandler(t, dbPath)
	cookies := auditLogin(t, h, handler)
	path := yahooPortfolio(t, h, 1, 2)
	request := func(method, suffix, body string) *httptest.ResponseRecorder {
		return featureRequest(handler, method, path+suffix, body, cookies...)
	}
	body := `{"scenario":"NORMAL","rates":{"OPTIMISTIC":"7","REALISTIC":"5","NORMAL":"3","PESSIMISTIC":"-3"},"savings":[{"instrumentId":1,"amount":"500"},{"instrumentId":2,"amount":"200"}]}`
	forecastQAJSON[forecastQASettings](t, request("PUT", "/forecast-settings", body), http.StatusOK)
	if w := request("DELETE", "/items/1", ""); w.Code != http.StatusNoContent {
		t.Fatalf("remove item: %d %s", w.Code, w.Body.String())
	}
	forecastQAJSON[database.AddedItems](t, request("POST", "/items", `{"instrumentIds":[1]}`), http.StatusOK)
	got := forecastQAJSON[forecastQASettings](t, request("GET", "/forecast-settings", ""), http.StatusOK)
	want := forecastQADefaults()
	want.Scenario = "NORMAL"
	want.Rates["NORMAL"] = "3.00"
	want.Savings = []forecastQASaving{{2, "200.00"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("settings after re-add: %+v, want %+v", got, want)
	}
	if w := request("DELETE", "", ""); w.Code != http.StatusNoContent {
		t.Fatalf("remove portfolio: %d %s", w.Code, w.Body.String())
	}
	forecastQAJSON[forecastQAError](t, request("GET", "/forecast-settings", ""), http.StatusNotFound)
	forecastQAJSON[forecastQAError](t, request("GET", "/forecast", ""), http.StatusNotFound)

	// Verify the delete removed the stored rows as well as hiding the HTTP resource.
	db, err := sql.Open("sqlite", "file:"+dbPath+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	var settingsCount, savingsCount int
	if err := db.QueryRow(`SELECT (SELECT count(*) FROM forecast_settings), (SELECT count(*) FROM forecast_savings)`).Scan(&settingsCount, &savingsCount); err != nil {
		t.Fatal(err)
	}
	if settingsCount != 0 || savingsCount != 0 {
		t.Errorf("portfolio deletion left %d settings and %d savings rows", settingsCount, savingsCount)
	}
}

type forecastQABasisItem struct {
	InstrumentID             int64   `json:"instrumentId"`
	Ticker                   string  `json:"ticker"`
	Name                     string  `json:"name"`
	Units                    string  `json:"units"`
	PriceEUR                 *string `json:"priceEur"`
	PriceSource              *string `json:"priceSource"`
	QuoteDate                *string `json:"quoteDate"`
	AnnualDividendPerUnitEUR *string `json:"annualDividendPerUnitEur"`
	Invested                 string  `json:"invested"`
	DividendsReceived        string  `json:"dividendsReceived"`
}

type forecastQABasis struct {
	AsOf                string                `json:"asOf"`
	Invested            string                `json:"invested"`
	DividendsReceived   string                `json:"dividendsReceived"`
	DividendsIncomplete bool                  `json:"dividendsIncomplete"`
	Items               []forecastQABasisItem `json:"items"`
}

func forecastQASaveDividends(t *testing.T, h *Handler, now time.Time, id int64, currency string, events ...marketdata.DividendEvent) {
	t.Helper()
	history := marketdata.DividendHistory{Currency: currency, Events: events}
	if err := h.store.SaveDividends(context.Background(), id, &history, "YAHOO", "2024-01-01", "2027-01-01", now); err != nil {
		t.Fatal(err)
	}
}

func TestForecastQABasisValuationAndDividendHistory(t *testing.T) {
	h, handler, cookies, yahoo, clock, _ := dividendSetup(t)
	// It is already Saturday in Berlin while the UTC calendar still reads Friday.
	clock.now = time.Date(2026, 11, 6, 23, 30, 0, 0, time.UTC)
	path := yahooPortfolio(t, h, 7, 3, 2, 1)
	buy(t, h, path, "2024-01-03", 1, "2")
	buy(t, h, path, "2025-11-07", 1, "3")
	buy(t, h, path, "2025-12-01", 2, "4")
	for _, q := range []marketdata.Quote{
		{InstrumentID: 1, Price: "98.76", QuoteDate: "2026-11-06"},
		{InstrumentID: 2, Price: "54.32", QuoteDate: "2025-11-28"}, // older than the purchase
		{InstrumentID: 3, Price: "11.22", QuoteDate: "2026-11-06"},
	} {
		q.Currency, q.Provider, q.OrigPrice, q.FetchedAt = "EUR", "YAHOO", q.Price, clock.Now()
		if err := h.store.SaveQuote(context.Background(), &q, ""); err != nil {
			t.Fatal(err)
		}
	}
	// ID 3 is synced with an empty window, ID 7 has never been synced.
	forecastQASaveDividends(t, h, clock.Now(), 3, "EUR")
	forecastQASaveDividends(t, h, clock.Now(), 1, "EUR",
		marketdata.DividendEvent{ExDate: "2024-06-03", AmountPerShare: "1.25"},  // 2 × 1.25 = 2.50
		marketdata.DividendEvent{ExDate: "2025-11-06", AmountPerShare: "0.50"},  // 2 × 0.50 = 1.00, outside basis
		marketdata.DividendEvent{ExDate: "2025-11-07", AmountPerShare: "2.00"},  // 2 × 2 = 4.00, exactly 365 days
		marketdata.DividendEvent{ExDate: "2026-11-07", AmountPerShare: "3.00"},  // 5 × 3 = 15.00, not paid yet
		marketdata.DividendEvent{ExDate: "2026-11-09", AmountPerShare: "99.00"}, // future ex-date is excluded
	)
	forecastQASaveDividends(t, h, clock.Now(), 2, "USD",
		marketdata.DividendEvent{ExDate: "2026-01-05", AmountPerShare: "0.50"}, // 4 × 0.50 × 0.9231 = 1.8462 EUR
	)
	response := featureRequest(handler, "GET", path+"/forecast", "", cookies...)
	basis := forecastQAJSON[forecastQABasis](t, response, http.StatusOK)
	basisJSON := forecastQAJSON[map[string]json.RawMessage](t, response, http.StatusOK)
	if _, exists := basisJSON["horizonYears"]; exists {
		t.Fatal("horizonYears belongs to forecast settings, not the forecast basis")
	}
	// Invested: 2 + 3 + 4 at 1 EUR. Dividends: 2.50 + 1 + 4 + 15 + 1.85.
	if basis.AsOf != "2026-11-07" || basis.Invested != "9.00" || basis.DividendsReceived != "24.35" || !basis.DividendsIncomplete {
		t.Errorf("unexpected forecast totals: %+v", basis)
	}
	performance := forecastQAJSON[database.Performance](t, featureRequest(handler, "GET", path+"/performance", "", cookies...), http.StatusOK)
	if basis.Invested != performance.Invested {
		t.Errorf("forecast invested %q != performance invested %q", basis.Invested, performance.Invested)
	}
	if len(basis.Items) != 4 {
		t.Fatalf("want four portfolio items, got %+v", basis.Items)
	}
	// EUR basis = 2 + 3. USD basis = 0.50 × today's ECB 0.9231 = 0.46155 -> 0.4616.
	for i, want := range []struct {
		id                                                                  int64
		units, price, source, quoteDate, yield, invested, dividendsReceived string
	}{
		{1, "5.000000", "98.7600", "QUOTE", "2026-11-06", "5.0000", "5.00", "22.50"},
		{2, "4.000000", "1.0000", "PURCHASE", "–", "0.4616", "4.00", "1.85"},
		{3, "0", "11.2200", "DEFAULT", "2026-11-06", "0.0000", "0.00", "0.00"},
		{7, "0", "–", "–", "–", "–", "0.00", "0.00"},
	} {
		got := basis.Items[i]
		if got.InstrumentID != want.id || got.Units != want.units || got.Ticker == "" || got.Name == "" ||
			val(got.PriceEUR) != want.price || val(got.PriceSource) != want.source || val(got.QuoteDate) != want.quoteDate ||
			val(got.AnnualDividendPerUnitEUR) != want.yield || got.Invested != want.invested || got.DividendsReceived != want.dividendsReceived {
			t.Errorf("item %d: got %+v price=%s source=%s quoteDate=%s dividend=%s, want %+v",
				i, got, val(got.PriceEUR), val(got.PriceSource), val(got.QuoteDate), val(got.AnnualDividendPerUnitEUR), want)
		}
	}
	if got := yahoo.total(); got != 0 {
		t.Errorf("forecast requested Yahoo %d times", got)
	}
}

func TestForecastQABasisDistinguishesCompleteDividendsFromFXWarnings(t *testing.T) {
	h, handler, cookies, _, clock, _ := dividendSetup(t)
	path := yahooPortfolio(t, h, 1, 2)
	buy(t, h, path, "2024-01-03", 1, "2")
	now := clock.Now()
	get := func(t *testing.T) forecastQABasis {
		t.Helper()
		return forecastQAJSON[forecastQABasis](t, featureRequest(handler, "GET", path+"/forecast", "", cookies...), http.StatusOK)
	}
	forecastQASaveDividends(t, h, now, 1, "EUR", marketdata.DividendEvent{ExDate: "2026-02-02", AmountPerShare: "3"})
	forecastQASaveDividends(t, h, now, 2, "EUR")
	complete := get(t)
	// With no quotes anywhere, units and the last purchase price still belong in the basis.
	if complete.DividendsIncomplete || complete.DividendsReceived != "6.00" || len(complete.Items) != 2 ||
		complete.Items[0].Units != "2.000000" || val(complete.Items[0].PriceSource) != "PURCHASE" || val(complete.Items[0].PriceEUR) != "1.0000" {
		t.Fatalf("expected complete purchase-only basis and 2 × 3 in dividends: %+v", complete)
	}

	t.Run("historical held event without FX", func(t *testing.T) {
		forecastQASaveDividends(t, h, now, 1, "NOK", marketdata.DividendEvent{ExDate: "2024-06-03", AmountPerShare: "4"})
		incomplete := get(t)
		if !incomplete.DividendsIncomplete || incomplete.DividendsReceived != "0.00" ||
			len(incomplete.Items) != 2 || incomplete.Items[0].DividendsReceived != "0.00" || incomplete.Items[0].Invested != "2.00" {
			t.Errorf("expected a warning and no EUR for the unsupported event: %+v", incomplete)
		}
	})
	t.Run("recent non-held basis event without FX", func(t *testing.T) {
		forecastQASaveDividends(t, h, now, 1, "EUR", marketdata.DividendEvent{ExDate: "2026-02-02", AmountPerShare: "3"})
		forecastQASaveDividends(t, h, now, 2, "NOK", marketdata.DividendEvent{ExDate: "2026-02-02", AmountPerShare: "4"})
		incomplete := get(t)
		if !incomplete.DividendsIncomplete || incomplete.DividendsReceived != "6.00" {
			t.Errorf("unheld event affects the dividend basis warning, historical total still 2 × 3: %+v", incomplete)
		}
	})
}

func TestForecastQABasisItemCentsAndPortfolioDividendRounding(t *testing.T) {
	h, handler, cookies, _, clock, _ := dividendSetup(t)
	path := yahooPortfolio(t, h, 1, 2, 3)
	var portfolioID int64
	if _, err := fmt.Sscanf(path, "/api/portfolios/%d", &portfolioID); err != nil {
		t.Fatal(err)
	}
	_, err := h.store.CreateTransaction(t.Context(), "google-user-1", portfolioID, database.TransactionInput{
		Date: "2025-11-03",
		Lines: []database.TransactionLine{
			{InstrumentID: 1, Amount: "17.23", Price: "17.2300", Quantity: "1.000000"},
			{InstrumentID: 2, Amount: "42.09", Price: "42.0900", Quantity: "1.000000"},
			{InstrumentID: 3, Amount: "6.14", Price: "6.1400", Quantity: "1.000000"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	other, err := h.store.SavePortfolio(t.Context(), "google-user-1", 0, "Other portfolio")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.AddItems(t.Context(), "google-user-1", other.ID, []int64{1}); err != nil {
		t.Fatal(err)
	}
	buy(t, h, fmt.Sprintf("/api/portfolios/%d", other.ID), "2025-11-04", 1, "500")
	for _, id := range []int64{1, 2} {
		forecastQASaveDividends(t, h, clock.Now(), id, "USD",
			marketdata.DividendEvent{ExDate: "2026-01-05", AmountPerShare: "0.0060"})
	}
	forecastQASaveDividends(t, h, clock.Now(), 3, "EUR")
	basis := forecastQAJSON[forecastQABasis](t, featureRequest(handler, "GET", path+"/forecast", "", cookies...), http.StatusOK)
	// Each USD event converts to EUR 0.005538. The existing dividend calendar
	// reports 0.01 per event, giving 0.02 in the forecast basis.
	if basis.Invested != "65.46" || basis.DividendsReceived != "0.02" || basis.DividendsIncomplete {
		t.Fatalf("unexpected portfolio totals: %+v", basis)
	}
	if len(basis.Items) != 3 {
		t.Fatalf("want three portfolio items, got %+v", basis.Items)
	}
	for i, want := range []struct{ invested, dividends string }{
		{"17.23", "0.01"}, {"42.09", "0.01"}, {"6.14", "0.00"},
	} {
		item := basis.Items[i]
		if item.InstrumentID != int64(i+1) || item.Invested != want.invested || item.DividendsReceived != want.dividends {
			t.Errorf("item %d: want invested %s and dividendsReceived %s, got %+v", i+1, want.invested, want.dividends, item)
		}
	}
}
