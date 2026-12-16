package auth

import (
	"errors"
	"net/http"

	"holdings/backend/internal/database"
	"holdings/backend/internal/httpapi"
	"holdings/backend/internal/marketdata"
)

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
