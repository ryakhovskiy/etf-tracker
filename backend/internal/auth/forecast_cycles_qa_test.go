package auth

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const forecastCycleBody = `{"scenario":"NORMAL","rates":{"OPTIMISTIC":"7","REALISTIC":"5","NORMAL":"2","PESSIMISTIC":"-3"},"savings":[],"horizonYears":10`

type forecastQACycle struct {
	Kind           string `json:"kind"`
	Start          string `json:"start"`
	DurationMonths int    `json:"durationMonths"`
	Percent        string `json:"percent"`
}

type forecastQACycleSettings struct {
	forecastQASettings
	Model  string          `json:"model"`
	Cycles json.RawMessage `json:"cycles"`
}

func assertForecastQACycles(t *testing.T, response *httptest.ResponseRecorder, model string, want []forecastQACycle) forecastQACycleSettings {
	t.Helper()
	got := forecastQAJSON[forecastQACycleSettings](t, response, http.StatusOK)
	if got.Model != model || got.Cycles == nil {
		t.Fatalf("want model %s and a cycles key, got %s", model, response.Body.String())
	}
	var cycles []forecastQACycle
	if err := json.Unmarshal(got.Cycles, &cycles); err != nil || !reflect.DeepEqual(cycles, want) {
		t.Fatalf("want cycles %+v, got %s (decode: %v)", want, got.Cycles, err)
	}
	return got
}

func TestForecastQACyclesRoundTripAndLegacyPUT(t *testing.T) {
	h, handler, cookies, _, _ := yahooSetup(t)
	path := yahooPortfolio(t, h, 1)
	get := func() *httptest.ResponseRecorder {
		return featureRequest(handler, "GET", path+"/forecast-settings", "", cookies...)
	}
	put := func(fields string) *httptest.ResponseRecorder {
		return featureRequest(handler, "PUT", path+"/forecast-settings", forecastCycleBody+fields+"}", cookies...)
	}
	initial := assertForecastQACycles(t, get(), "SIMPLE", nil)
	if !reflect.DeepEqual(initial.forecastQASettings, forecastQADefaults()) {
		t.Fatalf("legacy defaults changed: %+v", initial)
	}
	if got := assertForecastQACycles(t, put(""), "SIMPLE", nil); got.Scenario != "NORMAL" || got.HorizonYears != 10 {
		t.Fatalf("old client body did not save: %+v", got)
	}

	// Input is reversed, with touching events and both endpoints for the duration.
	// Include both year bounds and all three distinct percentage limits.
	const unsorted = `,"model":"ADVANCED","cycles":[
		{"kind":"BULL","start":"2200-12","durationMonths":240,"percent":"100"},
		{"kind":"BULL","start":"2000-02","durationMonths":1,"percent":"0.01"},
		{"kind":"BEAR","start":"2000-01","durationMonths":1,"percent":"99.99"}
	]`
	want := []forecastQACycle{{"BEAR", "2000-01", 1, "99.99"}, {"BULL", "2000-02", 1, "0.01"}, {"BULL", "2200-12", 240, "100.00"}}
	assertForecastQACycles(t, put(unsorted), "ADVANCED", want)
	assertForecastQACycles(t, get(), "ADVANCED", want)
	assertForecastQACycles(t, put(""), "ADVANCED", want)
	assertForecastQACycles(t, put(`,"model":null`), "ADVANCED", want)
	assertForecastQACycles(t, put(`,"model":"SIMPLE"`), "SIMPLE", want)

	replacement := []forecastQACycle{{"BEAR", "2027-01", 3, "0.01"}}
	assertForecastQACycles(t, put(`,"cycles":[{"kind":"BEAR","start":"2027-01","durationMonths":3,"percent":"0.01"}]`), "SIMPLE", replacement)
	assertForecastQACycles(t, get(), "SIMPLE", replacement)
	assertForecastQACycles(t, put(`,"cycles":[]`), "SIMPLE", []forecastQACycle{})
	assertForecastQACycles(t, get(), "SIMPLE", []forecastQACycle{})
	assertForecastQACycles(t, put(""), "SIMPLE", []forecastQACycle{})
	assertForecastQACycles(t, put(`,"cycles":null`), "SIMPLE", nil)
	assertForecastQACycles(t, get(), "SIMPLE", nil)
}

func TestForecastQACyclesRejectInvalidSettingsAtomically(t *testing.T) {
	h, handler, cookies, _, _ := yahooSetup(t)
	path := yahooPortfolio(t, h, 1) + "/forecast-settings"
	saved := make([]forecastQACycle, 41)
	for i := range saved {
		saved[i] = forecastQACycle{"BULL", time.Date(2030, time.Month(i+1), 1, 0, 0, 0, 0, time.UTC).Format("2006-01"), 1, "10.00"}
	}
	putRaw := func(body string) *httptest.ResponseRecorder {
		return featureRequest(handler, "PUT", path, body, cookies...)
	}
	marshal := func(list []forecastQACycle) string {
		t.Helper()
		raw, err := json.Marshal(list)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	assertForecastQACycles(t, putRaw(forecastCycleBody+`,"model":"ADVANCED","cycles":`+marshal(saved[:40])+"}"), "ADVANCED", saved[:40])
	changedBody := strings.Replace(forecastCycleBody, `"scenario":"NORMAL"`, `"scenario":"PESSIMISTIC"`, 1)

	const event = `{"kind":"BEAR","start":"2026-12","durationMonths":12,"percent":"30"}`
	cycles := func(list string) string { return `,"cycles":[` + list + "]" }
	edit := func(old, new string) string { return cycles(strings.Replace(event, old, new, 1)) }
	for _, tc := range []struct {
		name, fields, key string
	}{
		{"model", `,"model":"ADVANCE"`, "model"},
		{"kind", edit("BEAR", "bear"), "cycles[0].kind"},
		{"year below minimum", edit("2026-12", "1999-12"), "cycles[0].start"},
		{"year above maximum", edit("2026-12", "2201-01"), "cycles[0].start"},
		{"one-digit month", edit("2026-12", "2026-2"), "cycles[0].start"},
		{"out of range month", edit("2026-12", "2026-13"), "cycles[0].start"},
		{"zero months", edit(":12,", ":0,"), "cycles[0].durationMonths"},
		{"negative months", edit(":12,", ":-3,"), "cycles[0].durationMonths"},
		{"too many months", edit(":12,", ":241,"), "cycles[0].durationMonths"},
		{"fractional months", edit(":12,", ":1.5,"), "cycles[0].durationMonths"},
		{"exponent months", edit(":12,", ":1e2,"), "cycles[0].durationMonths"},
		{"overflow months", edit(":12,", ":9223372036854775808,"), "cycles[0].durationMonths"},
		{"null months", edit(":12,", ":null,"), "cycles[0].durationMonths"},
		{"zero percent", edit(`"30"`, `"0"`), "cycles[0].percent"},
		{"bear upper bound", edit(`"30"`, `"100.00"`), "cycles[0].percent"},
		{"bull upper bound", cycles(`{"kind":"BULL","start":"2026-12","durationMonths":12,"percent":"100.01"}`), "cycles[0].percent"},
		{"precision", edit(`"30"`, `"1.012"`), "cycles[0].percent"},
		{"comma in API percent", edit(`"30"`, `"30,00"`), "cycles[0].percent"},
		{"signed API percent", edit(`"30"`, `"-30"`), "cycles[0].percent"},
		{"count", `,"cycles":` + marshal(saved), "cycles"},
		{"overlap", cycles(`{"kind":"BULL","start":"2027-11","durationMonths":24,"percent":"20"},` + event), "cycles"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := forecastQAJSON[forecastQAError](t, putRaw(changedBody+tc.fields+"}"), http.StatusBadRequest)
			message := out.Error.Fields[tc.key]
			if out.Error.Code != "INVALID_FORECAST_SETTINGS" || message == "" {
				t.Fatalf("want field %s, got %+v", tc.key, out)
			}
			if tc.name == "overlap" && (!strings.Contains(message, "2026-12") || !strings.Contains(message, "2027-11")) {
				t.Errorf("overlap must name both events: %s", message)
			}
		})
	}
	for _, fields := range []string{
		edit(":12,", `:"12",`), edit(":12,", ":true,"), edit(":12,", ":{},"),
		edit(`"percent":"30"`, `"percent":"30","unexpected":true`),
		`,"cycles":{}`, `,"cycles":[`,
	} {
		out := forecastQAJSON[forecastQAError](t, putRaw(changedBody+fields+"}"), http.StatusBadRequest)
		if out.Error.Code != "INVALID_BODY" {
			t.Errorf("%s: want INVALID_BODY, got %+v", fields, out)
		}
	}
	get := featureRequest(handler, "GET", path, "", cookies...)
	if got := assertForecastQACycles(t, get, "ADVANCED", saved[:40]); got.Scenario != "NORMAL" {
		t.Errorf("a rejected PUT changed the saved scenario to %s", got.Scenario)
	}
}

func TestForecastQACyclesOwnershipAndPortfolioCascade(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "cycles.sqlite")
	h, handler := auditHandler(t, dbPath)
	cookies := auditLogin(t, h, handler)
	path := yahooPortfolio(t, h, 1)
	const fields = `,"model":"ADVANCED","cycles":[{"kind":"BEAR","start":"2026-12","durationMonths":1,"percent":"30"}]}`
	want := []forecastQACycle{{"BEAR", "2026-12", 1, "30.00"}}
	assertForecastQACycles(t, featureRequest(handler, "PUT", path+"/forecast-settings", forecastCycleBody+fields, cookies...), "ADVANCED", want)

	if _, err := h.store.UpsertGoogleUser(t.Context(), "other-forecast-user", "other@example.com", "", ""); err != nil {
		t.Fatal(err)
	}
	foreign, err := h.store.SavePortfolio(t.Context(), "other-forecast-user", 0, "Other forecast")
	if err != nil {
		t.Fatal(err)
	}
	foreignPath := fmt.Sprintf("/api/portfolios/%d/forecast-settings", foreign.ID)
	for _, method := range []string{"GET", "PUT"} {
		body := ""
		if method == "PUT" {
			body = forecastCycleBody + fields
		}
		out := forecastQAJSON[forecastQAError](t, featureRequest(handler, method, foreignPath, body, cookies...), http.StatusNotFound)
		if out.Error.Code != "NOT_FOUND" {
			t.Errorf("%s: want NOT_FOUND, got %+v", method, out)
		}
	}

	db, err := sql.Open("sqlite", "file:"+dbPath+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	checkRows := func(want int) {
		t.Helper()
		var models, cycles int
		if err := db.QueryRow(`SELECT (SELECT count(*) FROM forecast_model), (SELECT count(*) FROM forecast_cycles)`).Scan(&models, &cycles); err != nil || models != want || cycles != want {
			t.Fatalf("have %d model rows and %d cycle rows, want %d each: %v", models, cycles, want, err)
		}
	}
	checkRows(1)
	if resp := featureRequest(handler, "DELETE", path, "", cookies...); resp.Code != http.StatusNoContent {
		t.Fatalf("portfolio delete: %d %s", resp.Code, resp.Body.String())
	}
	checkRows(0)
	forecastQAJSON[forecastQAError](t, featureRequest(handler, "GET", path+"/forecast-settings", "", cookies...), http.StatusNotFound)
}
