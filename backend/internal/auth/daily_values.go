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

// dailyValueItem is one held position over time. Points are its market value on
// each day from its first purchase until yesterday that has a close or a purchase
// (units held that day × the day's EUR close, the purchase price where no close
// exists yet). Purchases are its value on each purchase day at the purchase price.
type dailyValueItem struct {
	InstrumentID int64                 `json:"instrumentId"`
	From         string                `json:"from"`
	Points       []database.ValuePoint `json:"points"`
	Purchases    []database.ValuePoint `json:"purchases"`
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

// dailyValuesOf values one position from its first purchase until yesterday. It
// reuses the ticker chart's history (stored closes, one Yahoo request per title
// for a gap) and its EUR conversion, so there is a single history path. Yahoo or
// FX trouble comes back in the result, not as err; a title without closes still
// has its purchase days.
func (h *Handler) dailyValuesOf(ctx context.Context, user string, p database.HeldPosition, today, yesterday, target string) dailyValueResult {
	res := dailyValueResult{item: dailyValueItem{InstrumentID: p.InstrumentID, From: p.From, Points: []database.ValuePoint{}, Purchases: p.PurchaseValues()}}
	// Today belongs to the current valuation: a first purchase today has no day yet.
	if p.From > yesterday {
		return res
	}
	// A range holding only a weekend normally has no close, and one successful
	// request today is then the answer; any other range keeps the shared rule.
	weekendOnly := !hasWeekday(p.From, addDays(yesterday, 1))
	stored, yahooErr, err := h.chartHistoryFor(ctx, user, p.InstrumentID, p.From, yesterday, today, target, weekendOnly)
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
	closes := make([]database.Close, 0, len(points))
	for _, pt := range points {
		closes = append(closes, database.Close{Day: pt.Day, EUR: pt.CloseEUR})
	}
	res.item.Points = p.Series(closes, yesterday)
	return res
}

func (h *Handler) registerDailyValueRoutes(mux *http.ServeMux) {
	// The daily market value of every position the portfolio holds, from its first
	// purchase until yesterday, with its purchase-day values, for the dashboard
	// chart. Today is left to the current valuation. Stored closes are used when they cover the range, else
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
