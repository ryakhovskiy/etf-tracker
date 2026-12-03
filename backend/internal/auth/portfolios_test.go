package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"holdings/backend/internal/database"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func featureRequest(handler http.Handler, method, path, body string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, bytes.NewBufferString(body))
	for _, c := range cookies {
		r.AddCookie(c)
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	return w
}
func TestPortfolioEndpointsRequireSession(t *testing.T) {
	_, handler := auditHandler(t, ":memory:")
	for _, tc := range []struct{ method, path string }{{"GET", "/api/portfolios"}, {"POST", "/api/portfolios"}, {"GET", "/api/portfolios/1"}, {"PATCH", "/api/portfolios/1"}, {"DELETE", "/api/portfolios/1"}, {"POST", "/api/portfolios/1/items"}, {"DELETE", "/api/portfolios/1/items/1"}, {"GET", "/api/instruments/search?q=apple"}} {
		w := featureRequest(handler, tc.method, tc.path, "")
		if w.Code != 401 {
			t.Fatalf("%s %s: %d", tc.method, tc.path, w.Code)
		}
	}
}
func TestPortfolioAPI(t *testing.T) {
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
	for _, body := range []string{`{}`, `{"name":"  "}`, `{"name":null}`, `{"name":2}`, `{"name":"a","extra":1}`, `{"name":"a"} {}`} {
		request("POST", "/api/portfolios", body, 400)
	}
	w := request("POST", "/api/portfolios", `{"name":" Growth "}`, 201)
	var p database.Portfolio
	if err := json.Unmarshal(w.Body.Bytes(), &p); err != nil {
		t.Fatal(err)
	}
	if p.Name != "Growth" {
		t.Fatal(p)
	}
	path := fmt.Sprintf("/api/portfolios/%d", p.ID)
	request("POST", "/api/portfolios", `{"name":"growth"}`, 409)
	request("PATCH", path, `{"name":"Long term"}`, 200)
	request("GET", path, "", 200)
	for _, body := range []string{`{}`, `{"instrumentIds":[]}`, `{"instrumentIds":[999]}`, `{"instrumentIds":[1.5]}`} {
		request("POST", path+"/items", body, 400)
	}
	request("POST", path+"/items", `{"instrumentIds":[1,2]}`, 200)
	w = request("POST", path+"/items", `{"instrumentIds":[1,2]}`, 200)
	var result database.AddedItems
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || len(result.Added) != 0 || len(result.Skipped) != 2 {
		t.Fatalf("%s %v", w.Body.String(), err)
	}
	request("GET", "/api/instruments/search?q=aa", "", 400)
	request("GET", "/api/instruments/search?q=apple&portfolioId="+fmt.Sprint(p.ID), "", 200)
	request("DELETE", path+"/items/1", "", 204)
	request("DELETE", path+"/items/1", "", 404)
	if _, err := h.store.UpsertGoogleUser(context.Background(), "other", "other@example.com", "", ""); err != nil {
		t.Fatal(err)
	}
	foreign, err := h.store.SavePortfolio(context.Background(), "other", 0, "Private")
	if err != nil {
		t.Fatal(err)
	}
	foreignPath := fmt.Sprintf("/api/portfolios/%d", foreign.ID)
	for _, tc := range []struct{ method, path, body string }{{"GET", foreignPath, ""}, {"PATCH", foreignPath, `{"name":"Stolen"}`}, {"DELETE", foreignPath, ""}, {"POST", foreignPath + "/items", `{"instrumentIds":[1]}`}, {"DELETE", foreignPath + "/items/1", ""}, {"GET", "/api/instruments/search?q=apple&portfolioId=" + fmt.Sprint(foreign.ID), ""}} {
		request(tc.method, tc.path, tc.body, 404)
	}
	w = request("GET", "/api/portfolios", "", 200)
	var list struct {
		Portfolios []database.Portfolio `json:"portfolios"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil || len(list.Portfolios) != 1 {
		t.Fatal(w.Body.String(), err)
	}
	request("DELETE", path, "", 204)
	request("GET", path, "", 404)
}
func TestSignupCapCallback(t *testing.T) {
	h, handler := auditHandler(t, ":memory:")
	cookies := auditLogin(t, h, handler)
	for i := 0; i < 9; i++ {
		if _, err := h.store.UpsertGoogleUser(context.Background(), fmt.Sprint("user", i), "user@example.com", "", ""); err != nil {
			t.Fatal(err)
		}
	}
	auditGoogle(h, `{"sub":"eleventh","email":"new@example.com","email_verified":true}`)
	callback := auditRequest(handler, "GET", "/auth/google/callback?code=valid&state=s", "", &http.Cookie{Name: stateCookie, Value: "s"}, &http.Cookie{Name: verifierCookie, Value: "v"})
	if callback.Code != 302 || callback.Header().Get("Location") != "https://app.example.com/?error=signups_closed" {
		t.Fatalf("%d %s", callback.Code, callback.Header().Get("Location"))
	}
	for _, cookie := range callback.Result().Cookies() {
		if cookie.Name == accessCookie || cookie.Name == refreshCookie {
			t.Fatal("issued session cookie at cap")
		}
	}
	if _, err := h.store.UserByID(context.Background(), "eleventh"); err != database.ErrNotFound {
		t.Fatal("created user at cap", err)
	}
	if w := auditRequest(handler, "GET", "/auth/me", "", cookies...); w.Code != 200 {
		t.Fatal("existing session blocked")
	}
	auditLogin(t, h, handler)
}

func TestTransactionAPI(t *testing.T) {
	h, handler := auditHandler(t, ":memory:")
	cookies := auditLogin(t, h, handler)
	for _, tc := range []struct{ method, path string }{{"GET", "/saving-plan"}, {"GET", "/performance"}, {"GET", "/performance?instrumentIds=1"}, {"GET", "/performance?instrumentIds="}, {"GET", "/transactions"}, {"POST", "/transactions"}, {"DELETE", "/transactions/1"}} {
		w := featureRequest(handler, tc.method, "/api/portfolios/1"+tc.path, "")
		if w.Code != 401 {
			t.Fatalf("%s: %d", tc.path, w.Code)
		}
	}
	request := func(method, path, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := featureRequest(handler, method, path, body, cookies...)
		if w.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		return w
	}
	var p database.Portfolio
	w := request("POST", "/api/portfolios", `{"name":"Savings"}`, 201)
	if err := json.Unmarshal(w.Body.Bytes(), &p); err != nil {
		t.Fatal(err)
	}
	path := fmt.Sprintf("/api/portfolios/%d", p.ID)
	request("POST", path+"/items", `{"instrumentIds":[1]}`, 200)
	body := `{"date":"2025-01-01","lines":[{"instrumentId":1,"amount":"20.00","price":"10.0000","quantity":"2.000000"}]}`
	w = request("POST", path+"/transactions", body, 201)
	var tx struct {
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &tx); err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{"?instrumentIds=1", "?instrumentIds=1,1", "?instrumentIds=", "?instrumentIds=99"} {
		w := request("GET", path+"/performance"+query, "", 200)
		var perf database.Performance
		if err := json.Unmarshal(w.Body.Bytes(), &perf); err != nil {
			t.Fatal(err)
		}
		want := "0.00"
		if strings.Contains(query, "=1") {
			want = "20.00"
		}
		if perf.Invested != want {
			t.Fatal(query, perf)
		}
	}
	for _, query := range []string{"?instrumentIds=0", "?instrumentIds=-1", "?instrumentIds=abc", "?instrumentIds=1,", "?instrumentIds=1&instrumentIds=2", "?instrumentIds=" + strings.Repeat("1,", 100) + "1"} {
		request("GET", path+"/performance"+query, "", 400)
	}
	w = request("POST", path+"/transactions", body, 409)
	if !bytes.Contains(w.Body.Bytes(), []byte("DUPLICATE_TRANSACTION")) {
		t.Fatal(w.Body.String())
	}
	request("POST", path+"/transactions", `{"date":"2025-01-01","lines":[{"instrumentId":1,"amount":"20,00","price":"10","quantity":"2"}]}`, 400)
	request("POST", path+"/transactions", `{"date":"2025-01-01","lines":[{"instrumentId":1,"amount":20,"price":"10","quantity":"2"}]}`, 400)
	request("GET", path+"/transactions?page=0", "", 400)
	for _, size := range []string{"0", "251", "-1", "abc"} {
		request("GET", path+"/transactions?pageSize="+size, "", 400)
	}
	request("GET", path+"/transactions?pageSize=25", "", 200)
	for _, endpoint := range []string{"saving-plan", "transactions", "performance", "performance?instrumentIds=1", "performance?instrumentIds="} {
		request("GET", path+"/"+endpoint, "", 200)
	}
	request("DELETE", path+"/items/1", "", 409)
	if _, err := h.store.UpsertGoogleUser(context.Background(), "other", "other@example.com", "", ""); err != nil {
		t.Fatal(err)
	}
	foreign, _ := h.store.SavePortfolio(context.Background(), "other", 0, "Private")
	foreignPath := fmt.Sprintf("/api/portfolios/%d", foreign.ID)
	for _, endpoint := range []string{"saving-plan", "transactions", "performance"} {
		request("GET", foreignPath+"/"+endpoint, "", 404)
	}
	request("POST", foreignPath+"/transactions", body, 404)
	request("DELETE", foreignPath+fmt.Sprintf("/transactions/%d", tx.ID), "", 404)
	own2 := request("POST", "/api/portfolios", `{"name":"Second"}`, 201)
	var second database.Portfolio
	if err := json.Unmarshal(own2.Body.Bytes(), &second); err != nil {
		t.Fatal(err)
	}
	request("DELETE", fmt.Sprintf("/api/portfolios/%d/transactions/%d", second.ID, tx.ID), "", 404)
	request("DELETE", path+fmt.Sprintf("/transactions/%d", tx.ID), "", 204)
	request("DELETE", path+"/items/1", "", 204)
}

func TestPortfolioItemsAndPayDelayAPI(t *testing.T) {
	h, handler := auditHandler(t, ":memory:")
	for _, route := range []struct{ method, path string }{{"GET", "/api/portfolios/1/items"}, {"PUT", "/api/users/me/instruments/1/pay-delay"}} {
		if w := featureRequest(handler, route.method, route.path, ""); w.Code != 401 {
			t.Fatal(route, w.Code)
		}
	}
	cookies := auditLogin(t, h, handler)
	ctx := context.Background()
	user := cookiesUser(t, h, cookies)
	p, err := h.store.SavePortfolio(ctx, user, 0, "Pay delays")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = h.store.AddItems(ctx, user, p.ID, []int64{20}); err != nil {
		t.Fatal(err)
	}
	put := func(id int64, body string, status int) string {
		t.Helper()
		w := featureRequest(handler, "PUT", fmt.Sprintf("/api/users/me/instruments/%d/pay-delay", id), body, cookies...)
		if w.Code != status {
			t.Fatalf("%d %s: %d %s", id, body, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	put(20, `{"payDelayDays":30}`, 200)
	put(20, `{"payDelayDays":91}`, 400)
	put(20, `{"payDelayDays":1.5}`, 400)
	put(20, `{}`, 400)
	put(7, `{"payDelayDays":5}`, 404) // not in any of the user's portfolios
	w := featureRequest(handler, "GET", fmt.Sprintf("/api/portfolios/%d/items", p.ID), "", cookies...)
	var items []database.PortfolioItemOverview
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &items) != nil || len(items) != 1 || items[0].InstrumentID != 20 || items[0].PayDelayDays != 30 {
		t.Fatal(w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"latestQuote":null`) {
		t.Fatal(w.Body.String())
	}
}
