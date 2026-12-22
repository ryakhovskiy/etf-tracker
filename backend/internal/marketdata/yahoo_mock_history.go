package marketdata

import (
	"fmt"
	"math"
	"strings"
	"time"
)

// The recorded mock fixtures hold only ten bars, far too few for the Monte Carlo
// estimates. For a long history request (more than mockLongHistoryDays) the mock
// therefore answers with a generated series: weekday closes of a geometric
// random walk whose shocks depend only on the symbol and the day, so every
// request sees the same value for a given day, and the series ends at the
// recorded last close of the fixture. No network, no recorded data involved.
const mockLongHistoryDays = 2000

type mockWalk struct {
	currency string
	anchor   float64 // close on mockAnchorDay
	drift    float64 // log drift per year
	vol      float64 // log volatility per year
}

var mockWalks = map[string]mockWalk{
	"SAP.DE": {"EUR", 210.75, 0.09, 0.24},
	"VHYD.L": {"USD", 91.785, 0.06, 0.15},
}

const (
	mockOriginDay = "2010-01-01"
	mockAnchorDay = "2026-11-06"
)

// splitmix64 is a small deterministic hash used for the shocks.
func splitmix64(x uint64) uint64 {
	x += 0x9e3779b97f4a7c15
	x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9
	x = (x ^ (x >> 27)) * 0x94d049bb133111eb
	return x ^ (x >> 31)
}

// mockShock is a standard normal that depends only on the symbol and the day.
func mockShock(symbol string, dayNumber int64) float64 {
	var h uint64 = 1469598103934665603
	for _, c := range []byte(symbol) {
		h = (h ^ uint64(c)) * 1099511628211
	}
	a := splitmix64(h ^ uint64(dayNumber))
	b := splitmix64(a)
	u1 := (float64(a>>11) + 0.5) / (1 << 53)
	u2 := (float64(b>>11) + 0.5) / (1 << 53)
	return math.Sqrt(-2*math.Log(u1)) * math.Cos(2*math.Pi*u2)
}

// mockLongHistory returns the chart body for symbol over [from, to) or false when
// the symbol has no generated series.
func mockLongHistory(symbol string, from, to time.Time) ([]byte, bool) {
	w, ok := mockWalks[symbol]
	if !ok {
		return nil, false
	}
	origin, _ := time.Parse("2006-01-02", mockOriginDay)
	anchor, _ := time.Parse("2006-01-02", mockAnchorDay)
	const tradingDays = 252.0
	mu, sd := w.drift/tradingDays-w.vol*w.vol/(2*tradingDays), w.vol/math.Sqrt(tradingDays)
	var ts, closes []string
	var walk, atAnchor float64
	type bar struct {
		at   time.Time
		walk float64
	}
	var bars []bar
	for d := origin; d.Before(to); d = d.AddDate(0, 0, 1) {
		if d.Weekday() == time.Saturday || d.Weekday() == time.Sunday {
			continue
		}
		walk += mu + sd*mockShock(symbol, d.Unix()/86400)
		if d.Equal(anchor) {
			atAnchor = walk
		}
		if !d.Before(from) {
			bars = append(bars, bar{d, walk})
		}
	}
	if atAnchor == 0 { // the anchor lies after the requested range
		for d := origin; !d.After(anchor); d = d.AddDate(0, 0, 1) {
			if d.Weekday() != time.Saturday && d.Weekday() != time.Sunday {
				atAnchor += mu + sd*mockShock(symbol, d.Unix()/86400)
			}
		}
	}
	for _, b := range bars {
		ts = append(ts, fmt.Sprint(b.at.Add(12*time.Hour).Unix()))
		closes = append(closes, fmt.Sprintf("%.4f", w.anchor*math.Exp(b.walk-atAnchor)))
	}
	body := fmt.Sprintf(`{"chart":{"result":[{"meta":{"symbol":%q,"currency":%q,"exchangeTimezoneName":"UTC"},"timestamp":[%s],"indicators":{"quote":[{"close":[%s]}]}}],"error":null}}`,
		symbol, w.currency, strings.Join(ts, ","), strings.Join(closes, ","))
	return []byte(body), true
}
