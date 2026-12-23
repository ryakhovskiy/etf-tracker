package marketdata

import (
	"slices"
	"testing"
	"time"
)

func TestMockYahooHistoryStableAcrossOverlappingRequests(t *testing.T) {
	for _, symbol := range []string{"SAP.DE", "VHYD.L"} {
		t.Run(symbol, func(t *testing.T) {
			g := NewYahooGateway(&memStore{state: map[string]string{}}, MockYahoo{}, 100, 0, time.Hour)
			date := func(day string) time.Time {
				t.Helper()
				d, err := time.Parse("2006-01-02", day)
				if err != nil {
					t.Fatal(err)
				}
				return d
			}
			history := func(from, to string) *YahooSeries {
				t.Helper()
				series, err := g.History(t.Context(), "user", symbol, date(from), date(to))
				if err != nil || len(series.Points) == 0 {
					t.Fatalf("%s to %s: missing history: %v", from, to, err)
				}
				return series
			}
			short := history("2026-10-26", "2026-11-06")
			if len(short.Points) != 10 {
				t.Fatalf("short request returned %d recorded bars", len(short.Points))
			}
			full := history("2016-01-01", "2033-01-01")
			if len(full.Points) < 3000 || full.Currency != short.Currency {
				t.Fatalf("unexpected long history: %d bars in %s", len(full.Points), full.Currency)
			}
			// Compare every point in the intersection, including any gaps.
			overlap := func(series *YahooSeries, first, last string) []YahooPoint {
				var points []YahooPoint
				for _, p := range series.Points {
					if p.Day >= first && p.Day <= last {
						points = append(points, p)
					}
				}
				return points
			}
			first, last := short.Points[0].Day, short.Points[9].Day
			if got := overlap(full, first, last); !slices.Equal(got, short.Points) {
				t.Fatalf("long history changed recorded closes: got %v, want %v", got, short.Points)
			}
			for _, span := range [][2]string{
				{"2016-01-01", "2026-10-23"}, // ends before the first recorded bar
				{"2016-01-01", short.Points[4].Day},
				{short.Points[4].Day, "2033-01-01"}, // starts inside the recording
			} {
				got := history(span[0], span[1])
				want := overlap(full, span[0], span[1])
				if got.Currency != full.Currency || len(got.Points) != len(want) {
					t.Fatalf("%v: got %d %s bars, want %d %s", span, len(got.Points), got.Currency, len(want), full.Currency)
				}
				for i, point := range got.Points {
					if point != want[i] {
						t.Fatalf("%v: got %+v, want %+v", span, point, want[i])
					}
				}
			}
		})
	}
}
