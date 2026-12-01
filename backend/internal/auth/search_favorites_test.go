package auth

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"
)

// loginAs signs a second user in through the real OAuth callback.
func loginAs(t *testing.T, h *Handler, handler http.Handler, sub string) []*http.Cookie {
	t.Helper()
	auditGoogle(h, fmt.Sprintf(`{"sub":%q,"email":%q,"email_verified":true,"name":%q}`, sub, sub+"@example.com", sub))
	start := auditRequest(handler, "GET", "/auth/google", "")
	location, err := url.Parse(start.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	callback := auditRequest(handler, "GET", "/auth/google/callback?code=valid&state="+location.Query().Get("state"), "", start.Result().Cookies()...)
	if callback.Code != 302 {
		t.Fatalf("login %s: %d %s", sub, callback.Code, callback.Body.String())
	}
	return callback.Result().Cookies()
}

type errorBody struct {
	Error struct{ Code, Message string }
}

func requireInvalidQuery(t *testing.T, code int, body []byte, message string) {
	t.Helper()
	var e errorBody
	if code != 400 || json.Unmarshal(body, &e) != nil || e.Error.Code != "INVALID_QUERY" || e.Error.Message != message {
		t.Fatalf("want 400 INVALID_QUERY %q, got %d %s", message, code, body)
	}
}

func TestSearchConfigRequiresSessionAndServesTheSharedRules(t *testing.T) {
	h, handler := auditHandler(t, ":memory:")
	if w := featureRequest(handler, "GET", "/api/config/search", ""); w.Code != 401 {
		t.Fatalf("no session: %d", w.Code)
	}
	cookies := auditLogin(t, h, handler)
	read := func() map[string]int {
		w := featureRequest(handler, "GET", "/api/config/search", "", cookies...)
		var out map[string]int
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
		return out
	}
	if got := read(); !reflect.DeepEqual(got, map[string]int{"minQueryLength": 3, "onlineDelayMs": 0}) {
		t.Fatalf("%v", got)
	}
	h.searchDelayMS = 2500
	if got := read(); !reflect.DeepEqual(got, map[string]int{"minQueryLength": 3, "onlineDelayMs": 2500}) {
		t.Fatalf("%v", got)
	}
	if w := featureRequest(handler, "POST", "/api/config/search", "{}", cookies...); w.Code != 405 && w.Code != 404 {
		t.Fatalf("config is read-only: %d", w.Code)
	}
}

func TestSearchMinimumIsThreeCharactersOnBothEndpoints(t *testing.T) {
	_, handler, cookies, _, _, avCalls := yahooPrimary(t)
	local := func(q string) (int, []byte) {
		w := featureRequest(handler, "GET", "/api/instruments/search?q="+url.QueryEscape(q), "", cookies...)
		return w.Code, w.Body.Bytes()
	}
	online := func(q string) (int, []byte) {
		w := featureRequest(handler, "GET", "/api/instruments/search/online?q="+url.QueryEscape(q), "", cookies...)
		return w.Code, w.Body.Bytes()
	}
	// Below the minimum (after trimming; runes, not bytes): refused.
	for _, q := range []string{"", "a", "ab", "  ab  ", "äö", "   "} {
		code, body := local(q)
		requireInvalidQuery(t, code, body, "Enter at least 3 characters.")
		code, body = online(q)
		requireInvalidQuery(t, code, body, "Enter between 3 and 200 characters.")
	}
	// At the minimum: accepted (three runes may be more than three bytes).
	for _, q := range []string{"abc", "  abc ", "äöü", "SAP"} {
		if code, body := local(q); code != 200 {
			t.Fatalf("local %q: %d %s", q, code, body)
		}
		if code, body := online(q); code != 200 {
			t.Fatalf("online %q: %d %s", q, code, body)
		}
	}
	// The upper bound is unchanged.
	if code, body := online(strings.Repeat("a", 201)); code != 400 {
		t.Fatalf("201 characters: %d %s", code, body)
	}
	if code, body := online(strings.Repeat("a", 200)); code != 200 {
		t.Fatalf("200 characters: %d %s", code, body)
	}
	if *avCalls != 0 {
		t.Fatal("a plain search spent Alpha Vantage")
	}
}

type flaggedLocal struct {
	ID          int64
	InPortfolio bool
	Favorite    bool
}

type flaggedOnline struct {
	ExistingInstrumentID int64
	InPortfolio          bool
	Favorite             bool
}

func localFlags(t *testing.T, handler http.Handler, cookies []*http.Cookie, q string, portfolio int64) (int, map[int64]flaggedLocal) {
	t.Helper()
	path := "/api/instruments/search?q=" + url.QueryEscape(q)
	if portfolio != 0 {
		path += fmt.Sprintf("&portfolioId=%d", portfolio)
	}
	w := featureRequest(handler, "GET", path, "", cookies...)
	var rows []flaggedLocal
	out := map[int64]flaggedLocal{}
	if w.Code == 200 {
		if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
			t.Fatal(err)
		}
		for _, r := range rows {
			out[r.ID] = r
		}
	}
	return w.Code, out
}

func onlineFlags(t *testing.T, handler http.Handler, cookies []*http.Cookie, q string, portfolio int64) (int, []flaggedOnline, []byte) {
	t.Helper()
	path := "/api/instruments/search/online?q=" + url.QueryEscape(q)
	if portfolio != 0 {
		path += fmt.Sprintf("&portfolioId=%d", portfolio)
	}
	w := featureRequest(handler, "GET", path, "", cookies...)
	var out struct{ Results []flaggedOnline }
	if w.Code == 200 {
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
	}
	return w.Code, out.Results, w.Body.Bytes()
}

func TestSearchesCarryTheFavoriteFlagWithAnOptionalPortfolio(t *testing.T) {
	h, handler, cookies, _, _, avCalls := yahooPrimary(t)
	pid := summaryPortfolio(t, h, "google-user-1", "Mine", []int64{18}, nil)
	seedOldQuote(t, h, 18, 7)
	for _, id := range []string{"18", "7"} {
		if w := featureRequest(handler, "PUT", "/api/favorites/"+id, "", cookies...); w.Code != 200 {
			t.Fatalf("star %s: %d", id, w.Code)
		}
	}
	const isin18 = "IE00B8GKDB10"
	ref7, err := h.store.InstrumentRef(context.Background(), 7)
	if err != nil || ref7.ISIN == "" {
		t.Fatalf("%+v %v", ref7, err)
	}

	// Local: held and starred, then starred only; portfolioId is optional.
	code, rows := localFlags(t, handler, cookies, isin18, pid)
	if code != 200 || !rows[18].InPortfolio || !rows[18].Favorite {
		t.Fatalf("with portfolio: %d %+v", code, rows)
	}
	code, rows = localFlags(t, handler, cookies, isin18, 0)
	if code != 200 || rows[18].InPortfolio || !rows[18].Favorite {
		t.Fatalf("without portfolio: %d %+v", code, rows)
	}
	if _, rows = localFlags(t, handler, cookies, ref7.ISIN, pid); rows[7].InPortfolio || !rows[7].Favorite {
		t.Fatalf("starred, not held: %+v", rows)
	}
	// A title that is neither held nor starred has both flags off.
	if _, rows = localFlags(t, handler, cookies, "US0378331005", 0); !(rows[1].ID == 1 && !rows[1].InPortfolio && !rows[1].Favorite) {
		t.Fatalf("unstarred: %+v", rows)
	}

	// Online: the matched stored instrument decides the flags.
	code, online, body := onlineFlags(t, handler, cookies, isin18, pid)
	if code != 200 || len(online) != 1 || online[0].ExistingInstrumentID != 18 || !online[0].InPortfolio || !online[0].Favorite {
		t.Fatalf("online with portfolio: %d %s", code, body)
	}
	code, online, body = onlineFlags(t, handler, cookies, isin18, 0)
	if code != 200 || len(online) != 1 || online[0].InPortfolio || !online[0].Favorite {
		t.Fatalf("online without portfolio: %d %s", code, body)
	}
	// Unstarring clears the flag again.
	if w := featureRequest(handler, "DELETE", "/api/favorites/18", "", cookies...); w.Code != 204 {
		t.Fatal(w.Code)
	}
	if _, online, body = onlineFlags(t, handler, cookies, isin18, 0); len(online) != 1 || online[0].Favorite {
		t.Fatalf("after unstar: %s", body)
	}

	// Another user sees none of it, and cannot use this user's portfolio.
	other := loginAs(t, h, handler, "google-user-2")
	if w := featureRequest(handler, "PUT", "/api/favorites/18", "", other...); w.Code != 200 {
		t.Fatalf("second user stars the same title: %d", w.Code)
	}
	if _, rows = localFlags(t, handler, other, ref7.ISIN, 0); rows[7].Favorite {
		t.Fatalf("local flag leaked to another user: %+v", rows)
	}
	if _, rows = localFlags(t, handler, other, isin18, 0); !rows[18].Favorite {
		t.Fatalf("own star missing: %+v", rows)
	}
	if code, _ = localFlags(t, handler, other, isin18, pid); code != 404 {
		t.Fatalf("local search in another user's portfolio: %d", code)
	}
	if code, _, _ = onlineFlags(t, handler, other, isin18, pid); code != 404 {
		t.Fatalf("online search in another user's portfolio: %d", code)
	}
	if *avCalls != 0 {
		t.Fatal("Alpha Vantage was called")
	}
}

// An online row echoed back to POST /api/instruments, exactly as the search
// returned it (favorite and inPortfolio included), is accepted.
func TestOnlineRowRoundTripsThroughInstrumentCreation(t *testing.T) {
	_, handler, cookies, _, _, _ := yahooPrimary(t)
	w := featureRequest(handler, "GET", "/api/instruments/search/online?q=SAP%20SE", "", cookies...)
	var out struct{ Results []json.RawMessage }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || len(out.Results) == 0 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(string(out.Results[0]), `"favorite":false`) {
		t.Fatalf("online rows carry the favorite flag: %s", out.Results[0])
	}
	post := featureRequest(handler, "POST", "/api/instruments", string(out.Results[0]), cookies...)
	var created struct {
		ID       int64
		Favorite bool
	}
	if post.Code != 200 || json.Unmarshal(post.Body.Bytes(), &created) != nil || created.ID < 1 {
		t.Fatalf("echoing the row back: %d %s", post.Code, post.Body.String())
	}
	// And the new title can be starred straight away.
	if w := featureRequest(handler, "PUT", fmt.Sprintf("/api/favorites/%d", created.ID), "", cookies...); w.Code != 200 {
		t.Fatalf("star: %d %s", w.Code, w.Body.String())
	}
}

type starResponse struct {
	InstrumentID int64 `json:"instrumentId"`
	Position     int   `json:"position"`
	Favorite     struct {
		InstrumentID int64
		Name, Ticker string
		Position     int
		PriceEUR     *string `json:"priceEur"`
		AsOf         *struct{ QuoteDate string }
		Reasons      []string
	}
}

func star(t *testing.T, handler http.Handler, cookies []*http.Cookie, id int64) starResponse {
	t.Helper()
	w := featureRequest(handler, "PUT", fmt.Sprintf("/api/favorites/%d", id), "", cookies...)
	var out starResponse
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || out.InstrumentID != id || out.Favorite.InstrumentID != id {
		t.Fatalf("star %d: %d %s", id, w.Code, w.Body.String())
	}
	return out
}

func TestStarringAnUnpricedTitleFetchesOneYahooQuote(t *testing.T) {
	h, handler, cookies, y, _, avCalls := yahooPrimary(t)
	ctx := context.Background()
	if err := h.store.LinkYahooSymbol(ctx, 7, "SAP.DE"); err != nil {
		t.Fatal(err)
	}
	// 7 is held by no portfolio of the user and has no quote at all.
	if has, _ := h.store.HasQuote(ctx, 7); has {
		t.Fatal("precondition: no stored quote")
	}
	got := star(t, handler, cookies, 7)
	if got.Favorite.PriceEUR == nil || *got.Favorite.PriceEUR != "210.7500" || got.Favorite.AsOf == nil || len(got.Favorite.Reasons) > 1 || got.Favorite.Name == "" || got.Position != 0 {
		t.Fatalf("the response carries the new figures: %+v", got)
	}
	for _, r := range got.Favorite.Reasons {
		if r == "NO_QUOTE" {
			t.Fatalf("priced favorite still says NO_QUOTE: %+v", got)
		}
	}
	if y.total() != 1 || y.count("/SAP.DE") != 1 {
		t.Fatalf("exactly one Yahoo chart request expected: %v", y.calls)
	}
	if has, _ := h.store.HasQuote(ctx, 7); !has {
		t.Fatal("the quote was not stored")
	}
	list := getFavorites(t, handler, cookies)
	if len(list) != 1 || list[0].PriceEUR == nil || *list[0].PriceEUR != "210.7500" {
		t.Fatalf("the favorites tile is priced: %+v", list)
	}
	// Starring again, or another user starring the now priced title: no new call.
	star(t, handler, cookies, 7)
	other := loginAs(t, h, handler, "google-user-2")
	if got := star(t, handler, other, 7); got.Favorite.PriceEUR == nil {
		t.Fatalf("the second user sees the shared quote: %+v", got)
	}
	if y.total() != 1 {
		t.Fatalf("a priced title must cost no call: %d", y.total())
	}
	if *avCalls != 0 {
		t.Fatal("Alpha Vantage was called")
	}
}

func TestStarringAnAlreadyPricedTitleMakesNoProviderCall(t *testing.T) {
	h, handler, cookies, y, _, avCalls := yahooPrimary(t)
	if err := h.store.LinkYahooSymbol(context.Background(), 7, "SAP.DE"); err != nil {
		t.Fatal(err)
	}
	seedOldQuote(t, h, 7)
	got := star(t, handler, cookies, 7)
	if got.Favorite.PriceEUR == nil || *got.Favorite.PriceEUR != "10.0000" || got.Favorite.AsOf == nil || got.Favorite.AsOf.QuoteDate != "2020-01-02" {
		t.Fatalf("the stored quote is used as is: %+v", got)
	}
	if y.total() != 0 || *avCalls != 0 {
		t.Fatalf("provider calls: yahoo %d av %d", y.total(), *avCalls)
	}
}

func TestStarringSucceedsWhenTheQuoteFetchFails(t *testing.T) {
	// Yahoo refuses every request.
	h, handler, cookies, y, _, _ := yahooPrimary(t)
	y.fail = 429
	if err := h.store.LinkYahooSymbol(context.Background(), 7, "SAP.DE"); err != nil {
		t.Fatal(err)
	}
	got := star(t, handler, cookies, 7)
	if got.Favorite.PriceEUR != nil || got.Favorite.AsOf != nil || !reflect.DeepEqual(got.Favorite.Reasons, []string{"NO_QUOTE"}) {
		t.Fatalf("a failed fetch leaves the tile unpriced: %+v", got)
	}
	if list := getFavorites(t, handler, cookies); len(list) != 1 || list[0].InstrumentID != 7 {
		t.Fatalf("the star must stand: %+v", list)
	}
	if has, _ := h.store.HasQuote(context.Background(), 7); has {
		t.Fatal("no quote may be stored after a failure")
	}

	// A title Yahoo does not know (no symbol): the same, with a 200.
	_, handler2, cookies2, _, _, _ := yahooPrimary(t)
	if got := star(t, handler2, cookies2, 2); !reflect.DeepEqual(got.Favorite.Reasons, []string{"NO_QUOTE"}) || got.Favorite.PriceEUR != nil {
		t.Fatalf("unknown to Yahoo: %+v", got)
	}
}

// blockingYahoo never answers until its request context ends.
type blockingYahoo struct{}

func (blockingYahoo) Get(ctx context.Context, _ string) (int, http.Header, []byte, error) {
	<-ctx.Done()
	return 0, nil, nil, ctx.Err()
}

func TestStarTimeQuoteFetchIsBounded(t *testing.T) {
	h, handler, cookies, _, _, _ := yahooPrimary(t)
	h.yahoo.Transport = blockingYahoo{}
	h.starQuoteWait = 100 * time.Millisecond
	if err := h.store.LinkYahooSymbol(context.Background(), 7, "SAP.DE"); err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	got := star(t, handler, cookies, 7)
	if took := time.Since(began); took > 5*time.Second {
		t.Fatalf("the star waited %s for a hanging Yahoo", took)
	}
	if got.Favorite.PriceEUR != nil || !reflect.DeepEqual(got.Favorite.Reasons, []string{"NO_QUOTE"}) {
		t.Fatalf("%+v", got)
	}
	if list := getFavorites(t, handler, cookies); len(list) != 1 {
		t.Fatalf("the star must stand: %+v", list)
	}
}

func TestStarringAnUnknownInstrumentIsA404WithoutProviderCalls(t *testing.T) {
	_, handler, cookies, y, _, _ := yahooPrimary(t)
	for _, id := range []string{"999999", "0", "-3", "x"} {
		w := featureRequest(handler, "PUT", "/api/favorites/"+id, "", cookies...)
		if w.Code != 404 || errorCode(t, w.Body.Bytes()) != "NOT_FOUND" {
			t.Fatalf("%s: %d %s", id, w.Code, w.Body.String())
		}
	}
	if y.total() != 0 {
		t.Fatalf("Yahoo called for an unknown title: %v", y.calls)
	}
	if w := featureRequest(handler, "PUT", "/api/favorites/7", ""); w.Code != 401 {
		t.Fatalf("no session: %d", w.Code)
	}
}

func TestChartOfATitleTheCallerDoesNotHoldHasNoBuysOfOthers(t *testing.T) {
	e := chartSetup(t)
	e.seedComplete(t, 18, "EUR", chartFrom)
	chartBuy(t, e.h, "google-user-1", e.pid, 18, "2026-11-03", "5", "50.50", "252.50")
	mine, _ := e.get(t, 18, 200)
	if len(mine.Buys) != 1 {
		t.Fatalf("own buys %+v", mine.Buys)
	}
	other := loginAs(t, e.h, e.handler, "google-user-2")
	w := featureRequest(e.handler, "GET", "/api/instruments/18/chart", "", other...)
	var res chartResult
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &res) != nil {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	if res.Buys == nil || len(res.Buys) != 0 || len(res.Points) != len(mine.Points) || res.Favorite {
		t.Fatalf("another user's chart: buys %+v points %d favorite %v", res.Buys, len(res.Points), res.Favorite)
	}
	if !strings.Contains(w.Body.String(), `"buys":[]`) {
		t.Fatalf("buys must be an empty array: %s", w.Body.String())
	}
	// Their own star shows, only for them.
	if w := featureRequest(e.handler, "PUT", "/api/favorites/18", "", other...); w.Code != 200 {
		t.Fatal(w.Code)
	}
	w = featureRequest(e.handler, "GET", "/api/instruments/18/chart", "", other...)
	if json.Unmarshal(w.Body.Bytes(), &res) != nil || !res.Favorite {
		t.Fatalf("%s", w.Body.String())
	}
	if again, _ := e.get(t, 18, 200); again.Favorite {
		t.Fatal("the star leaked to the first user")
	}
	// A title with no history and no holder is NO_PRICE_HISTORY, not "not found".
	if _, code := e.get(t, 3, 404); code != "NO_PRICE_HISTORY" {
		t.Fatalf("unheld title without history: %s", code)
	}
}
