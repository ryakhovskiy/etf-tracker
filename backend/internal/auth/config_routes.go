package auth

import (
	"net/http"

	"holdings/backend/internal/config"
	"holdings/backend/internal/httpapi"
)

// registerConfigRoutes serves the settings the frontend reads at runtime, so a
// change needs a backend restart but no image rebuild.
func (h *Handler) registerConfigRoutes(mux *http.ServeMux) {
	// The shared search rules: the shortest query and how long the client waits
	// after the last keystroke before it starts the online search.
	mux.HandleFunc("GET /api/config/search", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		httpapi.JSON(w, 200, map[string]int{"minQueryLength": config.SearchMinQueryLength, "onlineDelayMs": h.searchDelayMS})
	}))
}
