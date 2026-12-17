package auth

import (
	"encoding/json"
	"fmt"
	"slices"
	"testing"
)

func TestPerformanceEndpointInvestedTotalsJSON(t *testing.T) {
	f, _, _ := newFilterPortfolio(t)
	var emptyPortfolio struct {
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal(f.handlerRequest("POST", "/api/portfolios", `{"name":"Empty"}`, 201).Body.Bytes(), &emptyPortfolio); err != nil {
		t.Fatal(err)
	}
	check := func(path string, dates, investedTotals []string, invested string) {
		t.Helper()
		body := f.handlerRequest("GET", path, "", 200).Body.Bytes()
		var got struct {
			Dates          []string `json:"dates"`
			InvestedTotals []string `json:"investedTotals"`
			Invested       string   `json:"invested"`
		}
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatalf("%s: %v: %s", path, err, body)
		}
		if got.InvestedTotals == nil || !slices.Equal(got.InvestedTotals, investedTotals) || !slices.Equal(got.Dates, dates) || got.Invested != invested {
			t.Fatalf("%s: want dates %v, investedTotals %#v, invested %s; got %s", path, dates, investedTotals, invested, body)
		}
	}
	path := f.path + "/performance"
	check(path, []string{"2025-01-01", "2025-01-02"}, []string{"90.00", "100.00"}, "100.00")
	check(path+"?instrumentIds=1", []string{"2025-01-01", "2025-01-02"}, []string{"20.00", "30.00"}, "30.00")
	check(path+"?instrumentIds=2,3", []string{"2025-01-01"}, []string{"70.00"}, "70.00")
	check(path+"?instrumentIds=", []string{}, []string{}, "0.00")
	check(path+"?instrumentIds=99", []string{}, []string{}, "0.00")
	check(fmt.Sprintf("/api/portfolios/%d/performance", emptyPortfolio.ID), []string{}, []string{}, "0.00")
}

func TestQAInstrumentFilterIntegerBoundariesAndStructuredErrors(t *testing.T) {
	f, _, handler := newFilterPortfolio(t)
	for _, endpoint := range []string{"/transactions", "/performance"} {
		t.Run(endpoint, func(t *testing.T) {
			// A positive int64 outside the portfolio is valid and simply matches nothing.
			f.handlerRequest("GET", f.path+endpoint+"?instrumentIds=9223372036854775807", "", 200)
			for _, query := range []string{
				"?instrumentIds=9223372036854775808",
				"?instrumentIds=-9223372036854775809",
				"?instrumentIds=1%00", "?instrumentIds=1%0A", "?instrumentIds=1%20",
				"?instrumentIds=1e2", "?instrumentIds=0x1", "?instrumentIds=1%2C%2C2",
				"?instrumentIds=1&instrumentIds=", "?instrumentIds=&instrumentIds=1",
			} {
				w := f.handlerRequest("GET", f.path+endpoint+query, "", 400)
				var body struct {
					Error struct {
						Code    string `json:"code"`
						Message string `json:"message"`
					} `json:"error"`
				}
				if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.Error.Code != "INVALID_ITEMS" || body.Error.Message == "" {
					t.Fatalf("%s: expected structured INVALID_ITEMS, got %s (%v)", query, w.Body.String(), err)
				}
			}
			for _, query := range []string{"?instrumentIds=", "?instrumentIds=1", "?instrumentIds=0"} {
				if response := featureRequest(handler, "GET", f.path+endpoint+query, ""); response.Code != 401 {
					t.Fatalf("unauthenticated %s: %d %s", query, response.Code, response.Body.String())
				}
			}
		})
	}
}
