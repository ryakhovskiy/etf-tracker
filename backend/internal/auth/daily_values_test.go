package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"testing"
	"time"

	"holdings/backend/internal/marketdata"
)

type dailyValuesFixture struct {
	Items   []dailyItemFixture `json:"items"`
	Warning *string            `json:"warning"`
}

type dailyItemFixture struct {
	InstrumentID int64        `json:"instrumentId"`
	From         string       `json:"from"`
	Points       []dailyPoint `json:"points"`
	Purchases    []dailyPoint `json:"purchases"`
}

type dailyPoint struct {
	Day   string `json:"day"`
	Value string `json:"value"`
}

func dailyValuesPath(id int64) string {
	return fmt.Sprintf("/api/portfolios/%d/daily-values", id)
}

func readDailyValues(t *testing.T, e *chartEnv, id int64) dailyValuesFixture {
	t.Helper()
	w := featureRequest(e.handler, "GET", dailyValuesPath(id), "", e.cookies...)
	var got dailyValuesFixture
	if err := json.Unmarshal(w.Body.Bytes(), &got); w.Code != 200 || err != nil {
		t.Fatalf("GET daily values: %d %s (%v)", w.Code, w.Body, err)
	}
	return got
}

func checkDailyValues(t *testing.T, got dailyValuesFixture, warning string, want ...dailyItemFixture) {
	t.Helper()
	if (warning == "" && got.Warning != nil) || (warning != "" && (got.Warning == nil || *got.Warning != warning)) {
		t.Fatalf("warning: got %+v, want %q", got, warning)
	}
	if got.Items == nil || len(got.Items) != len(want) || (len(want) > 0 && !reflect.DeepEqual(got.Items, want)) {
		t.Fatalf("items: got %+v, want %+v", got.Items, want)
	}
}

func TestDailyValuesUseEachPositionsFirstPurchaseAndListingCurrency(t *testing.T) {
	e := chartSetup(t)
	ctx := t.Context()
	const user = "google-user-1"
	if _, err := e.h.store.AddItems(ctx, user, e.pid, []int64{1, 2, 7}); err != nil {
		t.Fatal(err)
	}
	if err := e.h.store.SetYahooSymbol(ctx, 7, "ULVR.L", chartNow); err != nil {
		t.Fatal(err)
	}
	// Instrument 2 is included in the portfolio but has no transactions.
	chartBuy(t, e.h, user, e.pid, 18, "2026-11-18", "0.5", "10.00", "5.00")
	chartBuy(t, e.h, user, e.pid, 18, "2026-11-23", "0.75", "10.00", "7.50")
	chartBuy(t, e.h, user, e.pid, 7, "2026-11-24", "1", "10.00", "10.00")
	chartBuy(t, e.h, user, e.pid, 1, "2026-11-23", "1", "10.00", "10.00")
	second := chartPortfolio(t, e.h, user, "Other purchases", []int64{18})
	chartBuy(t, e.h, user, second, 18, chartToday, "2", "10.00", "20.00")
	e.y.series["VHYD.L"] = chartSeries{"USD", []marketdata.YahooPoint{
		{Day: "2026-11-23", Close: "99.0000"},
		{Day: "2026-11-24", Close: "10.0000"},
		{Day: chartTarget, Close: "10.0000"},
		{Day: chartToday, Close: "99.0000"},
	}}
	e.y.series["ULVR.L"] = chartSeries{"GBp", []marketdata.YahooPoint{{Day: chartTarget, Close: "100.0000"}}}
	e.seedHistory(t, 1, "EUR", []marketdata.YahooPoint{
		{Day: "2026-11-22", Close: "90.0000"},
		{Day: "2026-11-23", Close: "99.0000"},
		{Day: "2026-11-24", Close: "1.0049"},
		{Day: chartTarget, Close: "1.0050"},
		{Day: chartToday, Close: "99.0000"},
	}, chartNow)

	want := []dailyItemFixture{
		{1, "2026-11-23", []dailyPoint{{"2026-11-23", "99.00"}, {"2026-11-24", "1.00"}, {chartTarget, "1.01"}},
			[]dailyPoint{{"2026-11-23", "10.00"}}},
		{7, "2026-11-24", []dailyPoint{{"2026-11-24", "10.00"}, {chartTarget, "1.13"}}, // 100p × 1.125 GBP/EUR ÷ 100 = €1.125
			[]dailyPoint{{"2026-11-24", "10.00"}}},
		{18, "2026-11-18", []dailyPoint{{"2026-11-18", "5.00"}, {"2026-11-23", "114.22"}, {"2026-11-24", "11.55"}, {chartTarget, "11.56"}},
			[]dailyPoint{{"2026-11-18", "5.00"}, {"2026-11-23", "12.50"}}},
	}
	checkDailyValues(t, readDailyValues(t, e, e.pid), "", want...)
	checkDailyValues(t, readDailyValues(t, e, e.pid), "", want...)
	checkDailyValues(t, readDailyValues(t, e, second), "", dailyItemFixture{18, chartToday, []dailyPoint{}, []dailyPoint{{chartToday, "20.00"}}})
	if got := e.y.calls(); got != 2 {
		t.Fatalf("Yahoo chart calls = %d, want one per instrument with missing history", got)
	}
}

func TestDailyValuesUsesEndOfDayUnitsAndWeightedPurchasePrices(t *testing.T) {
	e := chartSetup(t)
	const user = "google-user-1"
	const friday, saturday, monday, tuesday = "2026-11-20", "2026-11-21", "2026-11-23", "2026-11-24"
	chartBuy(t, e.h, user, e.pid, 18, saturday, "1", "25.02", "25.02")
	chartBuy(t, e.h, user, e.pid, 18, saturday, "3", "31.00", "93.00")
	chartBuy(t, e.h, user, e.pid, 18, friday, "1", "12.00", "12.00")
	chartBuy(t, e.h, user, e.pid, 18, tuesday, "1", "10.00", "10.00")
	chartBuy(t, e.h, user, e.pid, 18, chartToday, "2", "15.00", "30.00")
	e.seedHistory(t, 18, "EUR", []marketdata.YahooPoint{
		{Day: friday, Close: "20.0000"},
		{Day: monday, Close: "26.0000"},
		{Day: tuesday, Close: "26.0025"},
		{Day: chartTarget, Close: "27.0000"},
		{Day: chartToday, Close: "99.0000"},
	}, chartNow)

	checkDailyValues(t, readDailyValues(t, e, e.pid), "", dailyItemFixture{
		InstrumentID: 18,
		From:         friday,
		Points: []dailyPoint{
			{friday, "20.00"}, {saturday, "100.00"}, {monday, "130.00"}, {tuesday, "156.02"}, {chartTarget, "162.00"},
		},
		Purchases: []dailyPoint{
			{friday, "12.00"}, {saturday, "147.53"}, {tuesday, "60.00"}, {chartToday, "120.00"},
		},
	})
}

func TestDailyValuesMissingFXDayKeepsConvertibleCloses(t *testing.T) {
	e := chartSetup(t)
	chartBuy(t, e.h, "google-user-1", e.pid, 18, "2026-11-23", "2", "10.00", "20.00")
	e.seedHistory(t, 18, "USD", []marketdata.YahooPoint{
		{Day: "2026-11-23", Close: "11.0000"}, {Day: "2026-11-24", Close: "10.0000"}, {Day: chartTarget, Close: "10.0000"},
	}, chartNow)
	e.fx.missing = true
	if err := e.h.store.SaveFX(t.Context(), []marketdata.FXRate{{Date: chartTarget, Base: "USD", Quote: "EUR", Rate: 92500000}}, e.h.fx.ProviderKey, chartNow); err != nil {
		t.Fatal(err)
	}
	checkDailyValues(t, readDailyValues(t, e, e.pid), "FX_UNAVAILABLE", dailyItemFixture{18, "2026-11-23",
		[]dailyPoint{{"2026-11-23", "20.00"}, {chartTarget, "18.50"}}, []dailyPoint{{"2026-11-23", "20.00"}}})
	if got := e.y.calls(); got != 0 {
		t.Fatalf("Yahoo chart calls = %d for stored closes", got)
	}
}

type brokenDailyValuesFXStore struct {
	marketdata.FXStore
}

func (brokenDailyValuesFXStore) FXCoverage(context.Context, string, string) (string, time.Time, error) {
	return "", time.Time{}, errors.New("test FX store failure")
}

func TestDailyValuesFXStoreFailureReturnsAnError(t *testing.T) {
	e := chartSetup(t)
	e.h.fx.Store = brokenDailyValuesFXStore{e.h.fx.Store}
	chartBuy(t, e.h, "google-user-1", e.pid, 18, "2026-11-24", "2", "10.00", "20.00")
	e.seedHistory(t, 18, "USD", []marketdata.YahooPoint{{Day: chartTarget, Close: "10.0000"}}, chartNow)
	w := featureRequest(e.handler, "GET", dailyValuesPath(e.pid), "", e.cookies...)
	if got := errorCode(t, w.Body.Bytes()); w.Code != 500 || got != "INTERNAL_ERROR" {
		t.Fatalf("FX store failure: got HTTP %d %s, want HTTP 500 INTERNAL_ERROR", w.Code, w.Body)
	}
}

func TestDailyValuesYahooFailureRetainsStoredHistory(t *testing.T) {
	e := chartSetup(t)
	chartBuy(t, e.h, "google-user-1", e.pid, 18, "2026-11-23", "2", "10.00", "20.00")
	e.seedHistory(t, 18, "EUR", []marketdata.YahooPoint{{Day: "2026-11-24", Close: "10.0050"}}, chartNow)
	e.y.fail = http.StatusTooManyRequests
	checkDailyValues(t, readDailyValues(t, e, e.pid), "YAHOO_LIMIT_REACHED", dailyItemFixture{18, "2026-11-23",
		[]dailyPoint{{"2026-11-23", "20.00"}, {"2026-11-24", "20.01"}}, []dailyPoint{{"2026-11-23", "20.00"}}})
	if got := e.y.calls(); got != 1 {
		t.Fatalf("Yahoo chart calls = %d, want one for incomplete stored history", got)
	}
}

func TestDailyValuesWeekendOnlyRangeReusesStoredClosesAndYahooResults(t *testing.T) {
	const saturday, sunday, monday = "2026-11-21", "2026-11-22", "2026-11-23"
	closes := []marketdata.YahooPoint{
		{Day: saturday, Close: "99.0000"},
		{Day: sunday, Close: "10.0050"},
		{Day: monday, Close: "99.0000"},
	}
	weekendValues := []dailyPoint{{saturday, "198.00"}, {sunday, "20.01"}}
	for _, tc := range []struct {
		name       string
		stored     []marketdata.YahooPoint
		yahoo      []marketdata.YahooPoint
		points     []dailyPoint
		yahooCalls int
	}{
		{name: "stored weekend closes", stored: closes, points: weekendValues},
		{name: "weekend closes from Yahoo", yahoo: closes, points: weekendValues, yahooCalls: 1},
		{name: "Yahoo succeeds without a close", points: []dailyPoint{{saturday, "20.00"}}, yahooCalls: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := chartSetup(t)
			now := time.Date(2026, 11, 23, 10, 0, 0, 0, marketdata.Berlin())
			e.h.clock = func() time.Time { return now }
			e.h.fx.Now = e.h.clock
			chartBuy(t, e.h, "google-user-1", e.pid, 18, saturday, "2", "10.00", "20.00")
			e.y.series["VHYD.L"] = chartSeries{"EUR", tc.yahoo}
			e.seedHistory(t, 18, "EUR", tc.stored, now)
			for visit := 1; visit <= 2; visit++ {
				checkDailyValues(t, readDailyValues(t, e, e.pid), "", dailyItemFixture{18, saturday, tc.points, []dailyPoint{{saturday, "20.00"}}})
				if got := e.y.calls(); got != tc.yahooCalls {
					t.Fatalf("visit %d: Yahoo chart calls = %d, want %d", visit, got, tc.yahooCalls)
				}
			}
		})
	}
}

func TestDailyValuesSymbolCacheWriteFailureIsAnAPIError(t *testing.T) {
	e := chartSetup(t)
	ctx := t.Context()
	const user = "google-user-1"
	// Yahoo resolves SAP's ISIN to SAP.DE. Give that symbol to a different
	// instrument so saving the resolved symbol trips the SQLite uniqueness constraint.
	if err := e.h.store.SetYahooSymbol(ctx, 2, "SAP.DE", chartNow); err != nil {
		t.Fatal(err)
	}
	if _, err := e.h.store.AddItems(ctx, user, e.pid, []int64{7}); err != nil {
		t.Fatal(err)
	}
	chartBuy(t, e.h, user, e.pid, 7, "2026-11-23", "2", "10.00", "20.00")
	if err := e.h.store.SaveHistory(ctx, 7, "SAP.DE", "EUR", marketdata.ProviderYahoo,
		[]marketdata.YahooPoint{{Day: "2026-11-24", Close: "10.0050"}}, chartNow); err != nil {
		t.Fatal(err)
	}

	w := featureRequest(e.handler, "GET", dailyValuesPath(e.pid), "", e.cookies...)
	if got := errorCode(t, w.Body.Bytes()); w.Code != 500 || got != "INTERNAL_ERROR" {
		t.Fatalf("symbol cache write failure: got HTTP %d %s, want HTTP 500 INTERNAL_ERROR", w.Code, w.Body)
	}
	ticker, _ := e.get(t, 7, http.StatusOK)
	if want := []chartPointJSON{{Day: "2026-11-24", CloseEur: "10.0050"}}; ticker.Warning != "YAHOO_UNAVAILABLE" || !reflect.DeepEqual(ticker.Points, want) {
		t.Fatalf("ticker chart: warning %q, points %+v; want YAHOO_UNAVAILABLE and %+v", ticker.Warning, ticker.Points, want)
	}
	if got := e.y.calls(); got != 0 {
		t.Fatalf("Yahoo chart calls = %d after the symbol-cache write failed", got)
	}
}

func TestDailyValuesEmptyNoListingAndOwnerScope(t *testing.T) {
	e := chartSetup(t)
	const user = "google-user-1"
	checkDailyValues(t, readDailyValues(t, e, e.pid), "")
	unlisted, err := e.h.store.SaveOnlineInstrument(t.Context(), marketdata.Result{
		FIGI: "BBG000000001", ExchCode: "GR", Ticker: "UNLISTED", Name: "Unlisted test stock", Type: "STOCK", Currency: "EUR",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.h.store.AddItems(t.Context(), user, e.pid, []int64{unlisted.ID}); err != nil {
		t.Fatal(err)
	}
	chartBuy(t, e.h, user, e.pid, unlisted.ID, "2026-11-23", "1", "10.00", "10.00")
	purchase := []dailyPoint{{"2026-11-23", "10.00"}}
	checkDailyValues(t, readDailyValues(t, e, e.pid), "YAHOO_UNAVAILABLE", dailyItemFixture{unlisted.ID, "2026-11-23", purchase, purchase})
	other := loginAs(t, e.h, e.handler, "other")
	for _, tc := range []struct {
		cookies []*http.Cookie
		id      int64
		status  int
		code    string
	}{
		{nil, e.pid, 401, "UNAUTHORIZED"},
		{other, e.pid, 404, "NOT_FOUND"},
		{e.cookies, 9999, 404, "NOT_FOUND"},
	} {
		w := featureRequest(e.handler, "GET", dailyValuesPath(tc.id), "", tc.cookies...)
		if got := errorCode(t, w.Body.Bytes()); w.Code != tc.status || got != tc.code {
			t.Fatalf("GET daily values: got %d %s, want %d %s", w.Code, got, tc.status, tc.code)
		}
	}
	if got := e.y.calls(); got != 0 {
		t.Fatalf("Yahoo chart calls = %d for an empty, unlisted or inaccessible portfolio", got)
	}
}
