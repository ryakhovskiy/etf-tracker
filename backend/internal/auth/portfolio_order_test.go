package auth

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"testing"

	"holdings/backend/internal/database"
)

func TestPortfolioOrderAPI(t *testing.T) {
	h, handler := auditHandler(t, ":memory:")
	alice := loginAs(t, h, handler, "alice")
	bob := loginAs(t, h, handler, "bob")
	const listPath = "/api/portfolios"
	const orderPath = listPath + "/order"
	idsBody := func(ids ...int64) string {
		body, err := json.Marshal(map[string][]int64{"portfolioIds": ids})
		if err != nil {
			t.Fatal(err)
		}
		return string(body)
	}
	request := func(t *testing.T, cookies []*http.Cookie, method, path, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := featureRequest(handler, method, path, body, cookies...)
		if w.Code != status {
			t.Fatalf("%s %s: got %d %s, want %d", method, path, w.Code, w.Body, status)
		}
		return w
	}
	create := func(cookies []*http.Cookie, name string) int64 {
		t.Helper()
		w := request(t, cookies, "POST", listPath, fmt.Sprintf(`{"name":%q}`, name), http.StatusCreated)
		var p database.Portfolio
		if err := json.Unmarshal(w.Body.Bytes(), &p); err != nil || p.ID <= 0 {
			t.Fatalf("created portfolio: %s (%v)", w.Body, err)
		}
		return p.ID
	}
	type listResponse struct {
		Portfolios []database.Portfolio
		Limit      int
	}
	checkList := func(t *testing.T, w *httptest.ResponseRecorder, want ...int64) listResponse {
		t.Helper()
		var result listResponse
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Portfolios == nil || result.Limit != h.store.Limits().Portfolios {
			t.Fatalf("portfolio list: %s (%v)", w.Body, err)
		}
		ids := make([]int64, 0, len(result.Portfolios))
		for _, p := range result.Portfolios {
			ids = append(ids, p.ID)
		}
		if !slices.Equal(ids, want) {
			t.Fatalf("portfolio list %v, want %v", ids, want)
		}
		return result
	}
	checkError := func(t *testing.T, w *httptest.ResponseRecorder, want string) {
		t.Helper()
		var result errorBody
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Error.Code != want {
			t.Fatalf("want %s, got %s (%v)", want, w.Body, err)
		}
	}

	checkError(t, request(t, nil, "PUT", orderPath, `{"portfolioIds":[]}`, http.StatusUnauthorized), "UNAUTHORIZED")
	checkList(t, request(t, alice, "PUT", orderPath, `{"portfolioIds":[]}`, http.StatusOK))
	one := create(alice, "Zulu")
	foreignOne := create(bob, "Private first")
	two := create(alice, "Bravo")
	foreignTwo := create(bob, "Private second")
	three := create(alice, "Alpha")
	checkList(t, request(t, alice, "GET", listPath, "", http.StatusOK), one, two, three)
	checkList(t, request(t, bob, "PUT", orderPath, idsBody(foreignTwo, foreignOne), http.StatusOK), foreignTwo, foreignOne)

	saved := checkList(t, request(t, alice, "PUT", orderPath, idsBody(three, one, two), http.StatusOK), three, one, two)
	current := checkList(t, request(t, alice, "GET", listPath, "", http.StatusOK), three, one, two)
	if !reflect.DeepEqual(saved, current) {
		t.Fatalf("PUT response %+v differs from GET response %+v", saved, current)
	}
	request(t, alice, "GET", fmt.Sprintf("%s/%d", listPath, one), "", http.StatusOK)

	for _, tc := range []struct {
		name   string
		body   string
		status int
		code   string
	}{
		{"missing id", idsBody(two, three), 409, "PORTFOLIOS_STALE"},
		{"extra id", idsBody(two, three, one, 99999), 409, "PORTFOLIOS_STALE"},
		{"foreign id", idsBody(two, three, foreignOne), 409, "PORTFOLIOS_STALE"},
		{"duplicate id", idsBody(two, three, two), 409, "PORTFOLIOS_STALE"},
		{"empty list", `{"portfolioIds":[]}`, 409, "PORTFOLIOS_STALE"},
		{"malformed JSON", `{"portfolioIds":[}`, 400, "INVALID_BODY"},
		{"unknown key", `{"portfolioIds":[],"extra":1}`, 400, "INVALID_BODY"},
		{"missing list", `{}`, 400, "INVALID_BODY"},
		{"null list", `{"portfolioIds":null}`, 400, "INVALID_BODY"},
		{"unexpected after JSON", `{"portfolioIds":[]} {}`, 400, "INVALID_BODY"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			checkError(t, request(t, alice, "PUT", orderPath, tc.body, tc.status), tc.code)
			checkList(t, request(t, alice, "GET", listPath, "", http.StatusOK), three, one, two)
			checkList(t, request(t, bob, "GET", listPath, "", http.StatusOK), foreignTwo, foreignOne)
		})
	}
}
