package database

import (
	"math"
	"sort"
	"strconv"
)

// Monte Carlo estimation. The statistics here use floats on purpose (they are
// estimates, not bookkeeping); the result is rounded to two decimals half-up.
const (
	// EstimateWindowMonths is how many complete calendar months before today the
	// history may reach (121 month-end closes make 120 monthly returns).
	EstimateWindowMonths = 120
	// EstimateMinMonths is the fewest monthly returns that give an estimate.
	EstimateMinMonths = 24
	// estimatePriorReturn is the long-run return the estimate is shrunk toward.
	estimatePriorReturn = 0.07
	// estimatePriorMonths is the weight of the prior in months: w = n / (n + 120).
	estimatePriorMonths = 120

	EstimateFallbackReturnE2     = 700  // 7.00 %
	EstimateFallbackVolatilityE2 = 1800 // 18.00 %

	EstimateSourceHistory  = "HISTORY"
	EstimateSourceFallback = "FALLBACK"

	EstimateTooLittleHistory = "TOO_LITTLE_HISTORY"
	EstimateNoHistory        = "NO_HISTORY"
	EstimateFXUnavailable    = "FX_UNAVAILABLE"
	EstimateYahooFailed      = "YAHOO_FAILED"
)

// DayClose is one daily close of an item converted to EUR.
type DayClose struct {
	Day string // YYYY-MM-DD
	EUR float64
}

// MonthClose is the last usable close of a calendar month.
type MonthClose struct {
	Month string // YYYY-MM
	EUR   float64
}

// ForecastEstimate is the estimated return and volatility of one item in percent
// p.a. with two decimals. RawReturn is the unshrunk, unclamped median return and
// is nil for a fallback. From and To are the first and last month whose close
// was used (nil without any usable close); Months counts the monthly returns.
// Warning is set by the caller.
type ForecastEstimate struct {
	InstrumentID   int64   `json:"instrumentId"`
	ExpectedReturn string  `json:"expectedReturn"`
	Volatility     string  `json:"volatility"`
	RawReturn      *string `json:"rawReturn"`
	Months         int     `json:"months"`
	From           *string `json:"from"`
	To             *string `json:"to"`
	Source         string  `json:"source"`
	Warning        *string `json:"warning"`
}

// monthNumber is the month of a "YYYY-MM..." string counted from year 0.
func monthNumber(s string) int {
	y, _ := strconv.Atoi(s[:4])
	m, _ := strconv.Atoi(s[5:7])
	return y*12 + m - 1
}

// MonthEndHistory selects, from stored daily closes sorted by day, the last
// stored point of every complete calendar month of the estimation window (see
// MonthEndCloses), before any currency conversion: a month's close is its last
// stored day, whether or not an FX rate exists for it. Points whose close is not
// a positive number are ignored. today is "YYYY-MM-DD".
func MonthEndHistory(points []HistoryPoint, today string) []HistoryPoint {
	current := monthNumber(today)
	var out []HistoryPoint
	for _, p := range points {
		if v, err := strconv.ParseFloat(p.Close, 64); err != nil || !(v > 0) || math.IsInf(v, 0) {
			continue
		}
		n := monthNumber(p.Day)
		if n >= current || n < current-1-EstimateWindowMonths {
			continue
		}
		if len(out) > 0 && out[len(out)-1].Day[:7] == p.Day[:7] {
			out[len(out)-1] = p
			continue
		}
		out = append(out, p)
	}
	return out
}

// MonthEndCloses picks the last close of every calendar month from daily closes
// (sorted by day, non-positive and non-finite closes ignored) and keeps the
// complete months of the estimation window: from EstimateWindowMonths+1 months
// before the current month up to the month before it. today is "YYYY-MM-DD".
func MonthEndCloses(days []DayClose, today string) []MonthClose {
	current := monthNumber(today)
	var out []MonthClose
	for _, d := range days {
		if !(d.EUR > 0) || math.IsInf(d.EUR, 0) {
			continue
		}
		n := monthNumber(d.Day)
		if n >= current || n < current-1-EstimateWindowMonths {
			continue
		}
		m := d.Day[:7]
		if len(out) > 0 && out[len(out)-1].Month == m {
			out[len(out)-1].EUR = d.EUR
			continue
		}
		out = append(out, MonthClose{Month: m, EUR: d.EUR})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Month < out[j].Month })
	return out
}

// roundE2 rounds a percentage half-up (ties away from zero, so -1.125 is -1.13)
// to two decimals, as an integer x100.
func roundE2(percent float64) int64 { return int64(math.Round(percent * 100)) }

// EstimateFromCloses estimates the median annual return and the annual volatility
// from month-end closes (see MonthEndCloses). Only closes of consecutive months
// make a return, so a missing month breaks the chain instead of being read as
// one month. With fewer than EstimateMinMonths returns (or a non-finite result)
// it is the fallback, 7.00 % and 18.00 %, with a warning.
func EstimateFromCloses(closes []MonthClose) ForecastEstimate {
	out := ForecastEstimate{
		ExpectedReturn: signedE2(EstimateFallbackReturnE2), Volatility: signedE2(EstimateFallbackVolatilityE2),
		Source: EstimateSourceFallback,
	}
	var logs []float64
	first, last := "", ""
	for i := 1; i < len(closes); i++ {
		if monthNumber(closes[i].Month) != monthNumber(closes[i-1].Month)+1 {
			continue
		}
		logs = append(logs, math.Log(closes[i].EUR/closes[i-1].EUR))
		if first == "" {
			first = closes[i-1].Month
		}
		last = closes[i].Month
	}
	n := len(logs)
	out.Months = n
	if n > 0 {
		out.From, out.To = &first, &last
	}
	if n < EstimateMinMonths {
		warning := EstimateTooLittleHistory
		if len(closes) == 0 {
			warning = EstimateNoHistory
		}
		out.Warning = &warning
		return out
	}
	var sum float64
	for _, l := range logs {
		sum += l
	}
	mean := sum / float64(n)
	var ss float64
	for _, l := range logs {
		ss += (l - mean) * (l - mean)
	}
	sigma := math.Sqrt(ss/float64(n-1)) * math.Sqrt(12)
	raw := math.Exp(12*mean) - 1
	w := float64(n) / float64(n+estimatePriorMonths)
	mu := math.Exp(w*math.Log1p(raw)+(1-w)*math.Log1p(estimatePriorReturn)) - 1
	if math.IsNaN(mu) || math.IsInf(mu, 0) || math.IsNaN(sigma) || math.IsInf(sigma, 0) || math.IsInf(raw, 0) || raw > 1e9 {
		warning := EstimateTooLittleHistory
		out.Warning = &warning
		return out
	}
	out.Source = EstimateSourceHistory
	out.ExpectedReturn = signedE2(min(max(roundE2(mu*100), forecastMinReturnE2), forecastMaxReturnE2))
	out.Volatility = signedE2(min(max(roundE2(sigma*100), forecastMinVolatilityE2), forecastMaxVolatilityE2))
	rawStr := signedE2(roundE2(raw * 100))
	out.RawReturn = &rawStr
	return out
}
