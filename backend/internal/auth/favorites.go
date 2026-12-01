package auth

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"holdings/backend/internal/database"
	"holdings/backend/internal/httpapi"
	"holdings/backend/internal/marketdata"
)

// starQuoteTimeout bounds the Yahoo price fetch that starring an unpriced title
// waits for.
const starQuoteTimeout = 8 * time.Second

// quoteForNewFavorite fetches one real-time Yahoo quote for a starred title that
// has no stored quote at all, through the same path and storage as the user's
// real-time refresh. A title that already has a quote costs no provider call.
// Nothing here fails the star: errors are logged and the tile shows NO_QUOTE.
func (h *Handler) quoteForNewFavorite(ctx context.Context, user string, id int64) {
	has, err := h.store.HasQuote(ctx, id)
	if err != nil {
		h.logger.Warn("could not check for a stored quote of the new favorite", "instrument", id, "error", err.Error())
		return
	}
	if has {
		return
	}
	ref, err := h.store.InstrumentRef(ctx, id)
	if err != nil {
		h.logger.Warn("could not load the new favorite for pricing", "instrument", id, "error", err.Error())
		return
	}
	rows := []database.SavingPlanItem{{InstrumentID: id, ISIN: ref.ISIN}}
	job := &priceJob{Version: 1, Status: "QUEUED", Kind: jobKindUserRealtime, user: user, created: time.Now(), Items: []priceItem{{InstrumentID: id, Status: "PENDING"}}}
	limit := starQuoteTimeout
	if h.starQuoteWait > 0 {
		limit = h.starQuoteWait
	}
	h.runYahooRealtimeWithin(ctx, limit, job, rows, marketdata.BerlinDay(h.now()))
}

// instrumentParam parses the {instrumentId} path value; anything that is not a
// positive id is a 404 like any other unknown resource.
func instrumentParam(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("instrumentId"), 10, 64)
	if err != nil || id < 1 {
		apiError(w, 404, "NOT_FOUND", "Item not found.")
		return 0, false
	}
	return id, true
}

// registerFavoriteRoutes wires the per-user favorites (starred titles). Every
// route is session-scoped; a title the user does not hold or has not starred is
// a 404, never a 403.
func (h *Handler) registerFavoriteRoutes(mux *http.ServeMux) {
	list := func(w http.ResponseWriter, r *http.Request, user string) {
		favorites, err := h.store.Favorites(r.Context(), user)
		if err != nil {
			storeError(w, err)
			return
		}
		httpapi.JSON(w, 200, map[string]any{"favorites": favorites})
	}
	mux.HandleFunc("GET /api/favorites", h.protected(list))
	// Registered before {instrumentId}; the literal path wins in the mux anyway.
	mux.HandleFunc("PUT /api/favorites/order", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		var body struct {
			IDs []int64 `json:"instrumentIds"`
		}
		if !decodeBody(w, r, &body) {
			return
		}
		if body.IDs == nil {
			apiError(w, 400, "INVALID_BODY", "instrumentIds is required.")
			return
		}
		if err := h.store.ReorderFavorites(r.Context(), user, body.IDs); err != nil {
			storeError(w, err)
			return
		}
		list(w, r, user)
	}))
	mux.HandleFunc("PUT /api/favorites/{instrumentId}", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := instrumentParam(w, r)
		if !ok {
			return
		}
		position, err := h.store.StarFavorite(r.Context(), user, id)
		if err != nil {
			storeError(w, err)
			return
		}
		// A title without any stored quote would show an empty tile, so fetch its
		// price now. Best effort: the star stands whatever the outcome.
		h.quoteForNewFavorite(r.Context(), user, id)
		favorite, err := h.store.Favorite(r.Context(), user, id)
		if err != nil {
			storeError(w, err)
			return
		}
		httpapi.JSON(w, 200, map[string]any{"instrumentId": id, "position": position, "favorite": favorite})
	}))
	mux.HandleFunc("DELETE /api/favorites/{instrumentId}", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := instrumentParam(w, r)
		if !ok {
			return
		}
		if err := h.store.UnstarFavorite(r.Context(), user, id); err != nil {
			storeError(w, err)
			return
		}
		w.WriteHeader(204)
	}))
}
