package auth

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"holdings/backend/internal/marketdata"
)

func TestForecastMonteCarloSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mc.sqlite")
	h, handler := auditHandler(t, path)
	cookies := auditLogin(t, h, handler)
	portfolio := yahooPortfolio(t, h, 1, 2)
	url := portfolio + "/forecast-settings"
	get := func() *httptest.ResponseRecorder { return featureRequest(handler, "GET", url, "", cookies...) }
	put := func(fields string) *httptest.ResponseRecorder {
		return featureRequest(handler, "PUT", url, forecastCycleBody+fields+"}", cookies...)
	}
	check := func(w *httptest.ResponseRecorder, model string, overrides string, cycles []forecastQACycle) {
		t.Helper()
		assertForecastQACycles(t, w, model, cycles)
		got := forecastQAJSON[struct{ MonteCarlo []map[string]any }](t, w, 200)
		var want []map[string]any
		if err := json.Unmarshal([]byte(overrides), &want); err != nil || !reflect.DeepEqual(got.MonteCarlo, want) {
			t.Fatalf("want %s, got %s (%v)", overrides, w.Body, err)
		}
	}
	check(get(), "SIMPLE", "[]", nil)
	const mc = `,"model":"MONTE_CARLO"`
	const original = `[{"instrumentId":1,"expectedReturn":"-20.00","volatility":"1.00"},{"instrumentId":2,"expectedReturn":"30.00","volatility":"100.00"}]`
	events := []forecastQACycle{{"BEAR", "2027-01", 9, "28.00"}}
	check(put(mc+`,"cycles":[{"kind":"BEAR","start":"2027-01","durationMonths":9,"percent":"28"}],"monteCarlo":[
 {"instrumentId":2,"expectedReturn":"30","volatility":"100.0"},
 {"instrumentId":1,"expectedReturn":"-20","volatility":"1"}]`), "MONTE_CARLO", original, events)
	check(get(), "MONTE_CARLO", original, events)
	check(put(""), "MONTE_CARLO", original, events)
	check(put(`,"model":"ADVANCED"`), "ADVANCED", original, events)
	check(get(), "ADVANCED", original, events)
	check(put(mc+`,"monteCarlo":null`), "MONTE_CARLO", original, events)
	check(put(`,"model":"SIMPLE"`), "SIMPLE", original, events)
	check(put(mc), "MONTE_CARLO", original, events)
	check(put(`,"monteCarlo":[{"instrumentId":1,"expectedReturn":null,"volatility":null},{"instrumentId":2,"expectedReturn":null,"volatility":"12.34"}]`), "MONTE_CARLO", `[{"instrumentId":2,"expectedReturn":null,"volatility":"12.34"}]`, events)
	check(put(`,"monteCarlo":[]`), "MONTE_CARLO", "[]", events)
	const single = `[{"instrumentId":1,"expectedReturn":"-1.23","volatility":null}]`
	check(put(`,"monteCarlo":`+single), "MONTE_CARLO", single, events)
	check(get(), "MONTE_CARLO", single, events)

	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	rows := func(want int) {
		t.Helper()
		var flags, params int
		err := db.QueryRow(`SELECT (SELECT count(*) FROM forecast_monte_carlo WHERE selected=1),
 (SELECT count(*) FROM forecast_monte_carlo_params WHERE expected_return_e2=-123 AND volatility_e2 IS NULL)`).Scan(&flags, &params)
		if err != nil || flags != want || params != want {
			t.Fatalf("flags=%d overrides=%d want %d each: %v", flags, params, want, err)
		}
	}
	rows(1)
	if w := featureRequest(handler, "DELETE", portfolio, "", cookies...); w.Code != 204 {
		t.Fatalf("portfolio removal: %d %s", w.Code, w.Body)
	}
	rows(0)
}

func TestForecastMonteCarloInvalidPUTIsAtomic(t *testing.T) {
	h, handler, cookies, _, _ := yahooSetup(t)
	path := yahooPortfolio(t, h, 1, 2) + "/forecast-settings"
	put := func(fields string) *httptest.ResponseRecorder {
		return featureRequest(handler, "PUT", path, forecastCycleBody+fields+"}", cookies...)
	}
	saved := forecastQAJSON[map[string]any](t, put(`,"model":"MONTE_CARLO","monteCarlo":[{"instrumentId":1,"expectedReturn":"0"}]`), 200)
	var tooMany []string
	for i := range 101 {
		tooMany = append(tooMany, fmt.Sprintf(`{"instrumentId":%d,"volatility":"15"}`, i+1))
	}
	for _, tc := range []struct{ list, field string }{
		{`[{}]`, "[0].instrumentId"},
		{`[{"instrumentId":0}]`, "[0].instrumentId"},
		{`[{"instrumentId":-1}]`, "[0].instrumentId"},
		{`[{"instrumentId":7,"expectedReturn":null,"volatility":null}]`, "[0].instrumentId"},
		{`[{"instrumentId":1},{"instrumentId":1,"volatility":"10"}]`, "[1].instrumentId"},
		{`[{"instrumentId":1,"expectedReturn":"-20.01"}]`, "[0].expectedReturn"},
		{`[{"instrumentId":1,"expectedReturn":"30.01"}]`, "[0].expectedReturn"},
		{`[{"instrumentId":1,"expectedReturn":"2.001"}]`, "[0].expectedReturn"},
		{`[{"instrumentId":1,"expectedReturn":"1,2"}]`, "[0].expectedReturn"},
		{`[{"instrumentId":1,"volatility":"0.99"}]`, "[0].volatility"},
		{`[{"instrumentId":1,"volatility":"100.01"}]`, "[0].volatility"},
		{`[{"instrumentId":1,"volatility":"10.000"}]`, "[0].volatility"},
		{`[{"instrumentId":1,"volatility":""}]`, "[0].volatility"},
		{"[" + strings.Join(tooMany, ",") + "]", ""},
	} {
		out := forecastQAJSON[forecastQAError](t, put(`,"model":"ADVANCED","monteCarlo":`+tc.list), 400)
		if out.Error.Code != "INVALID_FORECAST_SETTINGS" || out.Error.Fields["monteCarlo"+tc.field] == "" {
			t.Errorf("%s: %+v", tc.list, out)
		}
	}
	for _, raw := range []string{`{}`, `[{"instrumentId":1,"unexpected":true}]`, `[{"instrumentId":1,"expectedReturn":3}]`, `[{"instrumentId":"1"}]`} {
		if out := forecastQAJSON[forecastQAError](t, put(`,"monteCarlo":`+raw), 400); out.Error.Code != "INVALID_BODY" {
			t.Errorf("%s: %+v", raw, out)
		}
	}
	got := forecastQAJSON[map[string]any](t, featureRequest(handler, "GET", path, "", cookies...), 200)
	if !reflect.DeepEqual(saved, got) {
		t.Fatalf("rejected save changed settings: %v -> %v", saved, got)
	}
}

func TestForecastEstimatesOffline(t *testing.T) {
	original := http.DefaultTransport
	http.DefaultTransport = auditTransport(func(r *http.Request) (*http.Response, error) {
		t.Errorf("unexpected network request to %s", r.URL.Host)
		return nil, fmt.Errorf("offline")
	})
	t.Cleanup(func() { http.DefaultTransport = original })
	h, handler := auditHandler(t, ":memory:")
	cookies := auditLogin(t, h, handler)
	h.clock = func() time.Time { return chartNow }
	h.fx.Now = h.clock
	h.yahoo.MinInterval = 0
	path := yahooPortfolio(t, h, 7, 18)
	for id, symbol := range map[int64]string{7: "SAP.DE", 18: "VHYD.L"} {
		if err := h.store.SetYahooSymbol(t.Context(), id, symbol, chartNow); err != nil {
			t.Fatal(err)
		}
	}
	get := func(suffix string) *httptest.ResponseRecorder {
		return featureRequest(handler, "GET", path+suffix, "", cookies...)
	}
	basis := forecastQAJSON[forecastQABasis](t, get("/forecast"), 200)
	got := forecastQAJSON[struct {
		AsOf  string
		Items []map[string]any
	}](t, get("/forecast-estimates"), 200)
	if got.AsOf != chartToday || len(got.Items) != 2 || len(basis.Items) != 2 {
		t.Fatalf("basis=%+v estimates=%+v", basis, got)
	}
	decimal := regexp.MustCompile(`^-?[0-9]+\.[0-9]{2}$`)
	for i, item := range got.Items {
		_, hasWarning := item["warning"]
		if item["instrumentId"] != float64(basis.Items[i].InstrumentID) || item["source"] != "HISTORY" || item["months"] != 120.0 || item["from"] != "2016-10" || item["to"] != "2026-10" || !hasWarning || item["warning"] != nil {
			t.Errorf("unexpected mock estimate: %+v", item)
		}
		for _, field := range []string{"rawReturn", "expectedReturn", "volatility"} {
			if value, ok := item[field].(string); !ok || !decimal.MatchString(value) {
				t.Errorf("bad %s in %v", field, item)
			}
		}
	}
}

func TestForecastOnlyMonthEndFXMatters(t *testing.T) {
	// 27 consecutive months through October 2026. A missing June close
	// removes both May–June and June–July, leaving exactly 24 returns.
	var monthly []marketdata.YahooPoint
	for i := range 27 {
		day := time.Date(2024, time.Month(8+i), 15, 0, 0, 0, 0, time.UTC)
		monthly = append(monthly, marketdata.YahooPoint{Day: day.Format("2006-01-02"), Close: "100.0000"})
	}
	for _, tc := range []struct {
		name, missingRateDay string
		returns              int
		warning              *string
	}{
		{"earlier than last close", "2026-06-02", 26, nil},
		{"current month", "2026-11-20", 26, nil},
		{"last close with earlier convertible day", "2026-06-29", 24, new("FX_UNAVAILABLE")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := chartSetup(t)
			e.fx.missing = true
			e.seedHistory(t, 18, "EUR", monthly, chartNow)
			e.seedHistory(t, 18, "USD", []marketdata.YahooPoint{{Day: tc.missingRateDay, Close: "130.0000"}}, chartNow)
			path := fmt.Sprintf("/api/portfolios/%d/forecast-estimates", e.pid)
			w := featureRequest(e.handler, "GET", path, "", e.cookies...)
			got := forecastQAJSON[forecastEstimates](t, w, http.StatusOK)
			if len(got.Items) != 1 {
				t.Fatalf("expected one estimate: %s", w.Body)
			}
			item := got.Items[0]
			if item.Source != "HISTORY" || item.Months != tc.returns || !reflect.DeepEqual(item.Warning, tc.warning) ||
				item.RawReturn == nil || *item.RawReturn != "0.00" || item.Volatility != "1.00" {
				t.Fatalf("unexpected estimate for missing FX on %s: %s", tc.missingRateDay, w.Body)
			}
		})
	}
}

func TestForecastEstimateWarningsAndListingCurrency(t *testing.T) {
	var flat []marketdata.YahooPoint
	for i := range 24 {
		d := time.Date(2024, time.Month(10+i), 10, 0, 0, 0, 0, time.UTC)
		flat = append(flat, marketdata.YahooPoint{Day: d.Format("2006-01-02"), Close: "112.6000"})
	}
	// On 26 October chartFX converts 10,000 pence to €112.60. Mixing EUR and
	// GBp in one history makes a missing /100 observable even in log ratios.
	last := []marketdata.YahooPoint{{Day: "2026-10-23", Close: "8000"}, {Day: "2026-10-26", Close: "10000"}, {Day: "2026-11-02", Close: "99999"}}
	for _, tc := range []struct {
		name                 string
		stored               int
		fetch, missing, fail bool
		warning              string
	}{
		{"no listing", 0, false, false, false, "NO_HISTORY"},
		{"short", 24, false, false, false, "TOO_LITTLE_HISTORY"},
		{"rate missing", 24, true, true, false, "FX_UNAVAILABLE"},
		{"provider error", 0, false, false, true, "YAHOO_FAILED"},
		{"converted", 24, true, false, false, ""},
		{"cached despite outage", 25, false, false, true, "YAHOO_FAILED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := chartSetup(t)
			if tc.stored > 0 {
				e.seedHistory(t, 18, "EUR", flat, chartNow)
			}
			if tc.stored == 25 {
				e.seedHistory(t, 18, "GBp", last, chartNow)
			}
			if tc.fetch {
				e.y.series["VHYD.L"] = chartSeries{"GBp", last}
			}
			if tc.fail {
				e.y.fail = 429
			}
			e.fx.missing = tc.missing
			path := fmt.Sprintf("/api/portfolios/%d/forecast-estimates", e.pid)
			w := featureRequest(e.handler, "GET", path, "", e.cookies...)
			got := forecastQAJSON[forecastEstimates](t, w, 200)
			if len(got.Items) != 1 || e.y.calls() != 1 {
				t.Fatalf("items=%+v requests=%d", got.Items, e.y.calls())
			}
			item := got.Items[0]
			if tc.warning == "" && item.Warning != nil || tc.warning != "" && (item.Warning == nil || *item.Warning != tc.warning) {
				t.Fatalf("want %q, got %s", tc.warning, w.Body)
			}
			if tc.stored == 25 || tc.fetch && !tc.missing {
				mu := fmt.Sprintf("%.2f", 100*(math.Pow(1.07, 5.0/6)-1))
				if item.Source != "HISTORY" || item.Months != 24 || item.RawReturn == nil || *item.RawReturn != "0.00" || item.Volatility != "1.00" || item.ExpectedReturn != mu {
					t.Fatalf("expected flat EUR history, got %s", w.Body)
				}
			} else if item.Source != "FALLBACK" || item.Months != max(tc.stored-1, 0) || item.ExpectedReturn != "7.00" || item.Volatility != "18.00" || item.RawReturn != nil {
				t.Fatalf("unexpected fallback: %+v", item)
			}
		})
	}
}
