package auth

import (
	"encoding/json"
	"testing"
)

func TestQAInstrumentFilterIntegerBoundariesAndStructuredErrors(t *testing.T) {
	f, _, handler := newFilterPortfolio(t)
	for _, endpoint := range []string{"/transactions", "/performance"} {
		t.Run(endpoint, func(t *testing.T) {
			// A positive int64 outside the portfolio is valid and simply matches nothing.
			f.handlerRequest("GET", f.path+endpoint+"?instrumentIds=9223372036854775807", "", 200)
			for _, query := range []string{
				"?instrumentIds=9223372036854775808",
				"?instrumentIds=-9223372036854775809",
				"?instrumentIds=1%00", "?instrumentIds=1%0A", "?instrumentIds=1%20",
				"?instrumentIds=1e2", "?instrumentIds=0x1", "?instrumentIds=1%2C%2C2",
				"?instrumentIds=1&instrumentIds=", "?instrumentIds=&instrumentIds=1",
			} {
				w := f.handlerRequest("GET", f.path+endpoint+query, "", 400)
				var body struct {
					Error struct {
						Code    string `json:"code"`
						Message string `json:"message"`
					} `json:"error"`
				}
				if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.Error.Code != "INVALID_ITEMS" || body.Error.Message == "" {
					t.Fatalf("%s: expected structured INVALID_ITEMS, got %s (%v)", query, w.Body.String(), err)
				}
			}
			for _, query := range []string{"?instrumentIds=", "?instrumentIds=1", "?instrumentIds=0"} {
				if response := featureRequest(handler, "GET", f.path+endpoint+query, ""); response.Code != 401 {
					t.Fatalf("unauthenticated %s: %d %s", query, response.Code, response.Body.String())
				}
			}
		})
	}
}
