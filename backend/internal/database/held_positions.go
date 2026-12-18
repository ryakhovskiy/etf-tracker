package database

import (
	"context"
	"math/big"
)

// PurchaseDay is the state of one position after one purchase day.
type PurchaseDay struct {
	Day string
	// Units is the quantity held after the purchases of this day, exact.
	Units *big.Rat
	// Price is the volume-weighted EUR price per unit of this day's purchases,
	// exact: the price the performance series values the position at on this date.
	Price *big.Rat
}

// HeldPosition is one title a portfolio holds now, with its purchase days. There
// are no sells, so the units only grow.
type HeldPosition struct {
	InstrumentID int64
	// From is the first purchase day of the title in the portfolio, YYYY-MM-DD.
	From string
	// Purchases lists the purchase days, ascending, one entry per day.
	Purchases []PurchaseDay
}

// Close is a EUR close of one day as a decimal string.
type Close struct {
	Day string
	EUR string
}

// ValuePoint is the EUR value of a position on one day, in cents, half-up.
type ValuePoint struct {
	Day   string `json:"day"`
	Value string `json:"value"`
}

// PurchaseValues values the position on each of its purchase days at that day's
// purchase price: units held after the day's purchases × the day's weighted price.
// It never returns nil.
func (p HeldPosition) PurchaseValues() []ValuePoint {
	out := make([]ValuePoint, 0, len(p.Purchases))
	for _, d := range p.Purchases {
		out = append(out, ValuePoint{Day: d.Day, Value: money(new(big.Rat).Mul(d.Units, d.Price))})
	}
	return out
}

// Series values the position on every day in [From, yesterday] that has a close or
// a purchase: the units held after all purchases dated up to that day × the day's
// EUR close. A day without a close (a purchase on a holiday or weekend) takes the
// last close before it, and before any close the purchase price of the latest
// purchase up to that day. The closes must be ascending; those outside
// [From, yesterday] or not a decimal are ignored. It never returns nil.
func (p HeldPosition) Series(closes []Close, yesterday string) []ValuePoint {
	out := []ValuePoint{}
	type dayClose struct {
		day   string
		price *big.Rat
	}
	usable := make([]dayClose, 0, len(closes))
	for _, c := range closes {
		if c.Day < p.From || c.Day > yesterday {
			continue
		}
		if r, ok := new(big.Rat).SetString(c.EUR); ok {
			usable = append(usable, dayClose{c.Day, r})
		}
	}
	var lastClose *big.Rat
	held := -1 // index of the latest purchase day up to the current day
	next := 0  // first purchase day not applied yet
	ci := 0
	for {
		day := ""
		if next < len(p.Purchases) && p.Purchases[next].Day <= yesterday {
			day = p.Purchases[next].Day
		}
		if ci < len(usable) && (day == "" || usable[ci].day < day) {
			day = usable[ci].day
		}
		if day == "" {
			return out
		}
		for next < len(p.Purchases) && p.Purchases[next].Day <= day {
			held = next
			next++
		}
		for ci < len(usable) && usable[ci].day <= day {
			lastClose = usable[ci].price
			ci++
		}
		if held < 0 {
			continue
		}
		price := p.Purchases[held].Price
		if lastClose != nil {
			price = lastClose
		}
		out = append(out, ValuePoint{Day: day, Value: money(new(big.Rat).Mul(p.Purchases[held].Units, price))})
	}
}

// HeldPositions lists the positions the user's portfolio holds, by instrument id,
// each with its purchase days. A portfolio that is not the user's is ErrNotFound.
func (s *Store) HeldPositions(ctx context.Context, user string, id int64) ([]HeldPosition, error) {
	if _, err := s.Portfolio(ctx, user, id); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT l.instrument_id,t.trade_date,l.quantity_e6,l.price_eur_e4
		FROM transactions t JOIN transaction_lines l ON l.transaction_id=t.id
		WHERE t.portfolio_id=? ORDER BY l.instrument_id,t.trade_date,l.id`, id)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []HeldPosition{}
	// The quantity × price sums exceed 64 bits for large lots, so they are big.Int.
	var (
		instrument int64
		days       []PurchaseDay
		total      = new(big.Int) // units held, e6
		dayQty     = new(big.Int) // quantity bought on the current day, e6
		dayWeight  = new(big.Int) // Σ quantity_e6 × price_e4 of the current day
		day        string
	)
	endDay := func() {
		if day == "" {
			return
		}
		days = append(days, PurchaseDay{
			Day:   day,
			Units: new(big.Rat).SetFrac(new(big.Int).Set(total), big.NewInt(1000000)),
			Price: new(big.Rat).SetFrac(new(big.Int).Set(dayWeight), new(big.Int).Mul(dayQty, big.NewInt(10000))),
		})
		day, dayQty, dayWeight = "", new(big.Int), new(big.Int)
	}
	endPosition := func() {
		endDay()
		if len(days) > 0 {
			out = append(out, HeldPosition{InstrumentID: instrument, From: days[0].Day, Purchases: days})
		}
		days, total = nil, new(big.Int)
	}
	for rows.Next() {
		var id, qty, price int64
		var tradeDay string
		if err := rows.Scan(&id, &tradeDay, &qty, &price); err != nil {
			return nil, err
		}
		if id != instrument {
			endPosition()
			instrument = id
		}
		if tradeDay != day {
			endDay()
			day = tradeDay
		}
		q := big.NewInt(qty)
		dayQty.Add(dayQty, q)
		dayWeight.Add(dayWeight, new(big.Int).Mul(q, big.NewInt(price)))
		total.Add(total, q)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	endPosition()
	return out, nil
}
