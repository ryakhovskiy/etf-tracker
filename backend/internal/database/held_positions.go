package database

import (
	"context"
	"math/big"
)

// HeldPosition is one title a portfolio holds now: the units bought in total
// (there are no sells) and the day of its last purchase in this portfolio.
type HeldPosition struct {
	InstrumentID int64
	// Units is the held quantity, exact (stored at 6 decimals).
	Units *big.Rat
	// LastPurchase is the newest trade date of the title in the portfolio, YYYY-MM-DD.
	LastPurchase string
}

// ValueAt is the EUR value of the position at a EUR price per unit, as a cent
// string rounded half-up, the same rounding as the current valuation.
func (p HeldPosition) ValueAt(priceEUR string) (string, bool) {
	price, ok := new(big.Rat).SetString(priceEUR)
	if !ok {
		return "", false
	}
	return money(new(big.Rat).Mul(p.Units, price)), true
}

// HeldPositions lists the positions the user's portfolio holds (units > 0) by
// instrument id. A portfolio that is not the user's is ErrNotFound.
func (s *Store) HeldPositions(ctx context.Context, user string, id int64) ([]HeldPosition, error) {
	if _, err := s.Portfolio(ctx, user, id); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT l.instrument_id,SUM(l.quantity_e6),MAX(t.trade_date)
		FROM transactions t JOIN transaction_lines l ON l.transaction_id=t.id
		WHERE t.portfolio_id=? GROUP BY l.instrument_id HAVING SUM(l.quantity_e6)>0 ORDER BY l.instrument_id`, id)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []HeldPosition{}
	for rows.Next() {
		var p HeldPosition
		var units int64
		if err := rows.Scan(&p.InstrumentID, &units, &p.LastPurchase); err != nil {
			return nil, err
		}
		p.Units = new(big.Rat).SetFrac(big.NewInt(units), big.NewInt(1000000))
		out = append(out, p)
	}
	return out, rows.Err()
}
