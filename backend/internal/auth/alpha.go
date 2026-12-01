package auth

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"holdings/backend/internal/database"
	"holdings/backend/internal/httpapi"
	"holdings/backend/internal/marketdata"
)

type priceItem struct {
	InstrumentID int64  `json:"instrumentId"`
	Status       string `json:"status"`
	Reason       string `json:"reason,omitempty"`
	*marketdata.Quote
}
type priceJob struct {
	Status        string      `json:"status"`
	NextRequestAt time.Time   `json:"nextRequestAt"`
	Items         []priceItem `json:"items"`
	// Version starts at 1 and grows with every change (see priceJobs.touch); a
	// client long-polls with ?since=<version> to be answered when it changes.
	Version int64 `json:"version"`
	// Kind is PORTFOLIO for a job started on one portfolio and USER_REALTIME for the
	// user-level Yahoo real-time refresh over all portfolios.
	Kind    string `json:"kind,omitempty"`
	user    string
	created time.Time
	// changed wakes the waiters of this job on every touch.
	changed jobSignal
}
type priceJobs struct {
	mu      sync.Mutex
	entries map[string]*priceJob
	// lastRefresh is when each user's summary refresh job last started.
	lastRefresh map[string]time.Time
}
type fetchInput struct {
	Date     string  `json:"date"`
	IDs      []int64 `json:"instrumentIds"`
	Priority string  `json:"priority,omitempty"`
	// Provider selects the price source: EULERPOOL or ALPHAVANTAGE (the backup).
	// Empty means the configured primary.
	Provider string `json:"provider,omitempty"`
	// Realtime fetches the latest Yahoo price now, ignoring today's cached quote,
	// and converts it at a live Yahoo FX rate. Today only; always Yahoo.
	Realtime bool `json:"realtime,omitempty"`
}

func marketError(w http.ResponseWriter, err error) {
	if errors.Is(err, marketdata.ErrUpstream) || errors.Is(err, marketdata.ErrAVLimit) || errors.Is(err, marketdata.ErrAVUserLimit) || errors.Is(err, marketdata.ErrEPLimit) || errors.Is(err, marketdata.ErrEPAuth) || errors.Is(err, marketdata.ErrYahooLimit) || errors.Is(err, marketdata.ErrYahooAuth) {
		errorLog.Warn("market data request failed", "error", err.Error())
	}
	switch {
	case errors.Is(err, marketdata.ErrAVLimit), errors.Is(err, marketdata.ErrAVUserLimit):
		apiError(w, 429, err.Error(), "Alpha Vantage budget is unavailable. Try again later.")
	case errors.Is(err, marketdata.ErrEPLimit):
		apiError(w, 429, "EULERPOOL_LIMIT_REACHED", "Eulerpool request budget is used up. Try again later.")
	case errors.Is(err, marketdata.ErrEPAuth):
		apiError(w, 502, "EULERPOOL_AUTH_ERROR", "Eulerpool rejected the API key.")
	case errors.Is(err, marketdata.ErrYahooLimit):
		apiError(w, 429, "YAHOO_LIMIT_REACHED", "Yahoo Finance is rate limiting requests. Try again later.")
	case errors.Is(err, marketdata.ErrYahooAuth):
		apiError(w, 502, "YAHOO_AUTH_ERROR", "Could not establish a Yahoo Finance session (cookie/crumb).")
	case errors.Is(err, database.ErrISINInUse):
		apiError(w, 409, "ISIN_IN_USE", "This ISIN belongs to another instrument.")
	case errors.Is(err, database.ErrAlreadyLinked):
		apiError(w, 409, "ALREADY_LINKED", "This instrument is already linked.")
	case errors.Is(err, database.ErrSymbolInUse):
		apiError(w, 409, "SYMBOL_IN_USE", "This symbol is already linked to another instrument.")
	case errors.Is(err, marketdata.ErrAVRejected):
		apiError(w, 502, "UPSTREAM_ERROR", "Alpha Vantage rejected the request. Check ALPHAVANTAGE_API_KEY; the demo key only answers its example queries.")
	case errors.Is(err, marketdata.ErrUpstream):
		apiError(w, 502, "UPSTREAM_ERROR", "Market data provider unavailable.")
	default:
		storeError(w, err)
	}
}
func (h *Handler) jobProvider(in fetchInput) string {
	if in.Provider != "" {
		return in.Provider
	}
	return h.primary
}
func (h *Handler) fetchRows(ctx context.Context, user string, id int64, in fetchInput) ([]database.SavingPlanItem, error) {
	rows, err := h.store.SavingPlan(ctx, user, id)
	if err != nil {
		return nil, err
	}
	if in.Provider != "" && in.Provider != marketdata.ProviderEulerpool && in.Provider != marketdata.ProviderAlphaVantage && in.Provider != marketdata.ProviderYahoo {
		return nil, database.ErrInvalid
	}
	// Every provider can price a past date from its daily history; only the range is limited.
	if _, err := time.Parse("2006-01-02", in.Date); err != nil || in.Date < "1990-01-01" || in.Date > marketdata.BerlinDay(time.Now()) {
		return nil, &database.ValidationError{Code: "VALIDATION_ERROR", Message: "Choose a date from 1990-01-01 through today.", Fields: map[string]string{"date": "Choose a date from 1990-01-01 through today."}}
	}
	if (in.Priority != "" && in.Priority != "HOLDINGS_VALUE") || len(in.IDs) > 100 {
		return nil, database.ErrInvalid
	}
	if in.Realtime {
		if in.Provider != "" && in.Provider != marketdata.ProviderYahoo {
			return nil, database.ErrInvalid
		}
		if in.Date != marketdata.BerlinDay(time.Now()) {
			return nil, &database.ValidationError{Code: "VALIDATION_ERROR", Message: "Real-time prices are only available for today.", Fields: map[string]string{"date": "Real-time prices are only available for today."}}
		}
	}
	byID := map[int64]database.SavingPlanItem{}
	for _, r := range rows {
		byID[r.InstrumentID] = r
	}
	seen := map[int64]bool{}
	selected := []database.SavingPlanItem{}
	for _, id := range in.IDs {
		row, ok := byID[id]
		if !ok {
			return nil, database.ErrInvalid
		}
		if !seen[id] {
			selected = append(selected, row)
			seen[id] = true
		}
	}
	if in.Priority == "HOLDINGS_VALUE" {
		values, err := h.store.HoldingsValues(ctx, user, id)
		if err != nil {
			return nil, err
		}
		held := selected[:0]
		for _, row := range selected {
			if _, ok := values[row.InstrumentID]; ok {
				held = append(held, row)
			}
		}
		selected = held
		sort.SliceStable(selected, func(i, j int) bool { return values[selected[i].InstrumentID].Cmp(values[selected[j].InstrumentID]) > 0 })
	}
	return selected, nil
}
func (h *Handler) registerAlphaRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/market-data/budget", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		b, err := h.store.AVBudget(r.Context(), user, time.Now(), h.av.Limits)
		if err != nil {
			storeError(w, err)
			return
		}
		eb, err := h.ep.Budget(r.Context())
		if err != nil {
			storeError(w, err)
			return
		}
		yb, err := h.yahoo.Budget(r.Context())
		if err != nil {
			storeError(w, err)
			return
		}
		httpapi.JSON(w, 200, map[string]any{"globalRemaining": b.GlobalRemaining, "userRemaining": b.UserRemaining, "userLimit": b.UserLimit, "nextSlotAt": b.NextSlotAt, "blockedUntil": b.BlockedUntil, "eulerpool": eb, "yahoo": yb, "primary": h.primary})
	}))
	mux.HandleFunc("GET /api/portfolios/{id}/price-fetch/estimate", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		in := fetchInput{Date: r.URL.Query().Get("date"), Provider: r.URL.Query().Get("provider")}
		if raw := r.URL.Query().Get("instrumentIds"); raw != "" {
			for _, v := range strings.Split(raw, ",") {
				n, err := strconv.ParseInt(v, 10, 64)
				if err != nil {
					storeError(w, database.ErrInvalid)
					return
				}
				in.IDs = append(in.IDs, n)
			}
		}
		rows, err := h.fetchRows(r.Context(), user, id, in)
		if err != nil {
			storeError(w, err)
			return
		}
		fresh, noSymbol := []int64{}, []int64{}
		needed := 0
		for _, row := range rows {
			if row.AVSymbol == "" {
				noSymbol = append(noSymbol, row.InstrumentID)
				continue
			}
			var q *marketdata.Quote
			if in.Date == marketdata.BerlinDay(time.Now()) { // a stored quote is only reusable for today
				var err error
				if q, err = h.store.FreshQuote(r.Context(), row.InstrumentID, time.Now()); err != nil {
					storeError(w, err)
					return
				}
			}
			if q != nil {
				fresh = append(fresh, row.InstrumentID)
			} else {
				needed++
			}
		}
		b, err := h.store.AVBudget(r.Context(), user, time.Now(), h.av.Limits)
		if err != nil {
			storeError(w, err)
			return
		}
		eulerpool, err := h.eulerpoolEstimate(r.Context(), rows, in.Date)
		if err != nil {
			storeError(w, err)
			return
		}
		yahoo, err := h.yahooEstimate(r.Context(), rows, in.Date)
		if err != nil {
			storeError(w, err)
			return
		}
		// Real-time prices exist for today only; the field is absent otherwise.
		var realtime *realtimeEstimate
		if in.Date == marketdata.BerlinDay(time.Now()) {
			if realtime, err = h.realtimeEstimate(r.Context(), rows); err != nil {
				storeError(w, err)
				return
			}
		}
		httpapi.JSON(w, 200, map[string]any{"requestsNeeded": needed, "fresh": fresh, "noSymbol": noSymbol, "budget": b, "provider": h.jobProvider(in), "eulerpool": eulerpool, "yahoo": yahoo, "realtime": realtime, "alphavantage": map[string]int{"requests": needed, "remaining": min(b.GlobalRemaining, b.UserRemaining)}})
	}))
	mux.HandleFunc("POST /api/portfolios/{id}/price-fetch-jobs", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		var in fetchInput
		if !decodeBody(w, r, &in) {
			return
		}
		rows, err := h.fetchRows(r.Context(), user, id, in)
		if err != nil {
			storeError(w, err)
			return
		}
		if len(rows) == 0 {
			storeError(w, database.ErrInvalid)
			return
		}
		h.jobs.mu.Lock()
		now := time.Now()
		for key, j := range h.jobs.entries {
			if j.Status == "DONE" && now.Sub(j.created) > time.Hour {
				delete(h.jobs.entries, key)
				continue
			}
			if j.user == user && j.Status != "DONE" {
				h.jobs.mu.Unlock()
				apiError(w, 409, "JOB_RUNNING", "A price fetch job is already running.")
				return
			}
		}
		key, err := token(24)
		if err != nil {
			h.jobs.mu.Unlock()
			storeError(w, err)
			return
		}
		job := &priceJob{Version: 1, Status: "QUEUED", Kind: "PORTFOLIO", user: user, created: now, Items: []priceItem{}}
		for _, row := range rows {
			job.Items = append(job.Items, priceItem{InstrumentID: row.InstrumentID, Status: "PENDING"})
		}
		h.jobs.entries[key] = job
		h.jobs.mu.Unlock()
		time.AfterFunc(time.Hour, func() { h.jobs.mu.Lock(); delete(h.jobs.entries, key); h.jobs.mu.Unlock() })
		switch provider := h.jobProvider(in); {
		case in.Realtime:
			h.startYahooJob(job, func() { h.runYahooRealtime(job, rows, in.Date) })
		case provider == marketdata.ProviderEulerpool:
			go h.runEulerpoolPrices(job, rows, in.Date) // #nosec G118 -- a price job outlives its request by design (the client polls the job id); bounded by the runner's own 5 minute timeout
		case provider == marketdata.ProviderYahoo:
			h.startYahooJob(job, func() { h.runYahooPrices(job, rows, in.Date) })
		default:
			go h.runPrices(job, rows, in.Date) // #nosec G118 -- a price job outlives its request by design (the client polls the job id); bounded by the runner's own 30 minute timeout
		}
		httpapi.JSON(w, 202, map[string]string{"jobId": key})
	}))
	// Answers at once, or with ?since=<version> when the job has changed since that
	// version (long polling, see awaitJob). Every answer carries the job's version.
	mux.HandleFunc("GET /api/price-fetch-jobs/{jobId}", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		since, long, err := parseSince(r)
		if err != nil {
			storeError(w, err)
			return
		}
		job, found := h.awaitJob(r.Context(), user, r.PathValue("jobId"), since, long)
		if !found {
			apiError(w, 404, "NOT_FOUND", "Price fetch job not found.")
			return
		}
		// The budget is read outside h.jobs.mu, and only added to the snapshot.
		budget := h.avBudget
		if budget == nil {
			budget = func(ctx context.Context, user string) (marketdata.Budget, error) {
				return h.store.AVBudget(ctx, user, time.Now(), h.av.Limits)
			}
		}
		// When the client is gone or the server is shutting down (Drain, then Close;
		// the store is closed soon after), the answer is the captured state: the
		// optional budget refresh is not started, is cancelled if it is already
		// running, and an error caused by that is not an error of the request.
		gone := func() bool { return r.Context().Err() != nil || h.drain.Err() != nil || h.ctx.Err() != nil }
		if gone() {
			httpapi.JSON(w, 200, job)
			return
		}
		bctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		defer context.AfterFunc(h.drain, cancel)()
		b, err := budget(bctx, user)
		switch {
		case err == nil:
			job.NextRequestAt = b.NextSlotAt
		case gone():
		default:
			storeError(w, err)
			return
		}
		httpapi.JSON(w, 200, job)
	}))
	mux.HandleFunc("GET /api/instruments/{id}/av-symbol/search", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		term, err := h.store.AVSearchTerm(r.Context(), id)
		if err != nil {
			storeError(w, err)
			return
		}
		// Users may refine the keywords; the instrument-derived term is the default.
		if q := strings.TrimSpace(r.URL.Query().Get("q")); q != "" {
			term = q
		}
		if utf8.RuneCountInString(term) > 100 || strings.ContainsFunc(term, unicode.IsControl) {
			apiError(w, 400, "INVALID_QUERY", "Enter a search term of at most 100 characters.")
			return
		}
		// AV searches symbols and names; identifiers would only waste a request.
		if marketdata.Classify(term) != "KEYWORD" {
			apiError(w, 400, "INVALID_QUERY", "Alpha Vantage cannot search ISINs or WKNs. Search by ticker or name.")
			return
		}
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(30 * time.Minute))
		result, err := h.av.Search(r.Context(), user, term)
		if err != nil {
			marketError(w, err)
			return
		}
		httpapi.JSON(w, 200, result)
	}))
	mux.HandleFunc("PUT /api/instruments/{id}/av-symbol", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		var in struct {
			Symbol   string `json:"avSymbol"`
			Currency string `json:"currency"`
			Region   string `json:"region"`
		}
		if !decodeBody(w, r, &in) {
			return
		}
		if err := h.store.LinkSymbol(r.Context(), user, id, in.Symbol, in.Currency, in.Region); err != nil {
			marketError(w, err)
			return
		}
		w.WriteHeader(204)
	}))
	mux.HandleFunc("DELETE /api/instruments/{id}/av-symbol", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		if err := h.store.UnlinkSymbol(r.Context(), id); err != nil {
			marketError(w, err)
			return
		}
		w.WriteHeader(204)
	}))
}

// quoteForDate converts a reused quote at the rate for the job's transaction
// date. A quote converted for another day is saved as a new quote (no AV
// request) so committing it keeps matching original price and FX details.
func (h *Handler) quoteForDate(ctx context.Context, q *marketdata.Quote, symbol string, fx *marketdata.FXRate) (*marketdata.Quote, error) {
	c, err := q.ForDate(fx)
	if err != nil || c == q {
		return c, err
	}
	return c, h.store.SaveQuote(ctx, c, symbol)
}
func fxCurrency(c string) string {
	return marketdata.MajorUnit(c)
}
func (h *Handler) runPrices(job *priceJob, rows []database.SavingPlanItem, date string) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	h.jobs.mu.Lock()
	job.Status = "RUNNING"
	h.jobs.touch(job)
	h.jobs.mu.Unlock()
	historical := date != marketdata.BerlinDay(time.Now())
	rates := map[string]*marketdata.FXRate{}
	fxErrors := map[string]error{}
	fresh := map[int64]*marketdata.Quote{}
	failures := map[int64]error{}
	// Resolve all needed FX before spending any AV budget. Shared currencies fetch once.
	// Fresh quotes need the rate too: another user may have fetched them for another date.
	for _, r := range rows {
		if r.AVSymbol == "" {
			continue
		}
		if !historical {
			q, err := h.store.FreshQuote(ctx, r.InstrumentID, time.Now())
			if err != nil {
				failures[r.InstrumentID] = err
				continue
			}
			if q != nil {
				fresh[r.InstrumentID] = q
			}
		}
		ccy := fxCurrency(r.AVCurrency)
		if ccy == "EUR" {
			continue
		}
		if _, ok := rates[ccy]; !ok {
			if _, failed := fxErrors[ccy]; !failed {
				rate, e := h.fx.Rate(ctx, ccy, date)
				if e != nil {
					fxErrors[ccy] = e
				} else {
					rates[ccy] = rate
				}
			}
		}
	}
	limited := false
	for i, r := range rows {
		status := "OK"
		var q *marketdata.Quote
		var err error
		ccy := fxCurrency(r.AVCurrency)
		switch {
		case r.AVSymbol == "":
			status = "NO_SYMBOL"
		case failures[r.InstrumentID] != nil:
			err = failures[r.InstrumentID]
		case fxErrors[ccy] != nil:
			err = fxErrors[ccy]
		case fresh[r.InstrumentID] != nil:
			status = "FRESH"
			q, err = h.quoteForDate(ctx, fresh[r.InstrumentID], r.AVSymbol, rates[ccy])
		case limited:
			status = "RATE_LIMITED"
		case historical:
			q, err = h.av.QuoteOn(ctx, job.user, r.AVSymbol, r.AVCurrency, r.InstrumentID, rates[ccy], date)
		default:
			var reused bool
			q, reused, err = h.av.Quote(ctx, job.user, r.AVSymbol, r.AVCurrency, r.InstrumentID, rates[ccy])
			if reused && err == nil {
				status = "FRESH"
				q, err = h.quoteForDate(ctx, q, r.AVSymbol, rates[ccy])
			}
		}
		if err != nil {
			q = nil
			h.logger.Warn("Alpha Vantage price fetch failed", "instrument", r.InstrumentID, "symbol", r.AVSymbol, "error", err.Error())
			switch {
			case errors.Is(err, marketdata.ErrAVLimit), errors.Is(err, marketdata.ErrAVUserLimit):
				status = "RATE_LIMITED"
				limited = true
			case errors.Is(err, marketdata.ErrAVOutOfRange):
				status = "NOT_FOUND" // older than the compact daily series (about 100 trading days)
			case errors.Is(err, marketdata.ErrFXUnavailable):
				status = "FX_RATE_UNAVAILABLE"
			case errors.Is(err, marketdata.ErrFXUnsupported):
				status = "FX_UNSUPPORTED_CURRENCY"
			default:
				status = "ERROR"
			}
		}
		h.jobs.mu.Lock()
		job.Items[i] = priceItem{InstrumentID: r.InstrumentID, Status: status, Quote: q}
		h.jobs.touch(job)
		h.jobs.mu.Unlock()
	}
	h.jobs.mu.Lock()
	job.Status = "DONE"
	h.jobs.touch(job)
	h.jobs.mu.Unlock()
}
