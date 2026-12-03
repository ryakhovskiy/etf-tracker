package database

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"holdings/backend/internal/marketdata"
)

// favoritePortfolio creates a portfolio for user holding the instruments.
func favoritePortfolio(t *testing.T, s *Store, user, name string, ids ...int64) int64 {
	t.Helper()
	ctx := context.Background()
	p, err := s.SavePortfolio(ctx, user, 0, name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.AddItems(ctx, user, p.ID, ids); err != nil {
		t.Fatal(err)
	}
	return p.ID
}

func star(t *testing.T, s *Store, user string, ids ...int64) {
	t.Helper()
	for _, id := range ids {
		if _, err := s.StarFavorite(context.Background(), user, id); err != nil {
			t.Fatalf("star %d: %v", id, err)
		}
	}
}

// favoriteOrder returns the favorite ids in order and fails unless the positions
// are exactly 0..n-1.
func favoriteOrder(t *testing.T, s *Store, user string) []int64 {
	t.Helper()
	list, err := s.Favorites(context.Background(), user)
	if err != nil {
		t.Fatal(err)
	}
	ids := []int64{}
	for i, f := range list {
		if f.Position != i {
			t.Fatalf("positions not contiguous from 0: %+v", list)
		}
		ids = append(ids, f.InstrumentID)
	}
	return ids
}

func TestFavoritesStarOrderUnstarAndCompaction(t *testing.T) {
	s := featureStore(t)
	ctx := context.Background()
	favoritePortfolio(t, s, "alice", "Main", 1, 2, 3, 4)
	for i, id := range []int64{3, 1, 2} {
		if pos, err := s.StarFavorite(ctx, "alice", id); err != nil || pos != i {
			t.Fatalf("star %d: position %d err %v", id, pos, err)
		}
	}
	if pos, err := s.StarFavorite(ctx, "alice", 1); err != nil || pos != 1 {
		t.Fatalf("starring again must keep the place: %d %v", pos, err)
	}
	if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, []int64{3, 1, 2}) {
		t.Fatalf("star order %v", got)
	}
	if err := s.ReorderFavorites(ctx, "alice", []int64{2, 3, 1}); err != nil {
		t.Fatal(err)
	}
	if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, []int64{2, 3, 1}) {
		t.Fatalf("reordered %v", got)
	}
	// Unstar the first: the rest move up without gaps.
	if err := s.UnstarFavorite(ctx, "alice", 2); err != nil {
		t.Fatal(err)
	}
	if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, []int64{3, 1}) {
		t.Fatalf("compacted %v", got)
	}
	if err := s.UnstarFavorite(ctx, "alice", 2); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unstar twice: %v", err)
	}
	// A new star appends after the compacted tail.
	star(t, s, "alice", 4)
	if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, []int64{3, 1, 4}) {
		t.Fatalf("append after compaction %v", got)
	}
	// Favorites are independent of portfolios: an instrument that no portfolio of
	// the user holds can be starred too, and appends like any other.
	if pos, err := s.StarFavorite(ctx, "alice", 5); err != nil || pos != 3 {
		t.Fatalf("unheld star: %d %v", pos, err)
	}
	if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, []int64{3, 1, 4, 5}) {
		t.Fatalf("unheld star order %v", got)
	}
	if _, err := s.StarFavorite(ctx, "alice", 999999); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown instrument star: %v", err)
	}
}

func TestFavoritesStaleOrderChangesNothing(t *testing.T) {
	s := featureStore(t)
	ctx := context.Background()
	favoritePortfolio(t, s, "alice", "Main", 1, 2, 3)
	star(t, s, "alice", 1, 2, 3)
	for name, ids := range map[string][]int64{
		"missing":   {3, 1},
		"extra":     {3, 1, 2, 4},
		"duplicate": {3, 3, 1},
		"foreign":   {3, 1, 9},
		"empty":     {},
	} {
		if err := s.ReorderFavorites(ctx, "alice", ids); !errors.Is(err, ErrFavoritesStale) {
			t.Fatalf("%s: %v", name, err)
		}
		if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, []int64{1, 2, 3}) {
			t.Fatalf("%s changed the order to %v", name, got)
		}
	}
	// Same set in the current order is a valid no-op.
	if err := s.ReorderFavorites(ctx, "alice", []int64{1, 2, 3}); err != nil {
		t.Fatal(err)
	}
	// No favorites at all: only the empty list is current.
	if err := s.ReorderFavorites(ctx, "bob", []int64{}); err != nil {
		t.Fatal(err)
	}
	if err := s.ReorderFavorites(ctx, "bob", []int64{1}); !errors.Is(err, ErrFavoritesStale) {
		t.Fatal(err)
	}
}

func TestFavoritesSurviveItemAndPortfolioRemoval(t *testing.T) {
	s := featureStore(t)
	ctx := context.Background()
	a := favoritePortfolio(t, s, "alice", "A", 1, 2, 3)
	b := favoritePortfolio(t, s, "alice", "B", 2, 4)
	star(t, s, "alice", 1, 2, 3, 4)
	want := []int64{1, 2, 3, 4}

	// Removing an item never un-stars it, whether or not another portfolio holds it.
	for _, item := range []int64{2, 1} {
		if err := s.RemoveItem(ctx, "alice", a, item); err != nil {
			t.Fatal(err)
		}
		if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, want) {
			t.Fatalf("removing %d changed the favorites: %v", item, got)
		}
	}
	// A refused removal (item has transactions) changes nothing either.
	if _, err := s.CreateTransaction(ctx, "alice", a, TransactionInput{Date: "2026-11-02", Lines: []TransactionLine{{InstrumentID: 3, Amount: "100", Price: "100", Quantity: "1"}}}); err != nil {
		t.Fatal(err)
	}
	if err := s.RemoveItem(ctx, "alice", a, 3); !errors.Is(err, ErrItemHasTransactions) {
		t.Fatal(err)
	}
	if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, want) {
		t.Fatalf("refused removal changed favorites %v", got)
	}
	// Deleting portfolios keeps every star, even those no portfolio holds any more.
	for _, id := range []int64{b, a} {
		if err := s.DeletePortfolio(ctx, "alice", id); err != nil {
			t.Fatal(err)
		}
		if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, want) {
			t.Fatalf("deleting portfolio %d changed the favorites: %v", id, got)
		}
	}
	// A refused delete (foreign portfolio) leaves favorites alone.
	c := favoritePortfolio(t, s, "bob", "C", 1)
	star(t, s, "bob", 1)
	if err := s.DeletePortfolio(ctx, "alice", c); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if got := favoriteOrder(t, s, "bob"); !reflect.DeepEqual(got, []int64{1}) {
		t.Fatalf("foreign delete changed favorites %v", got)
	}
	// Only the user's own un-star removes one.
	if err := s.UnstarFavorite(ctx, "alice", 2); err != nil {
		t.Fatal(err)
	}
	if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, []int64{1, 3, 4}) {
		t.Fatalf("manual unstar %v", got)
	}
}

func TestFavoriteReadsOneTitleWithItsFigures(t *testing.T) {
	s := featureStore(t)
	ctx := context.Background()
	star(t, s, "alice", 2, 1)
	f, err := s.Favorite(ctx, "alice", 1)
	if err != nil || f.InstrumentID != 1 || f.Position != 1 || f.Name == "" || f.Ticker == "" || !reflect.DeepEqual(f.Reasons, []string{"NO_QUOTE"}) {
		t.Fatalf("%+v %v", f, err)
	}
	if _, err = s.Favorite(ctx, "alice", 3); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unstarred title: %v", err)
	}
	if _, err = s.Favorite(ctx, "bob", 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another user's star: %v", err)
	}
	if has, err := s.HasQuote(ctx, 1); err != nil || has {
		t.Fatalf("HasQuote before any quote: %v %v", has, err)
	}
	q := summaryTestQuote(1, "10.0000", "9.0000")
	q.QuoteDate, q.FetchedAt = "2026-11-13", time.Date(2026, 11, 13, 12, 0, 0, 0, time.UTC)
	if err = s.SaveQuote(ctx, q, ""); err != nil {
		t.Fatal(err)
	}
	if has, err := s.HasQuote(ctx, 1); err != nil || !has {
		t.Fatalf("HasQuote after a quote: %v %v", has, err)
	}
	if f, err = s.Favorite(ctx, "alice", 1); err != nil || f.PriceEUR == nil || *f.PriceEUR != "10.0000" {
		t.Fatalf("%+v %v", f, err)
	}
}

func TestFavoritesUserIsolation(t *testing.T) {
	s := featureStore(t)
	ctx := context.Background()
	a := favoritePortfolio(t, s, "alice", "A", 1, 2)
	favoritePortfolio(t, s, "bob", "B", 2, 3)
	star(t, s, "alice", 1, 2)
	// Bob does not hold 1, but the title exists, so he can star it for himself.
	// Alice's stars are untouched and bob sees only his own.
	if got := favoriteOrder(t, s, "bob"); len(got) != 0 {
		t.Fatalf("bob sees %v", got)
	}
	star(t, s, "bob", 1)
	if got := favoriteOrder(t, s, "bob"); !reflect.DeepEqual(got, []int64{1}) {
		t.Fatalf("bob %v", got)
	}
	if err := s.UnstarFavorite(ctx, "bob", 1); err != nil {
		t.Fatal(err)
	}
	if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, []int64{1, 2}) {
		t.Fatalf("bob's un-star reached alice: %v", got)
	}
	if err := s.UnstarFavorite(ctx, "bob", 2); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unstarred another user's favorite: %v", err)
	}
	if err := s.ReorderFavorites(ctx, "bob", []int64{2, 1}); !errors.Is(err, ErrFavoritesStale) {
		t.Fatal(err)
	}
	star(t, s, "bob", 3, 2)
	if err := s.ReorderFavorites(ctx, "bob", []int64{2, 3}); err != nil {
		t.Fatal(err)
	}
	if got := favoriteOrder(t, s, "alice"); !reflect.DeepEqual(got, []int64{1, 2}) {
		t.Fatalf("alice affected by bob: %v", got)
	}
	if got := favoriteOrder(t, s, "bob"); !reflect.DeepEqual(got, []int64{2, 3}) {
		t.Fatalf("bob %v", got)
	}
	// Item listings carry only the caller's own star.
	items, err := s.PortfolioItems(ctx, "alice", a)
	if err != nil || len(items) != 2 || !items[0].Favorite || !items[1].Favorite {
		t.Fatalf("alice items %+v %v", items, err)
	}
	if err := s.UnstarFavorite(ctx, "alice", 2); err != nil {
		t.Fatal(err)
	}
	items, _ = s.PortfolioItems(ctx, "alice", a)
	byID := map[int64]bool{}
	for _, it := range items {
		byID[it.InstrumentID] = it.Favorite
	}
	if !byID[1] || byID[2] {
		t.Fatalf("favorite flag per item %v", byID)
	}
	if got := favoriteOrder(t, s, "bob"); !reflect.DeepEqual(got, []int64{2, 3}) {
		t.Fatalf("bob lost a star when alice unstarred: %v", got)
	}
}

func TestFavoritesQuoteFiguresAndReasons(t *testing.T) {
	s := featureStore(t)
	ctx := context.Background()
	favoritePortfolio(t, s, "alice", "A", 1)
	star(t, s, "alice", 1)

	list, _ := s.Favorites(ctx, "alice")
	if len(list) != 1 || list[0].PriceEUR != nil || list[0].Change != nil || list[0].AsOf != nil || !reflect.DeepEqual(list[0].Reasons, []string{"NO_QUOTE"}) || list[0].Name == "" || list[0].Ticker == "" {
		t.Fatalf("no quote: %+v", list)
	}

	for _, tc := range []struct {
		name, currency, price, original, previous, rate, previousRate string
		price4, change, percent                                       string
		reasons                                                       []string
	}{
		{"EUR", "EUR", "42.0400", "42.0400", "42.6800", "", "", "42.0400", "-0.64", "-1.50", []string{}},
		{"USD with the previous day's rate", "USD", "108.0000", "120.0000", "100.0000", "0.90000000", "0.80000000", "108.0000", "28.00", "35.00", []string{}},
		{"USD without the previous rate gives no change", "USD", "108.0000", "120.0000", "100.0000", "0.90000000", "", "108.0000", "", "", []string{"FX_PREVIOUS_UNAVAILABLE"}},
		{"pence convert through GBP once", "GBp", "58.9086", "4930.0000", "4900.0000", "1.19490000", "1.19700000", "58.9086", "0.26", "0.44", []string{}},
		{"South African cents convert through ZAR", "ZAc", "0.5000", "1000.0000", "900.0000", "0.05000000", "0.04000000", "0.5000", "0.14", "38.89", []string{}},
		{"no previous close", "EUR", "10.0000", "10.0000", "", "", "", "10.0000", "", "", []string{"NO_PREVIOUS_CLOSE"}},
		{"foreign without any rate", "USD", "9.0000", "10.0000", "10.0000", "", "", "9.0000", "", "", []string{"NO_PREVIOUS_CLOSE"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := summaryTestQuote(1, tc.price, tc.previous)
			q.Currency, q.OrigPrice, q.FXRate, q.PrevFXRate = tc.currency, tc.original, tc.rate, tc.previousRate
			q.QuoteDate = "2026-11-13"
			q.FetchedAt = time.Date(2026, 11, 13, 12, 0, 0, 0, time.UTC).Add(time.Duration(len(tc.name)) * time.Minute)
			if err := s.SaveQuote(ctx, q, ""); err != nil {
				t.Fatal(err)
			}
			// Make this the newest quote regardless of insertion order.
			if _, err := s.db.ExecContext(ctx, "DELETE FROM price_quotes WHERE instrument_id=1 AND id<?", lastQuoteID(t, s)); err != nil {
				t.Fatal(err)
			}
			list, err := s.Favorites(ctx, "alice")
			if err != nil || len(list) != 1 {
				t.Fatalf("%v %+v", err, list)
			}
			f := list[0]
			if f.PriceEUR == nil || *f.PriceEUR != tc.price4 {
				t.Fatalf("price %v want %s", f.PriceEUR, tc.price4)
			}
			if f.AsOf == nil || f.AsOf.QuoteDate != "2026-11-13" || f.AsOf.QuoteTime == nil || !f.AsOf.QuoteTime.Equal(q.QuoteTime) || !f.AsOf.FetchedAt.Equal(q.FetchedAt) || !f.AsOf.Realtime || !reflect.DeepEqual(f.AsOf.Providers, []string{"YAHOO"}) {
				t.Fatalf("a quoted favorite must carry asOf: %+v", f.AsOf)
			}
			if tc.change == "" {
				if f.Change != nil {
					t.Fatalf("change %+v", f.Change)
				}
			} else if f.Change == nil || f.Change.Amount != tc.change || f.Change.Percent == nil || *f.Change.Percent != tc.percent {
				t.Fatalf("change %+v want %s (%s%%)", f.Change, tc.change, tc.percent)
			}
			if !reflect.DeepEqual(f.Reasons, tc.reasons) {
				t.Fatalf("reasons %v want %v", f.Reasons, tc.reasons)
			}
		})
	}
}

func lastQuoteID(t *testing.T, s *Store) int64 {
	t.Helper()
	var id int64
	if err := s.db.QueryRow("SELECT MAX(id) FROM price_quotes WHERE instrument_id=1").Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestFavoritesJoinTheRefreshSet(t *testing.T) {
	s := featureStore(t)
	ctx := context.Background()
	favoritePortfolio(t, s, "alice", "A", 1, 2, 3)
	// Hold 1 only; star 1 (held and favorite), 2 (not held) and nothing else.
	b := favoritePortfolio(t, s, "alice", "B", 1)
	if _, err := s.CreateTransaction(ctx, "alice", b, TransactionInput{Date: "2026-11-02", Lines: []TransactionLine{{InstrumentID: 1, Amount: "100", Price: "100", Quantity: "1"}}}); err != nil {
		t.Fatal(err)
	}
	ids := func(user string) []int64 {
		rows, err := s.UserPricedInstruments(ctx, user)
		if err != nil {
			t.Fatal(err)
		}
		out := []int64{}
		for _, r := range rows {
			out = append(out, r.InstrumentID)
		}
		return out
	}
	if got := ids("alice"); !reflect.DeepEqual(got, []int64{1}) {
		t.Fatalf("held only %v", got)
	}
	star(t, s, "alice", 2, 1)
	if got := ids("alice"); !reflect.DeepEqual(got, []int64{1, 2}) {
		t.Fatalf("held + favorites, de-duplicated and sorted: %v", got)
	}
	if got := ids("bob"); len(got) != 0 {
		t.Fatalf("another user's favorites leaked into the refresh set: %v", got)
	}
	// Freshness considers the favorite's quote even though it is not held.
	if _, ok, err := s.NewestPricedFetchedAt(ctx, "alice"); err != nil || ok {
		t.Fatalf("no quotes yet: %v %v", ok, err)
	}
	q := summaryTestQuote(2, "50", "49")
	if err := s.SaveQuote(ctx, q, ""); err != nil {
		t.Fatal(err)
	}
	newest, ok, err := s.NewestPricedFetchedAt(ctx, "alice")
	if err != nil || !ok || !newest.Equal(q.FetchedAt) {
		t.Fatalf("favorite quote ignored: %v %v %v", newest, ok, err)
	}
	// Unstarring leaves the set (still-held titles stay).
	if err := s.UnstarFavorite(ctx, "alice", 2); err != nil {
		t.Fatal(err)
	}
	if got := ids("alice"); !reflect.DeepEqual(got, []int64{1}) {
		t.Fatalf("after unstar %v", got)
	}
}

func TestSearchAndMatchOnlineCarryTheCallersFavoriteFlag(t *testing.T) {
	s := featureStore(t)
	ctx := context.Background()
	p := favoritePortfolio(t, s, "alice", "A", 1)
	star(t, s, "alice", 1, 2) // 1 is held and starred, 2 is starred only
	search := func(user string, portfolio int64) map[int64]Instrument {
		t.Helper()
		out := map[int64]Instrument{}
		for _, id := range []int64{1, 2} {
			var ticker string
			if err := s.db.QueryRowContext(ctx, "SELECT ticker FROM instruments WHERE id=?", id).Scan(&ticker); err != nil {
				t.Fatal(err)
			}
			list, err := s.Search(ctx, user, ticker, portfolio)
			if err != nil {
				t.Fatal(err)
			}
			for _, i := range list {
				if i.ID == id {
					out[id] = i
				}
			}
		}
		return out
	}
	got := search("alice", p)
	if !got[1].Favorite || !got[1].InPortfolio || !got[2].Favorite || got[2].InPortfolio {
		t.Fatalf("alice with a portfolio: 1=%+v 2=%+v", got[1], got[2])
	}
	// The header search names no portfolio: inPortfolio is false, favorite stays.
	got = search("alice", 0)
	if !got[1].Favorite || got[1].InPortfolio || !got[2].Favorite {
		t.Fatalf("alice without a portfolio: 1=%+v 2=%+v", got[1], got[2])
	}
	// Another user's stars are invisible.
	for id, i := range search("bob", 0) {
		if i.Favorite {
			t.Fatalf("bob sees alice's star on %d", id)
		}
	}
	// Online rows resolve to stored instruments (by ISIN) and carry the same flags.
	var isin1, isin2 string
	if err := s.db.QueryRowContext(ctx, "SELECT isin FROM instruments WHERE id=1").Scan(&isin1); err != nil {
		t.Fatal(err)
	}
	if err := s.db.QueryRowContext(ctx, "SELECT isin FROM instruments WHERE id=2").Scan(&isin2); err != nil {
		t.Fatal(err)
	}
	match := func(user string, portfolio int64) []marketdata.Result {
		t.Helper()
		rows := []marketdata.Result{{ISIN: isin1}, {ISIN: isin2}, {ISIN: "US0000000000"}}
		if err := s.MatchOnline(ctx, user, portfolio, rows); err != nil {
			t.Fatal(err)
		}
		return rows
	}
	rows := match("alice", p)
	if rows[0].ExistingInstrumentID != 1 || !rows[0].InPortfolio || !rows[0].Favorite || rows[1].ExistingInstrumentID != 2 || rows[1].InPortfolio || !rows[1].Favorite || rows[2].ExistingInstrumentID != 0 || rows[2].Favorite {
		t.Fatalf("alice %+v", rows)
	}
	rows = match("alice", 0)
	if rows[0].InPortfolio || !rows[0].Favorite {
		t.Fatalf("alice without a portfolio %+v", rows)
	}
	for _, r := range match("bob", 0) {
		if r.Favorite || r.InPortfolio {
			t.Fatalf("bob %+v", r)
		}
	}
	if err := s.MatchOnline(ctx, "bob", p, []marketdata.Result{{ISIN: isin1}}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another user's portfolio: %v", err)
	}
}

func TestTickerBaseOpensAnyInstrumentButBuysStayUserScoped(t *testing.T) {
	s := featureStore(t)
	ctx := context.Background()
	p := favoritePortfolio(t, s, "alice", "A", 1)
	if _, err := s.CreateTransaction(ctx, "alice", p, TransactionInput{Date: "2026-11-02", Lines: []TransactionLine{{InstrumentID: 1, Amount: "100", Price: "100", Quantity: "1"}}}); err != nil {
		t.Fatal(err)
	}
	held, err := s.TickerBase(ctx, "alice", 1)
	if err != nil || len(held.Buys) != 1 || held.Buys[0].PortfolioID != p {
		t.Fatalf("held %+v %v", held.Buys, err)
	}
	// Bob holds nothing, yet the title opens for him, with no buys of alice.
	other, err := s.TickerBase(ctx, "bob", 1)
	if err != nil || other.Buys == nil || len(other.Buys) != 0 || other.Instrument.Name != held.Instrument.Name || other.Favorite {
		t.Fatalf("not held %+v %v", other, err)
	}
	// A title nobody holds opens too, and shows the caller's own star.
	star(t, s, "bob", 3)
	free, err := s.TickerBase(ctx, "bob", 3)
	if err != nil || len(free.Buys) != 0 || !free.Favorite || free.Instrument.ID != 3 {
		t.Fatalf("unheld %+v %v", free, err)
	}
	if _, err = s.TickerBase(ctx, "bob", 999999); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown instrument: %v", err)
	}
}
