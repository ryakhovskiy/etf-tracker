package database

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"time"

	"holdings/backend/internal/marketdata"
)

// filterFixture holds two transactions over five instruments: a mixed
// five-line purchase on 2025-01-03 and a later single-line purchase of 1.
type filterFixture struct {
	s             *Store
	portfolio     int64
	mixed, single int64
	tickers       map[int64]string
}

func newFilterFixture(t *testing.T) filterFixture {
	t.Helper()
	s := featureStore(t)
	ctx := context.Background()
	p, err := s.SavePortfolio(ctx, "alice", 0, "Filter")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.AddItems(ctx, "alice", p.ID, []int64{1, 2, 3, 4, 5}); err != nil {
		t.Fatal(err)
	}
	mixed, err := s.CreateTransaction(ctx, "alice", p.ID, TransactionInput{Date: "2025-01-03", Lines: []TransactionLine{
		{InstrumentID: 1, Price: "10", Quantity: "2", Amount: "20"},
		{InstrumentID: 2, Price: "20", Quantity: "1", Amount: "20"},
		{InstrumentID: 3, Price: "5", Quantity: "3", Amount: "15"},
		{InstrumentID: 4, Price: "10", Quantity: "1", Amount: "10"},
		{InstrumentID: 5, Price: "10", Quantity: "1", Amount: "10"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	single, err := s.CreateTransaction(ctx, "alice", p.ID, TransactionInput{Date: "2025-01-05", Lines: []TransactionLine{{InstrumentID: 1, Price: "20", Quantity: "1", Amount: "20"}}})
	if err != nil {
		t.Fatal(err)
	}
	// Instrument 1 (2 units bought at 10) gains 2.00 on the mixed purchase;
	// instrument 2 loses 3.00. Instruments 3-5 stay unpriced.
	at := time.Date(2025, 1, 6, 12, 0, 0, 0, time.UTC)
	for i, q := range []marketdata.Quote{
		{InstrumentID: 1, Price: "11.0000", OrigPrice: "11.0000", Currency: "EUR", QuoteDate: "2025-01-06"},
		{InstrumentID: 2, Price: "17.0000", OrigPrice: "17.0000", Currency: "EUR", QuoteDate: "2025-01-06"},
	} {
		q.FetchedAt = at.Add(time.Duration(i) * time.Minute)
		if err := s.SaveQuote(ctx, &q, ""); err != nil {
			t.Fatal(err)
		}
	}
	all, err := s.Transactions(ctx, "alice", p.ID, 1, 50)
	if err != nil {
		t.Fatal(err)
	}
	tickers := map[int64]string{}
	for _, line := range all.Lines {
		tickers[line.InstrumentID] = line.Ticker
	}
	return filterFixture{s: s, portfolio: p.ID, mixed: mixed, single: single, tickers: tickers}
}

func (f filterFixture) page(t *testing.T, page, size int, ids []int64) TransactionPage {
	t.Helper()
	got, err := f.s.TransactionsForInstruments(context.Background(), "alice", f.portfolio, page, size, ids)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func instrumentsOf(lines []TransactionRow) []int64 {
	out := []int64{}
	for _, l := range lines {
		out = append(out, l.InstrumentID)
	}
	return out
}

func TestTransactionsFilterShowsOnlyMatchingLines(t *testing.T) {
	f := newFilterFixture(t)
	got := f.page(t, 1, 50, []int64{2, 4})
	if got.Total != 2 || !reflect.DeepEqual(instrumentsOf(got.Lines), []int64{2, 4}) {
		t.Fatalf("a mixed transaction must show only its matching lines: %+v", got)
	}
	if len(got.Groups) != 1 || got.Groups[f.mixed].AllLines != 5 {
		t.Fatalf("the transaction without matching lines must be absent: %+v", got.Groups)
	}
	// Both transactions match instrument 1; the newest comes first.
	got = f.page(t, 1, 50, []int64{1})
	if got.Total != 2 || !reflect.DeepEqual(instrumentsOf(got.Lines), []int64{1, 1}) || got.Lines[0].TransactionID != f.single || got.Lines[1].TransactionID != f.mixed {
		t.Fatalf("unexpected order: %+v", got)
	}
	// Lines are returned as they are: only the filter changes which are shown.
	full := f.page(t, 1, 50, nil)
	for _, line := range got.Lines {
		var orig TransactionRow
		for _, candidate := range full.Lines {
			if candidate.ID == line.ID {
				orig = candidate
			}
		}
		a, _ := json.Marshal(line)
		b, _ := json.Marshal(orig)
		if string(a) != string(b) {
			t.Fatalf("filtered line differs from the unfiltered line:\n%s\n%s", a, b)
		}
	}
}

func TestTransactionsFilterTotalsAndPagesCoverTheFilteredSet(t *testing.T) {
	f := newFilterFixture(t)
	ids := []int64{1, 2, 3}
	var seen []int64
	for page := 1; page <= 4; page++ {
		got := f.page(t, page, 2, ids)
		if got.Total != 4 || got.Page != page {
			t.Fatalf("page %d: total must count the matching lines only: %+v", page, got)
		}
		seen = append(seen, instrumentsOf(got.Lines)...)
		if page > 2 && len(got.Lines) != 0 {
			t.Fatalf("page %d must be empty: %+v", page, got)
		}
	}
	if !reflect.DeepEqual(seen, []int64{1, 1, 2, 3}) {
		t.Fatalf("pages lost or repeated lines: %v", seen)
	}
	// A group split across pages keeps the same summary on both.
	first, second := f.page(t, 1, 3, ids), f.page(t, 2, 3, ids)
	if !reflect.DeepEqual(first.Groups[f.mixed], second.Groups[f.mixed]) || len(second.Lines) != 1 {
		t.Fatalf("summary must not depend on the page: %+v %+v", first, second)
	}
}

func TestTransactionsFilterGroupSummaryUsesMatchingLines(t *testing.T) {
	f := newFilterFixture(t)
	// Whole transaction: instruments 1 (+2.00) and 2 (-3.00) are priced, 3-5 are not.
	full := f.page(t, 1, 50, nil).Groups[f.mixed]
	if full.PricedLines != 2 || full.TotalLines != 5 || full.AllLines != 5 || full.TransactionChange == nil || full.Change != "-1.00" {
		t.Fatalf("unexpected unfiltered summary: %+v", full)
	}
	one := f.page(t, 1, 50, []int64{1}).Groups[f.mixed]
	if one.PricedLines != 1 || one.TotalLines != 1 || one.AllLines != 5 || one.TransactionChange == nil || one.Change != "2.00" || one.ChangePct == nil || *one.ChangePct != "10.00" {
		t.Fatalf("summary must cover the shown line only: %+v", one)
	}
	pair := f.page(t, 1, 50, []int64{2, 3}).Groups[f.mixed]
	if pair.PricedLines != 1 || pair.TotalLines != 2 || pair.AllLines != 5 || pair.Change != "-3.00" {
		t.Fatalf("unexpected summary: %+v", pair)
	}
	unpriced := f.page(t, 1, 50, []int64{4, 5}).Groups[f.mixed]
	if unpriced.PricedLines != 0 || unpriced.TotalLines != 2 || unpriced.AllLines != 5 || unpriced.TransactionChange != nil {
		t.Fatalf("a group without priced lines has no change: %+v", unpriced)
	}
}

func TestTransactionsAllLinesIgnoresFilterAndPaging(t *testing.T) {
	f := newFilterFixture(t)
	for _, ids := range [][]int64{nil, {1}, {1, 2, 3, 4, 5}, {5}} {
		for page := 1; page <= 3; page++ {
			got := f.page(t, page, 1, ids)
			for id, group := range got.Groups {
				want := 5
				if id == f.single {
					want = 1
				}
				if group.AllLines != want {
					t.Fatalf("ids %v page %d tx %d: allLines %d, want %d", ids, page, id, group.AllLines, want)
				}
			}
		}
	}
	raw, err := json.Marshal(f.page(t, 1, 50, []int64{1}).Groups[f.mixed])
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil || fields["allLines"] != float64(5) || fields["totalLines"] != float64(1) {
		t.Fatal(string(raw), err)
	}
}

func TestTransactionsEmptySelectionHasNoLines(t *testing.T) {
	f := newFilterFixture(t)
	got := f.page(t, 1, 50, []int64{})
	if got.Total != 0 || got.Page != 1 || got.Lines == nil || len(got.Lines) != 0 || got.Groups == nil || len(got.Groups) != 0 {
		t.Fatalf("%+v", got)
	}
	raw, _ := json.Marshal(got)
	if string(raw) != `{"lines":[],"total":0,"page":1,"groups":{}}` {
		t.Fatal(string(raw))
	}
	// Instruments outside the portfolio match nothing.
	if got := f.page(t, 1, 50, []int64{99, 12345}); got.Total != 0 || len(got.Lines) != 0 || len(got.Groups) != 0 {
		t.Fatalf("%+v", got)
	}
	// Past the end of a filtered set.
	if got := f.page(t, 9, 50, []int64{1}); got.Total != 2 || len(got.Lines) != 0 || len(got.Groups) != 0 {
		t.Fatalf("%+v", got)
	}
}

func TestTransactionsWithoutSelectionIsUnchanged(t *testing.T) {
	f := newFilterFixture(t)
	plain, err := f.s.Transactions(context.Background(), "alice", f.portfolio, 1, 50)
	if err != nil {
		t.Fatal(err)
	}
	everyone := f.page(t, 1, 50, []int64{1, 2, 3, 4, 5})
	nilSel := f.page(t, 1, 50, nil)
	if !reflect.DeepEqual(plain, nilSel) || !reflect.DeepEqual(plain, everyone) {
		t.Fatalf("selecting every position must equal no filter:\n%+v\n%+v", plain, everyone)
	}
	if plain.Total != 6 || plain.Groups[f.mixed].AllLines != plain.Groups[f.mixed].TotalLines {
		t.Fatalf("%+v", plain)
	}
}

func TestTransactionsFilterIsUserScoped(t *testing.T) {
	f := newFilterFixture(t)
	if _, err := f.s.TransactionsForInstruments(context.Background(), "bob", f.portfolio, 1, 50, []int64{1}); !errors.Is(err, ErrNotFound) {
		t.Fatal("another user's portfolio must stay not found", err)
	}
	if _, err := f.s.PerformanceForInstruments(context.Background(), "bob", f.portfolio, []int64{1}); !errors.Is(err, ErrNotFound) {
		t.Fatal("another user's portfolio must stay not found", err)
	}
}

func TestFilterLinesByInstruments(t *testing.T) {
	lines := []TransactionRow{{InstrumentID: 1}, {InstrumentID: 2}, {InstrumentID: 1}}
	if got := filterLinesByInstruments(lines, nil); !reflect.DeepEqual(got, lines) {
		t.Fatal("nil keeps every line", got)
	}
	if got := filterLinesByInstruments(lines, []int64{}); got == nil || len(got) != 0 {
		t.Fatal("empty keeps none, as a non-nil slice", got)
	}
	if got := filterLinesByInstruments(lines, []int64{1, 1, 7}); !reflect.DeepEqual(instrumentsOf(got), []int64{1, 1}) {
		t.Fatal("duplicates and unknown IDs are harmless", got)
	}
	if len(lines) != 3 {
		t.Fatal("the input must not change")
	}
}

func TestPerformanceSeriesCarryTheTicker(t *testing.T) {
	f := newFilterFixture(t)
	for name, ids := range map[string][]int64{"unfiltered": nil, "filtered": {2, 4}} {
		perf, err := f.s.PerformanceForInstruments(context.Background(), "alice", f.portfolio, ids)
		if err != nil {
			t.Fatal(err)
		}
		if len(perf.Series) == 0 {
			t.Fatal(name, "no series")
		}
		for _, series := range perf.Series {
			if series.Ticker == "" || series.Ticker != f.tickers[series.InstrumentID] {
				t.Fatalf("%s: series %d ticker %q, want %q", name, series.InstrumentID, series.Ticker, f.tickers[series.InstrumentID])
			}
		}
		raw, _ := json.Marshal(perf.Series[0])
		var fields map[string]any
		if err := json.Unmarshal(raw, &fields); err != nil || fields["ticker"] != perf.Series[0].Ticker || fields["name"] == nil || fields["instrumentId"] == nil {
			t.Fatal(name, string(raw), err)
		}
	}
	if perf, _ := f.s.PerformanceForInstruments(context.Background(), "alice", f.portfolio, []int64{2, 4}); len(perf.Series) != 2 {
		t.Fatal("filtered series must hold the selection only", perf.Series)
	}
}
