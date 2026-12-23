package marketdata

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

// The recorded mock fixtures hold only ten bars, far too few for the Monte Carlo
// estimates. For a long history request (more than mockLongHistoryDays) the mock
// therefore answers with a generated series: weekday closes of a geometric
// random walk whose shocks depend only on the symbol and the day, so every
// request sees the same value for a given day. The recorded fixture bars keep
// their recorded closes and the walk is anchored on them. No network involved.
const mockLongHistoryDays = 2000

type mockWalk struct {
	currency string
	drift    float64 // log drift per year
	vol      float64 // log volatility per year
}

var mockWalks = map[string]mockWalk{
	"SAP.DE": {"EUR", 0.09, 0.24},
	"VHYD.L": {"USD", 0.06, 0.15},
}

const mockOriginDay = "2010-01-01"

// mockOriginDayNumber is mockOriginDay as whole days since 1970-01-01. The walk
// counts days up from it, so the shock key is unsigned at its source and needs
// no signed-to-unsigned conversion. Changing it changes every mock close, which
// the mock history tests would catch.
const mockOriginDayNumber uint64 = 14610

// splitmix64 is a small deterministic hash used for the shocks.
func splitmix64(x uint64) uint64 {
	x += 0x9e3779b97f4a7c15
	x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9
	x = (x ^ (x >> 27)) * 0x94d049bb133111eb
	return x ^ (x >> 31)
}

// mockShock is a standard normal that depends only on the symbol and the day.
func mockShock(symbol string, dayNumber uint64) float64 {
	var h uint64 = 1469598103934665603
	for _, c := range []byte(symbol) {
		h = (h ^ uint64(c)) * 1099511628211
	}
	a := splitmix64(h ^ dayNumber)
	b := splitmix64(a)
	u1 := (float64(a>>11) + 0.5) / (1 << 53)
	u2 := (float64(b>>11) + 0.5) / (1 << 53)
	return math.Sqrt(-2*math.Log(u1)) * math.Cos(2*math.Pi*u2)
}

// mockFixtureFile is the recorded ten-bar fixture of each generated symbol.
var mockFixtureFile = map[string]string{"SAP.DE": "chart-sap", "VHYD.L": "chart-vhyd"}

// mockLongHistory returns the chart body for symbol over [from, to) or false when
// the symbol has no generated series. On the days of the recorded fixture it
// returns the recorded closes (the history store keeps one close per instrument
// and day, so a long and a short request must agree). Before the first and after
// the last recorded day the generated walk continues from the recorded close.
func mockLongHistory(symbol string, from, to time.Time) ([]byte, bool) {
	w, ok := mockWalks[symbol]
	if !ok {
		return nil, false
	}
	raw, err := fixtures.ReadFile("testdata/marketdata/yahoo/" + mockFixtureFile[symbol] + ".json")
	if err != nil {
		return nil, false
	}
	recorded, err := ParseYahooChart(raw)
	if err != nil || len(recorded.Points) == 0 || recorded.Currency != w.currency {
		return nil, false
	}
	known := map[string]string{}
	for _, p := range recorded.Points {
		known[p.Day] = p.Close
	}
	firstDay, lastDay := recorded.Points[0].Day, recorded.Points[len(recorded.Points)-1].Day
	firstClose, _ := strconv.ParseFloat(recorded.Points[0].Close, 64)
	lastClose, _ := strconv.ParseFloat(recorded.Points[len(recorded.Points)-1].Close, 64)

	origin, _ := time.Parse("2006-01-02", mockOriginDay)
	const tradingDays = 252.0
	mu, sd := w.drift/tradingDays-w.vol*w.vol/(2*tradingDays), w.vol/math.Sqrt(tradingDays)
	// The walk over every weekday from the origin up to the requested end.
	type bar struct {
		day  string
		walk float64
	}
	var bars []bar
	var walk, atFirst, atLast float64
	// The walk always runs through the last recorded day, so the anchors are set
	// whatever the requested end (a request ending before the recording must give
	// the same closes as one ending after it).
	last, _ := time.Parse("2006-01-02", lastDay)
	end := to
	if !end.After(last) {
		end = last.AddDate(0, 0, 1)
	}
	for d, dayNumber := origin, mockOriginDayNumber; d.Before(end); d, dayNumber = d.AddDate(0, 0, 1), dayNumber+1 {
		if d.Weekday() == time.Saturday || d.Weekday() == time.Sunday {
			continue
		}
		walk += mu + sd*mockShock(symbol, dayNumber)
		day := d.Format("2006-01-02")
		switch day {
		case firstDay:
			atFirst = walk
		case lastDay:
			atLast = walk
		}
		if !d.Before(from) && d.Before(to) {
			bars = append(bars, bar{day, walk})
		}
	}
	var ts, closes []string
	for _, b := range bars {
		var value string
		switch c, isKnown := known[b.day]; {
		case isKnown:
			value = c
		case b.day < firstDay:
			value = fmt.Sprintf("%.4f", firstClose*math.Exp(b.walk-atFirst))
		case b.day <= lastDay:
			continue // a weekday inside the recording without a bar stays a closure
		default:
			value = fmt.Sprintf("%.4f", lastClose*math.Exp(b.walk-atLast))
		}
		d, _ := time.Parse("2006-01-02", b.day)
		ts = append(ts, fmt.Sprint(d.Add(12*time.Hour).Unix()))
		closes = append(closes, value)
	}
	body := fmt.Sprintf(`{"chart":{"result":[{"meta":{"symbol":%q,"currency":%q,"exchangeTimezoneName":"UTC"},"timestamp":[%s],"indicators":{"quote":[{"close":[%s]}]}}],"error":null}}`,
		symbol, w.currency, strings.Join(ts, ","), strings.Join(closes, ","))
	return []byte(body), true
}
