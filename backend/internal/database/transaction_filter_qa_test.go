package database

import (
	"errors"
	"reflect"
	"testing"
)

func TestQATransactionFilterDoesNotMixPortfoliosSharingInstruments(t *testing.T) {
	f := newFilterFixture(t)
	ctx := t.Context()
	before := f.page(t, 1, 50, []int64{1})
	for _, user := range []string{"alice", "bob"} {
		other, err := f.s.SavePortfolio(ctx, user, 0, "Other")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.AddItems(ctx, user, other.ID, []int64{1, 6}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.CreateTransaction(ctx, user, other.ID, TransactionInput{
			Date: "2025-01-03", Lines: []TransactionLine{
				{InstrumentID: 1, Quantity: "100.000001", Price: "10.1234", Amount: "1012.34"},
				{InstrumentID: 6, Quantity: "2", Price: "10", Amount: "20"},
			},
		}); err != nil {
			t.Fatal(err)
		}
	}
	if got := f.page(t, 1, 50, []int64{1}); !reflect.DeepEqual(got, before) {
		t.Fatalf("another portfolio changed lines, totals or summaries: before %+v, after %+v", before, got)
	}
	// This ID exists, with transactions in both other portfolios, but is not in this portfolio.
	if got := f.page(t, 1, 50, []int64{6}); got.Total != 0 || len(got.Lines) != 0 || len(got.Groups) != 0 {
		t.Fatalf("a shared instrument must not expose another portfolio's lines: %+v", got)
	}
	if got := f.page(t, 1, 50, []int64{6, 1, 6, 1}); !reflect.DeepEqual(got, before) {
		t.Fatalf("unknown and duplicate IDs must not multiply matching lines: %+v", got)
	}
	for _, ids := range [][]int64{nil, {}, {6}} {
		if _, err := f.s.TransactionsForInstruments(ctx, "bob", f.portfolio, 1, 10, ids); !errors.Is(err, ErrNotFound) {
			t.Fatalf("selection %v bypassed portfolio authorization: %v", ids, err)
		}
	}
}

func TestQADeletingFilteredMixedTransactionRemovesAllLinesAndKeepsOtherTransactions(t *testing.T) {
	f := newFilterFixture(t)
	ctx := t.Context()
	selected := f.page(t, 1, 1, []int64{2})
	if len(selected.Lines) != 1 || selected.Groups[f.mixed].AllLines != 5 {
		t.Fatalf("fixture should show one of five lines: %+v", selected)
	}
	if err := f.s.DeleteTransaction(ctx, "alice", f.portfolio, selected.Lines[0].TransactionID); err != nil {
		t.Fatal(err)
	}
	all := f.page(t, 1, 50, nil)
	if all.Total != 1 || len(all.Lines) != 1 || all.Lines[0].TransactionID != f.single || len(all.Groups) != 1 {
		t.Fatalf("delete must remove the entire mixed transaction, keeping its neighbor: %+v", all)
	}
	if got := f.page(t, 1, 50, []int64{2}); got.Total != 0 || len(got.Groups) != 0 {
		t.Fatalf("deleted filtered history remains: %+v", got)
	}
	if err := f.s.DeleteTransaction(ctx, "alice", f.portfolio, f.mixed); !errors.Is(err, ErrNotFound) {
		t.Fatalf("repeat deletion should remain not found: %v", err)
	}
}
