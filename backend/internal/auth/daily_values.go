package auth

import (
	"context"
	"errors"
	"net/http"
	"sync"

	"holdings/backend/internal/database"
	"holdings/backend/internal/httpapi"
	"holdings/backend/internal/marketdata"
)

type dailyValuePoint struct {
	Day   string `json:"day"`
	Value string `json:"value"`
}

// dailyValueItem is the daily market value of one held position: its units now
// times the EUR close of each day after its last purchase.
type dailyValueItem struct {
	InstrumentID int64             `json:"instrumentId"`
	From         string            `json:"from"`
	Points       []dailyValuePoint `json:"points"`
}

type dailyValuesResponse struct {
	Items   []dailyValueItem `json:"items"`
	Warning string           `json:"warning,omitempty"`
}

// dailyValueResult is one position's outcome, kept apart so the positions can be
// loaded concurrently and merged in instrument order.
type dailyValueResult struct {
	item        dailyValueItem
	yahooErr    error
	rateMissing bool
	err         error
}

// dailyValuesOf values one position on each day in (LastPurchase, yesterday]
// that has a close. It reuses the ticker chart's history (stored closes, one
// Yahoo request per title for a gap) and its EUR conversion, so there is a single
// history path. Yahoo or FX trouble comes back in the result, not as err.
func (h *Handler) dailyValuesOf(ctx context.Context, user string, p database.HeldPosition, today, yesterday, target string) dailyValueResult {
	res := dailyValueResult{item: dailyValueItem{InstrumentID: p.InstrumentID, From: p.LastPurchase, Points: []dailyValuePoint{}}}
	from := addDays(p.LastPurchase, 1)
	// Nothing to read when no day lies between the last purchase and yesterday.
	if from > yesterday {
		return res
	}
	var stored []database.HistoryPoint
	var yahooErr, err error
	if hasWeekday(from, addDays(yesterday, 1)) {
		stored, yahooErr, err = h.chartHistory(ctx, user, p.InstrumentID, from, yesterday, today, target)
	} else {
		// Only a weekend lies in between: report any close already stored for it, but
		// do not ask Yahoo, which would be a request per dashboard visit for nothing.
		stored, err = h.store.History(ctx, p.InstrumentID, marketdata.ProviderYahoo, from, yesterday)
	}
	if err != nil {
		res.err = err
		return res
	}
	// A failure to cache the resolved symbol is our store failing, not Yahoo.
	var symbolStore *symbolStoreError
	if errors.As(yahooErr, &symbolStore) {
		res.err = symbolStore.err
		return res
	}
	// A title Yahoo has no data for is incomplete data too, so it warns like trouble.
	res.yahooErr = yahooErr
	points, rateMissing, err := h.convertCloses(ctx, stored, true)
	if err != nil {
		res.err = err
		return res
	}
	res.rateMissing = rateMissing
	for _, pt := range points {
		if pt.Day < from || pt.Day > yesterday {
			continue
		}
		if value, ok := p.ValueAt(pt.CloseEUR); ok {
			res.item.Points = append(res.item.Points, dailyValuePoint{Day: pt.Day, Value: value})
		}
	}
	return res
}

func (h *Handler) registerDailyValueRoutes(mux *http.ServeMux) {
	// The daily market value of every position the portfolio holds, from its last
	// purchase until yesterday, for the dashboard chart. Today is left to the
	// current valuation. Stored closes are used when they cover the range, else
	// Yahoo is asked once per title, a few titles at a time within the gateway's
	// own limits. Provider trouble gives what is stored plus a warning.
	mux.HandleFunc("GET /api/portfolios/{id}/daily-values", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		ctx := r.Context()
		held, err := h.store.HeldPositions(ctx, user, id)
		if err != nil {
			storeError(w, err)
			return
		}
		today := marketdata.BerlinDay(h.now())
		yesterday, target := addDays(today, -1), lastTradingDay(today)

		results := make([]dailyValueResult, len(held))
		workers := min(len(held), h.yahoo.Concurrency())
		next := make(chan int)
		var wg sync.WaitGroup
		for range workers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := range next {
					results[i] = h.dailyValuesOf(ctx, user, held[i], today, yesterday, target)
				}
			}()
		}
		for i := range held {
			next <- i
		}
		close(next)
		wg.Wait()

		out := dailyValuesResponse{Items: make([]dailyValueItem, 0, len(held))}
		var yahooErr error
		rateMissing := false
		for _, res := range results {
			if res.err != nil {
				storeError(w, res.err)
				return
			}
			out.Items = append(out.Items, res.item)
			if yahooErr == nil {
				yahooErr = res.yahooErr
			}
			rateMissing = rateMissing || res.rateMissing
		}
		switch {
		case yahooErr != nil:
			out.Warning = yahooWarning(yahooErr)
		case rateMissing:
			out.Warning = warningFXUnavailable
		}
		httpapi.JSON(w, 200, out)
	}))
}
