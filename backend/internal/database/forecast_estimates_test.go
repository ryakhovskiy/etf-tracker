package database

import (
	"fmt"
	"math"
	"reflect"
	"testing"
	"time"
)

func TestForecastStoredMonthEnds(t *testing.T) {
	points := []HistoryPoint{
		{Day: "2016-09-30", Close: "99", Currency: "EUR"},
		{Day: "2016-10-28", Close: "100", Currency: "USD"},
		{Day: "2026-08-03", Close: "101", Currency: "EUR"},
		{Day: "2026-08-26", Close: "12000", Currency: "GBp"},
		{Day: "2026-08-27", Close: "0", Currency: "USD"},
		{Day: "2026-08-28", Close: "-5", Currency: "USD"},
		{Day: "2026-09-30", Close: "0.0000", Currency: "EUR"},
		{Day: "2026-10-30", Close: "103", Currency: "EUR"},
		{Day: "2026-11-02", Close: "104", Currency: "USD"},
	}
	want := []HistoryPoint{points[1], points[3], points[7]}
	if got := MonthEndHistory(points, "2026-11-26"); !reflect.DeepEqual(got, want) {
		t.Fatalf("stored month ends: got %+v, want %+v", got, want)
	}
}

func TestForecastEstimateRoundingTiesAwayFromZero(t *testing.T) {
	for _, tc := range []struct {
		percent float64
		want    int64
	}{
		{-1.125, -113}, {1.125, 113},
		{-1.1249, -112}, {1.1249, 112},
		{-1.1251, -113}, {1.1251, 113},
	} {
		if got := roundE2(tc.percent); got != tc.want {
			t.Errorf("roundE2(%v) = %d, want %d", tc.percent, got, tc.want)
		}
	}
}

func TestForecastMonthEnds(t *testing.T) {
	days := []DayClose{
		{"2026-07-30", 98}, {"2026-07-31", 100},
		{"2026-08-26", 102}, {"2026-08-27", 104}, // no final trading day
		{"2026-08-28", 0}, {"2026-08-31", math.NaN()},
		{"2026-09-30", -5}, {"2026-10-29", 800},
		{"2026-11-30", 900}, {"2026-12-01", 1000},
	}
	got := MonthEndCloses(days, "2026-11-30")
	want := []MonthClose{{"2026-07", 100}, {"2026-08", 104}, {"2026-10", 800}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if e := EstimateFromCloses(got); e.Months != 1 || *e.From != "2026-07" || *e.To != "2026-08" {
		t.Fatalf("bridged a missing month: %+v", e)
	}

	start := time.Date(2015, 1, 1, 0, 0, 0, 0, time.UTC)
	days = nil
	for i := range 144 {
		days = append(days, DayClose{start.AddDate(0, i, 0).Format("2006-01-02"), 100})
	}
	got = MonthEndCloses(days, "2026-12-22")
	if len(got) != 121 || got[0].Month != "2016-11" || got[120].Month != "2026-11" || EstimateFromCloses(got).Months != 120 {
		t.Fatalf("wrong calendar window: %v", got)
	}
}

// Equal numbers of opposite shocks give the requested sample SD exactly for even n.
func syntheticCloses(n int, annualReturn, annualSD float64) []MonthClose {
	series := make([]MonthClose, n+1)
	price := 100.0
	shock := annualSD * math.Sqrt(float64(n-1)/(12*float64(n)))
	for i := range series {
		month := time.Date(2016, time.Month(i+1), 1, 0, 0, 0, 0, time.UTC)
		series[i] = MonthClose{month.Format("2006-01"), price}
		price *= math.Pow(1+annualReturn, 1.0/12) * math.Exp(shock)
		shock = -shock
	}
	return series
}

func TestForecastEstimateStatistics(t *testing.T) {
	for _, n := range []int{24, 36, 120} {
		got := EstimateFromCloses(syntheticCloses(n, 0.19, 0.2468))
		// Geometric blend of the observed annual growth and 120 months of prior.
		growth := math.Pow(math.Pow(1.19, float64(n))*math.Pow(1.07, 120), 1/float64(n+120))
		want := fmt.Sprintf("%.2f", (growth-1)*100)
		if got.Source != "HISTORY" || got.Warning != nil || got.Months != n || got.RawReturn == nil ||
			*got.RawReturn != "19.00" || got.ExpectedReturn != want || got.Volatility != "24.68" {
			t.Errorf("%d returns: %+v, want %s / 24.68", n, got, want)
		}
	}
	for _, tc := range []struct {
		rate, sd       float64
		raw, mu, sigma string
	}{
		{1, 0, "100.00", "30.00", "1.00"},
		{-0.75, 1.5, "-75.00", "-20.00", "100.00"},
		{0.07, 0.18, "7.00", "7.00", "18.00"},
	} {
		got := EstimateFromCloses(syntheticCloses(120, tc.rate, tc.sd))
		if got.RawReturn == nil || *got.RawReturn != tc.raw || got.ExpectedReturn != tc.mu || got.Volatility != tc.sigma {
			t.Errorf("clamps for %+v: %+v", tc, got)
		}
	}
	for n, warning := range map[int]string{0: "NO_HISTORY", 23: "TOO_LITTLE_HISTORY"} {
		var series []MonthClose
		if n > 0 {
			series = syntheticCloses(n, 0.25, 0.4)
		}
		got := EstimateFromCloses(series)
		if got.Source != "FALLBACK" || got.Months != n || got.Warning == nil || *got.Warning != warning ||
			got.RawReturn != nil || got.ExpectedReturn != "7.00" || got.Volatility != "18.00" {
			t.Errorf("%d returns: %+v, want fallback with %s", n, got, warning)
		}
	}
}

func TestForecastOverrideCapacity(t *testing.T) {
	s := ForecastSettings{Scenario: "NORMAL", Rates: ForecastRates{"7", "5", "2", "-3"}, Savings: []ForecastSaving{}}
	for i := range 100 {
		s.MonteCarlo = append(s.MonteCarlo, ForecastMonteCarloParam{InstrumentID: int64(i + 1), ExpectedReturn: new("0")})
	}
	if _, err := parseForecastSettings(s); err != nil {
		t.Fatalf("100 unique overrides rejected: %v", err)
	}
}
