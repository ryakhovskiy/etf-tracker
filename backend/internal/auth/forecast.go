package auth

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"sync"

	"holdings/backend/internal/database"
	"holdings/backend/internal/httpapi"
	"holdings/backend/internal/marketdata"
)

// forecastEstimates is the response of GET /api/portfolios/{id}/forecast-estimates.
type forecastEstimates struct {
	AsOf  string                      `json:"asOf"`
	Items []database.ForecastEstimate `json:"items"`
}

// estimateOf estimates one item from its month-end closes in EUR over the last
// complete months. It reuses the ticker chart's history (stored closes, one Yahoo
// request per title for a gap) and its EUR conversion. Yahoo or FX trouble comes
// back as the estimate's warning; only a store failure is an error.
func (h *Handler) estimateOf(ctx context.Context, user string, instrumentID int64, today string) (database.ForecastEstimate, error) {
	yesterday, target := addDays(today, -1), lastTradingDay(today)
	// The first day of the oldest month of the window.
	from := addMonths(today[:8]+"01", -(database.EstimateWindowMonths + 1))
	stored, yahooErr, err := h.chartHistoryFor(ctx, user, instrumentID, from, yesterday, today, target, false)
	if err != nil {
		return database.ForecastEstimate{}, err
	}
	var symbolStore *symbolStoreError
	if errors.As(yahooErr, &symbolStore) {
		return database.ForecastEstimate{}, symbolStore.err
	}
	// Pick each complete month's last stored close first and convert only those:
	// a month whose last close has no rate is left out (never replaced by an
	// earlier day), and a missing rate on any other day does not matter.
	points, rateMissing, err := h.convertCloses(ctx, database.MonthEndHistory(stored, today), true)
	if err != nil {
		return database.ForecastEstimate{}, err
	}
	days := make([]database.DayClose, 0, len(points))
	for _, pt := range points {
		if v, e := strconv.ParseFloat(pt.CloseEUR, 64); e == nil {
			days = append(days, database.DayClose{Day: pt.Day, EUR: v})
		}
	}
	est := database.EstimateFromCloses(database.MonthEndCloses(days, today))
	est.InstrumentID = instrumentID
	// Trouble is reported even when enough history was stored, and takes
	// precedence over "too little" for a fallback. A title Yahoo has no data for is
	// simply a title without history.
	noListing := errors.Is(yahooErr, errChartNoListing) || errors.Is(yahooErr, marketdata.ErrYahooNotFound)
	var warning string
	switch {
	case yahooErr != nil && !noListing:
		warning = database.EstimateYahooFailed
	case rateMissing:
		warning = database.EstimateFXUnavailable
	case est.Source == database.EstimateSourceFallback && len(days) == 0:
		warning = database.EstimateNoHistory
	}
	if warning != "" {
		est.Warning = &warning
	}
	return est, nil
}

// registerForecastRoutes wires the Forecast tab: the read-only basis of the
// projection and the per-portfolio settings (scenario, rates, monthly savings).
func (h *Handler) registerForecastRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/portfolios/{id}/forecast", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		today := marketdata.BerlinDay(h.dividends.now())
		basis, err := h.store.ForecastBasis(r.Context(), user, id, today, func(currency string, dates []string) (map[string]*marketdata.FXRate, error) {
			rates, err := h.fx.RatesOn(r.Context(), currency, dates)
			if err != nil && !errors.Is(err, marketdata.ErrFXUnsupported) {
				h.logger.Warn("FX rates for the forecast unavailable", "currency", currency, "error", err.Error())
			}
			return rates, err
		})
		if err != nil {
			storeError(w, err)
			return
		}
		httpapi.JSON(w, 200, basis)
	}))
	// The per-item estimates of the Monte Carlo model: median annual return and
	// annual volatility from up to 120 complete months of EUR closes, the return
	// shrunk toward 7 % p.a. Provider trouble gives 200 with warnings.
	mux.HandleFunc("GET /api/portfolios/{id}/forecast-estimates", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		ctx := r.Context()
		plan, err := h.store.SavingPlan(ctx, user, id)
		if err != nil {
			storeError(w, err)
			return
		}
		today := marketdata.BerlinDay(h.now())
		results := make([]database.ForecastEstimate, len(plan))
		errs := make([]error, len(plan))
		next := make(chan int)
		var wg sync.WaitGroup
		for range min(len(plan), h.yahoo.Concurrency()) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := range next {
					results[i], errs[i] = h.estimateOf(ctx, user, plan[i].InstrumentID, today)
				}
			}()
		}
		for i := range plan {
			next <- i
		}
		close(next)
		wg.Wait()
		for _, err := range errs {
			if err != nil {
				storeError(w, err)
				return
			}
		}
		httpapi.JSON(w, 200, forecastEstimates{AsOf: today, Items: results})
	}))
	mux.HandleFunc("GET /api/portfolios/{id}/forecast-settings", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		settings, err := h.store.ForecastSettings(r.Context(), user, id)
		if err != nil {
			storeError(w, err)
			return
		}
		httpapi.JSON(w, 200, settings)
	}))
	mux.HandleFunc("PUT /api/portfolios/{id}/forecast-settings", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		if _, err := h.store.Portfolio(r.Context(), user, id); err != nil {
			storeError(w, err)
			return
		}
		var in database.ForecastSettings
		if !decodeBody(w, r, &in) {
			return
		}
		saved, err := h.store.SaveForecastSettings(r.Context(), user, id, in)
		if err != nil {
			storeError(w, err)
			return
		}
		httpapi.JSON(w, 200, saved)
	}))
}
