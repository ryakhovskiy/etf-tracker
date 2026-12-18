package database

import (
	"errors"
	"slices"
	"testing"
)

func TestPortfolioPositionMigration(t *testing.T) {
	s := featureStore(t)
	ctx := t.Context()
	provider, err := s.migrationProvider()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 21); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO portfolios(id,user_id,name) VALUES
		(1,'alice','Zulu'), (2,'bob','BRAVO'), (3,'alice','alpha'),
		(4,'alice','BRAVO'), (5,'bob','alpha')`); err != nil {
		t.Fatal(err)
	}
	want := []portfolioPosition{{3, 0}, {4, 1}, {1, 2}}
	for range 2 {
		if applied, err := provider.UpTo(ctx, 22); err != nil || len(applied) != 1 {
			t.Fatalf("migrate to 22: %v, %v", applied, err)
		}
		requirePortfolioPositions(t, s, "alice", want)
		requirePortfolioPositions(t, s, "bob", []portfolioPosition{{5, 0}, {2, 1}})
		if _, err := s.db.ExecContext(ctx, "UPDATE portfolios SET position=-1 WHERE id=1"); err == nil {
			t.Fatal("negative position accepted")
		}
		if _, err := s.ReorderPortfolios(ctx, "alice", []int64{1, 4, 3}); err != nil {
			t.Fatal(err)
		}
		if _, err := provider.DownTo(ctx, 21); err != nil {
			t.Fatal(err)
		}
		var columns, indexes, portfolios int
		err := s.db.QueryRowContext(ctx, `SELECT
			(SELECT COUNT(*) FROM pragma_table_info('portfolios') WHERE name='position'),
			(SELECT COUNT(*) FROM pragma_index_list('portfolios') WHERE name='idx_portfolios_user_position'),
			(SELECT COUNT(*) FROM portfolios)`).Scan(&columns, &indexes, &portfolios)
		if err != nil || columns != 0 || indexes != 0 || portfolios != 5 {
			t.Fatalf("after rollback: columns=%d indexes=%d portfolios=%d err=%v", columns, indexes, portfolios, err)
		}
	}
}

func TestPortfolioPositionsAfterCreateRenameAndDelete(t *testing.T) {
	s := featureStore(t)
	ctx := t.Context()
	save := func(user string, id int64, name string) int64 {
		t.Helper()
		p, err := s.SavePortfolio(ctx, user, id, name)
		if err != nil {
			t.Fatal(err)
		}
		return p.ID
	}
	first := save("alice", 0, "Zulu")
	other := save("bob", 0, "Shared name")
	second := save("alice", 0, "Mike")
	third := save("alice", 0, "Bravo")
	requirePortfolioPositions(t, s, "alice", []portfolioPosition{{first, 0}, {second, 1}, {third, 2}})
	reordered, err := s.ReorderPortfolios(ctx, "alice", []int64{third, second, first})
	if err != nil {
		t.Fatal(err)
	}
	var ids []int64
	for _, p := range reordered {
		ids = append(ids, p.ID)
	}
	if want := []int64{third, second, first}; !slices.Equal(ids, want) {
		t.Fatalf("reorder returned %v, want %v", ids, want)
	}
	rejected, err := s.ReorderPortfolios(ctx, "alice", []int64{second, third, other})
	if !errors.Is(err, ErrPortfoliosStale) || rejected != nil {
		t.Fatalf("stale reorder returned %v, %v", rejected, err)
	}
	requirePortfolioPositions(t, s, "alice", []portfolioPosition{{third, 0}, {second, 1}, {first, 2}})
	save("alice", first, "Aardvark")
	requirePortfolioPositions(t, s, "alice", []portfolioPosition{{third, 0}, {second, 1}, {first, 2}})
	if err := s.DeletePortfolio(ctx, "alice", second); err != nil {
		t.Fatal(err)
	}
	requirePortfolioPositions(t, s, "alice", []portfolioPosition{{third, 0}, {first, 1}})
	last := save("alice", 0, "Alpha")
	requirePortfolioPositions(t, s, "alice", []portfolioPosition{{third, 0}, {first, 1}, {last, 2}})
	requirePortfolioPositions(t, s, "bob", []portfolioPosition{{other, 0}})
}

type portfolioPosition struct {
	id       int64
	position int
}

func requirePortfolioPositions(t *testing.T, s *Store, user string, want []portfolioPosition) {
	t.Helper()
	rows, err := s.db.QueryContext(t.Context(), "SELECT id,position FROM portfolios WHERE user_id=? ORDER BY position,id", user)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var got []portfolioPosition
	for rows.Next() {
		var row portfolioPosition
		if err := rows.Scan(&row.id, &row.position); err != nil {
			t.Fatal(err)
		}
		got = append(got, row)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("%s positions = %v, want %v", user, got, want)
	}
}
