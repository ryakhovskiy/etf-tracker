package auth

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"holdings/backend/internal/database"
)

type filterPortfolio struct {
	handlerRequest func(method, path, body string, status int) *httptest.ResponseRecorder
	path           string
	mixed, single  int64
}

func newFilterPortfolio(t *testing.T) (filterPortfolio, *Handler, http.Handler) {
	t.Helper()
	h, handler := auditHandler(t, ":memory:")
	cookies := auditLogin(t, h, handler)
	request := func(method, path, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := featureRequest(handler, method, path, body, cookies...)
		if w.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		return w
	}
	var p database.Portfolio
	if err := json.Unmarshal(request("POST", "/api/portfolios", `{"name":"Filter"}`, 201).Body.Bytes(), &p); err != nil {
		t.Fatal(err)
	}
	path := fmt.Sprintf("/api/portfolios/%d", p.ID)
	request("POST", path+"/items", `{"instrumentIds":[1,2,3]}`, 200)
	create := func(body string) int64 {
		var tx struct {
			ID int64 `json:"id"`
		}
		if err := json.Unmarshal(request("POST", path+"/transactions", body, 201).Body.Bytes(), &tx); err != nil {
			t.Fatal(err)
		}
		return tx.ID
	}
	mixed := create(`{"date":"2025-01-01","lines":[
		{"instrumentId":1,"amount":"20.00","price":"10","quantity":"2"},
		{"instrumentId":2,"amount":"30.00","price":"10","quantity":"3"},
		{"instrumentId":3,"amount":"40.00","price":"10","quantity":"4"}]}`)
	single := create(`{"date":"2025-01-02","lines":[{"instrumentId":1,"amount":"10.00","price":"10","quantity":"1"}]}`)
	return filterPortfolio{request, path, mixed, single}, h, handler
}

type filterPage struct {
	Lines []struct {
		ID            int64 `json:"id"`
		TransactionID int64 `json:"transactionId"`
		InstrumentID  int64 `json:"instrumentId"`
	} `json:"lines"`
	Total  int                                   `json:"total"`
	Groups map[string]map[string]json.RawMessage `json:"groups"`
}

func (f filterPortfolio) transactions(t *testing.T, query string) filterPage {
	t.Helper()
	var page filterPage
	if err := json.Unmarshal(f.handlerRequest("GET", f.path+"/transactions"+query, "", 200).Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	return page
}

func TestTransactionsEndpointFiltersByInstrumentIDs(t *testing.T) {
	f, _, _ := newFilterPortfolio(t)
	all := f.transactions(t, "")
	if all.Total != 4 || len(all.Groups) != 2 {
		t.Fatalf("%+v", all)
	}
	for id, group := range all.Groups {
		if string(group["allLines"]) != string(group["totalLines"]) {
			t.Fatalf("unfiltered tx %s: allLines %s totalLines %s", id, group["allLines"], group["totalLines"])
		}
	}
	for query, want := range map[string]int{"?instrumentIds=1": 2, "?instrumentIds=2,3": 2, "?instrumentIds=1,2,3": 4, "?instrumentIds=3,3": 1, "?instrumentIds=99": 0, "?instrumentIds=": 0} {
		got := f.transactions(t, query)
		if got.Total != want || len(got.Lines) != want {
			t.Fatalf("%s: %+v", query, got)
		}
	}
	got := f.transactions(t, "?instrumentIds=2,3&page=1&pageSize=1")
	if got.Total != 2 || len(got.Lines) != 1 || got.Lines[0].InstrumentID != 2 {
		t.Fatalf("paging must follow the filtered set: %+v", got)
	}
	group := f.transactions(t, "?instrumentIds=1").Groups[fmt.Sprint(f.mixed)]
	if string(group["allLines"]) != "3" || string(group["totalLines"]) != "1" {
		t.Fatalf("allLines must count the whole transaction: %v", group)
	}
	if group := f.transactions(t, "?instrumentIds=1").Groups[fmt.Sprint(f.single)]; string(group["allLines"]) != "1" || string(group["totalLines"]) != "1" {
		t.Fatalf("%v", group)
	}
	empty := f.handlerRequest("GET", f.path+"/transactions?instrumentIds=", "", 200).Body.String()
	if strings.TrimSpace(empty) != `{"lines":[],"total":0,"page":1,"groups":{}}` {
		t.Fatal(empty)
	}
}

// Both endpoints share one parser, so every malformed selection is rejected the same way.
func TestInstrumentIDsParserIsSharedByBothEndpoints(t *testing.T) {
	f, _, _ := newFilterPortfolio(t)
	bad := []string{
		"?instrumentIds=0", "?instrumentIds=-1", "?instrumentIds=abc", "?instrumentIds=1,", "?instrumentIds=,1", "?instrumentIds=1,,2", "?instrumentIds=1.5",
		"?instrumentIds=%201", "?instrumentIds=99999999999999999999",
		"?instrumentIds=1&instrumentIds=2", "?instrumentIds=&instrumentIds=",
		"?instrumentIds=" + strings.Repeat("1,", 100) + "1",
	}
	for _, endpoint := range []string{"/performance", "/transactions"} {
		for _, query := range bad {
			w := f.handlerRequest("GET", f.path+endpoint+query, "", 400)
			if !strings.Contains(w.Body.String(), `"INVALID_ITEMS"`) {
				t.Fatalf("%s%s: %s", endpoint, query, w.Body.String())
			}
		}
		// Exactly 100 IDs is the limit; absent and empty are valid.
		for _, query := range []string{"", "?instrumentIds=", "?instrumentIds=" + strings.Repeat("1,", 99) + "1", "?instrumentIds=1,2,3"} {
			f.handlerRequest("GET", f.path+endpoint+query, "", 200)
		}
	}
	// Page validation still applies, with or without a filter.
	f.handlerRequest("GET", f.path+"/transactions?instrumentIds=1&page=0", "", 400)
	f.handlerRequest("GET", f.path+"/transactions?instrumentIds=1&pageSize=251", "", 400)
}

func TestFilterEndpointsAreUserScopedAndAuthenticated(t *testing.T) {
	f, h, handler := newFilterPortfolio(t)
	other := featureRequest(handler, "GET", f.path+"/transactions?instrumentIds=1", "")
	if other.Code != 401 {
		t.Fatal(other.Code)
	}
	if _, err := h.store.UpsertGoogleUser(t.Context(), "other", "other@example.com", "", ""); err != nil {
		t.Fatal(err)
	}
	foreign, err := h.store.SavePortfolio(t.Context(), "other", 0, "Private")
	if err != nil {
		t.Fatal(err)
	}
	for _, endpoint := range []string{"/transactions", "/performance"} {
		for _, query := range []string{"", "?instrumentIds=1", "?instrumentIds="} {
			f.handlerRequest("GET", fmt.Sprintf("/api/portfolios/%d%s%s", foreign.ID, endpoint, query), "", 404)
		}
	}
}

func TestPerformanceEndpointSeriesCarryTicker(t *testing.T) {
	f, _, _ := newFilterPortfolio(t)
	for _, query := range []string{"", "?instrumentIds=1,2", "?instrumentIds=3"} {
		var perf struct {
			Series []map[string]any `json:"series"`
		}
		if err := json.Unmarshal(f.handlerRequest("GET", f.path+"/performance"+query, "", 200).Body.Bytes(), &perf); err != nil {
			t.Fatal(err)
		}
		want := map[string]int{"": 3, "?instrumentIds=1,2": 2, "?instrumentIds=3": 1}[query]
		if len(perf.Series) != want {
			t.Fatalf("%q: %v", query, perf.Series)
		}
		for _, series := range perf.Series {
			if ticker, ok := series["ticker"].(string); !ok || ticker == "" || series["name"] == nil || series["instrumentId"] == nil || series["values"] == nil {
				t.Fatalf("%q: %v", query, series)
			}
		}
	}
}
