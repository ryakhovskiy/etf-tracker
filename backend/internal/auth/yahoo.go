package auth

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"holdings/backend/internal/database"
	"holdings/backend/internal/httpapi"
	"holdings/backend/internal/marketdata"
)

// yahooRecheck is how long "Yahoo does not know this ISIN" is remembered.
const yahooRecheck = 7 * 24 * time.Hour

// yahooHistoryLookback is the window fetched before the requested day, so a
// weekend or holiday still finds the previous close.
const yahooHistoryLookback = 10

// yahooSymbol returns the cached Yahoo symbol of an instrument, resolving it
// from the ISIN (one search request) when needed. An empty result means Yahoo
// has no listing for it.
func (h *Handler) yahooSymbol(ctx context.Context, user string, ref database.InstrumentRef) (string, error) {
	if ref.YahooSymbol != "" {
		return ref.YahooSymbol, nil
	}
	if ref.ISIN == "" || (!ref.YahooCheckedAt.IsZero() && time.Since(ref.YahooCheckedAt) < yahooRecheck) {
		return "", nil
	}
	symbol, err := h.yahoo.ResolveSymbol(ctx, user, ref.ISIN)
	if err != nil {
		return "", err
	}
	if err = h.store.SetYahooSymbol(ctx, ref.ID, symbol, time.Now()); err != nil {
		return "", &symbolStoreError{err}
	}
	return symbol, nil
}

// symbolStoreError marks a failure of our own store while caching a resolved
// Yahoo symbol, as opposed to trouble with Yahoo. It reads and unwraps exactly
// like the error it carries, so callers that treat any yahooSymbol error alike
// are unaffected; a caller that must tell the two apart uses errors.As.
type symbolStoreError struct{ err error }

func (e *symbolStoreError) Error() string { return e.err.Error() }
func (e *symbolStoreError) Unwrap() error { return e.err }

type yahooEstimate struct {
	Requests   int     `json:"requests"`
	Remaining  int     `json:"remaining"`
	Historical bool    `json:"historical"`
	Fresh      []int64 `json:"fresh"`
	NoSymbol   []int64 `json:"noSymbol"`
}

// yahooEstimate counts the requests a Yahoo run would send: one search per
// instrument whose symbol is unknown, then one batched quote request per 40
// symbols (today) or one chart request per instrument (past dates).
func (h *Handler) yahooEstimate(ctx context.Context, rows []database.SavingPlanItem, date string) (yahooEstimate, error) {
	out := yahooEstimate{Fresh: []int64{}, NoSymbol: []int64{}, Historical: date != marketdata.BerlinDay(time.Now())}
	priced := 0
	for _, row := range rows {
		ref, err := h.store.InstrumentRef(ctx, row.InstrumentID)
		if err != nil {
			return out, err
		}
		if !out.Historical {
			q, err := h.store.FreshQuote(ctx, row.InstrumentID, time.Now())
			if err != nil {
				return out, err
			}
			if q != nil {
				out.Fresh = append(out.Fresh, row.InstrumentID)
				continue
			}
		} else if p, err := h.store.HistoryDay(ctx, row.InstrumentID, marketdata.ProviderYahoo, date); err != nil {
			return out, err
		} else if p != nil {
			out.Fresh = append(out.Fresh, row.InstrumentID)
			continue
		}
		switch {
		case ref.YahooSymbol != "":
		case ref.ISIN == "" || (!ref.YahooCheckedAt.IsZero() && time.Since(ref.YahooCheckedAt) < yahooRecheck):
			out.NoSymbol = append(out.NoSymbol, row.InstrumentID)
			continue
		default:
			out.Requests++ // symbol search
		}
		priced++
		if out.Historical {
			out.Requests++
		}
	}
	if !out.Historical {
		out.Requests += (priced + marketdata.YahooQuoteBatchSize - 1) / marketdata.YahooQuoteBatchSize
	}
	b, err := h.yahoo.Budget(ctx)
	out.Remaining = b.Remaining
	return out, err
}

// expectedCurrencies lists the foreign currencies (major units, sorted, no EUR) the
// rows are expected to be quoted in, from what is stored: the currency of the latest
// quote, else a stored listing currency of the instrument (Eulerpool listing, then
// ETF profile). No network call is made. A title that has never been priced has
// none, and its currency is fetched on demand once its price is known.
func (h *Handler) expectedCurrencies(ctx context.Context, rows []database.SavingPlanItem) []string {
	seen := map[string]bool{}
	for _, row := range rows {
		ccy, err := h.store.LatestQuoteCurrency(ctx, row.InstrumentID)
		if err != nil {
			continue
		}
		if ccy == "" {
			ref, err := h.store.InstrumentRef(ctx, row.InstrumentID)
			if err != nil {
				continue
			}
			if ccy = ref.EPCurrency; ccy == "" {
				ccy = ref.Currency
			}
		}
		if major := fxCurrency(ccy); major != "" && major != "EUR" {
			seen[major] = true
		}
	}
	out := make([]string, 0, len(seen))
	for ccy := range seen {
		out = append(out, ccy)
	}
	sort.Strings(out)
	return out
}

// startJobRunner runs a price runner (any provider) as tracked background work. When the
// handler is closing the job is not started and ends as DONE with ERROR items.
func (h *Handler) startJobRunner(job *priceJob, run func()) {
	if h.goBackground(run) {
		return
	}
	h.jobs.mu.Lock()
	for i := range job.Items {
		job.Items[i].Status = "ERROR"
		h.jobs.touch(job) // one version per item, like a runner's set
	}
	job.Status = "DONE"
	h.jobs.touch(job)
	h.jobs.mu.Unlock()
}

// forEachParallel calls fn(i) for i in [0, n) on at most limit goroutines and
// returns when every started call has returned. Once ctx is done the indices not
// started yet go to skip (when set) instead of fn.
func forEachParallel(ctx context.Context, n, limit int, fn, skip func(i int)) {
	if limit < 1 {
		limit = 1
	}
	slots := make(chan struct{}, limit)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			if skip != nil {
				skip(i)
			}
			continue
		}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			defer func() { <-slots }()
			fn(i)
		}(i)
	}
	wg.Wait()
}

// fxMemo loads one FX rate per currency, even when many goroutines ask at once:
// the first caller loads, the others wait for its result. Failures are kept when
// keepErr is set, otherwise the next caller retries.
type fxMemo struct {
	mu      sync.Mutex
	calls   map[string]*fxCall
	keepErr bool
}

type fxCall struct {
	done chan struct{}
	rate *marketdata.FXRate
	err  error
}

func (m *fxMemo) get(ctx context.Context, ccy string, load func() (*marketdata.FXRate, error)) (*marketdata.FXRate, error) {
	m.mu.Lock()
	if m.calls == nil {
		m.calls = map[string]*fxCall{}
	}
	c, ok := m.calls[ccy]
	if !ok {
		c = &fxCall{done: make(chan struct{})}
		m.calls[ccy] = c
	}
	m.mu.Unlock()
	if ok {
		select {
		case <-c.done:
			return c.rate, c.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	defer func() {
		if c.err != nil && !m.keepErr {
			m.mu.Lock()
			delete(m.calls, ccy)
			m.mu.Unlock()
		}
		close(c.done)
	}()
	c.err = errors.New("FX load did not finish")
	c.rate, c.err = load()
	return c.rate, c.err
}

// runYahooPrices prices a job from Yahoo Finance. Today's date uses the batched
// latest-quote endpoint; any earlier date uses the daily history and takes the
// last close on or before that date. It only runs when the user asked for it.
func (h *Handler) runYahooPrices(job *priceJob, rows []database.SavingPlanItem, date string) {
	ctx, cancel := context.WithTimeout(h.ctx, 10*time.Minute)
	defer cancel()
	h.jobs.mu.Lock()
	job.Status = "RUNNING"
	h.jobs.touch(job)
	h.jobs.mu.Unlock()
	set := func(i int, status, reason string, q *marketdata.Quote) {
		h.jobs.mu.Lock()
		job.Items[i] = priceItem{InstrumentID: rows[i].InstrumentID, Status: status, Reason: reason, Quote: q}
		h.jobs.touch(job)
		h.jobs.mu.Unlock()
	}
	// One ECB lookup per currency and date for the whole job, success or failure:
	// the prefetch and the rows share it, so a lookup that failed before its price
	// arrived is not started again after it.
	rates := &fxMemo{keepErr: true}
	rate := func(ccy string) (*marketdata.FXRate, error) {
		ccy = fxCurrency(ccy)
		if ccy == "EUR" {
			return nil, nil
		}
		return rates.get(ctx, ccy, func() (*marketdata.FXRate, error) { return h.fx.Rate(ctx, ccy, date) })
	}
	// FX is never on the critical path: the ECB rates of the expected currencies are
	// looked up now, at the same time as each other and before the first price
	// request, through the same memo the rows use. The runner waits for them before
	// it ends, so none outlives the job (they stop with ctx on Close).
	var prefetch sync.WaitGroup
	defer prefetch.Wait()
	for _, ccy := range h.expectedCurrencies(ctx, rows) {
		prefetch.Go(func() { _, _ = rate(ccy) })
	}
	item := func(i int, attrs ...any) []any {
		return append([]any{"user", job.user, "instrument", rows[i].InstrumentID, "isin", rows[i].ISIN, "date", date}, attrs...)
	}
	finish := func(i int, price, ccy, quoteDay string) {
		q := &marketdata.Quote{InstrumentID: rows[i].InstrumentID, OrigPrice: price, Price: price, Currency: ccy, QuoteDate: quoteDay, FetchedAt: h.now(), Provider: marketdata.ProviderYahoo}
		quote := []any{"price", price, "currency", ccy, "quoteDay", quoteDay}
		fx, err := rate(ccy)
		if err != nil {
			h.logger.Error("Yahoo price obtained but no EUR FX rate", item(i, append(quote, "fxCurrency", fxCurrency(ccy), "status", quoteFailure(err), "error", err.Error())...)...)
			set(i, quoteFailure(err), "", nil)
			return
		}
		if err = marketdata.ApplyFX(q, fx); err != nil {
			h.logger.Error("could not convert Yahoo quote to EUR", item(i, append(quote, "fxDate", fx.Date, "error", err.Error())...)...)
			set(i, quoteFailure(err), "", nil)
			return
		}
		if err = h.store.SaveQuote(ctx, q, ""); err != nil {
			h.logger.Error("could not store Yahoo quote", item(i, append(quote, "error", err.Error())...)...)
			set(i, quoteFailure(err), "", nil)
			return
		}
		if fx != nil {
			quote = append(quote, "fxDate", fx.Date, "eurPrice", q.Price)
		}
		h.logger.Info("Yahoo quote stored", item(i, quote...)...)
		set(i, "OK", "", q)
	}
	today := marketdata.BerlinDay(time.Now())
	historical := date != today
	var limited atomic.Bool
	fail := func(i int, err error) {
		h.logger.Warn("Yahoo could not price item", item(i, "error", err.Error())...)
		switch {
		case errors.Is(err, marketdata.ErrYahooLimit):
			limited.Store(true)
			set(i, "RATE_LIMITED", "", nil)
		case errors.Is(err, marketdata.ErrYahooNotFound):
			set(i, "NOT_FOUND", "", nil)
		default:
			set(i, "ERROR", "", nil)
		}
	}
	type todo struct {
		i      int
		ref    database.InstrumentRef
		symbol string
	}
	var work []todo
	for i, row := range rows {
		ref, err := h.store.InstrumentRef(ctx, row.InstrumentID)
		if err != nil {
			h.logger.Error("could not load instrument for Yahoo pricing", item(i, "error", err.Error())...)
			set(i, "ERROR", "", nil)
			continue
		}
		if !historical {
			q, err := h.store.FreshQuote(ctx, row.InstrumentID, time.Now())
			if err != nil {
				h.logger.Error("could not read cached quote", item(i, "error", err.Error())...)
				set(i, "ERROR", "", nil)
				continue
			}
			if q != nil {
				ccy := q.Currency
				fx, err := rate(ccy)
				if err == nil {
					q, err = h.quoteForDate(ctx, q, row.AVSymbol, fx)
				}
				if err != nil {
					h.logger.Error("cached quote found but could not be converted to EUR", item(i, "currency", ccy, "status", quoteFailure(err), "error", err.Error())...)
					set(i, quoteFailure(err), "", nil)
				} else {
					set(i, "FRESH", "", q)
				}
				continue
			}
		}
		if limited.Load() {
			set(i, "RATE_LIMITED", "", nil)
			continue
		}
		symbol, err := h.yahooSymbol(ctx, job.user, ref)
		switch {
		case err != nil:
			fail(i, err)
		case symbol == "":
			h.logger.Warn("no Yahoo symbol for instrument", item(i)...)
			set(i, "NO_SYMBOL", "", nil)
		default:
			work = append(work, todo{i, ref, symbol})
		}
	}
	if !historical {
		for start := 0; start < len(work); start += marketdata.YahooQuoteBatchSize {
			batch := work[start:min(start+marketdata.YahooQuoteBatchSize, len(work))]
			symbols := make([]string, len(batch))
			for k, w := range batch {
				symbols[k] = w.symbol
			}
			var quotes map[string]marketdata.YahooQuote
			var err error
			if limited.Load() {
				err = marketdata.ErrYahooLimit
			} else {
				quotes, err = h.yahoo.Quotes(ctx, job.user, symbols)
			}
			for _, w := range batch {
				q, ok := quotes[w.symbol]
				switch {
				case err != nil:
					fail(w.i, err)
				case !ok:
					h.logger.Warn("Yahoo returned no usable quote for symbol", item(w.i, "symbol", w.symbol)...)
					set(w.i, "NOT_FOUND", "", nil)
				default:
					finish(w.i, q.Price, q.Currency, marketdata.BerlinDay(q.At))
				}
			}
		}
	} else {
		day, _ := time.Parse("2006-01-02", date)
		// The instruments are independent: one History request each, in parallel
		// (the gateway caps the requests in flight).
		forEachParallel(ctx, len(work), h.yahoo.Concurrency(), func(k int) {
			w := work[k]
			if cached, err := h.store.HistoryDay(ctx, w.ref.ID, marketdata.ProviderYahoo, date); err == nil && cached != nil {
				finish(w.i, cached.Close, cached.Currency, cached.Day)
				return
			}
			if limited.Load() {
				set(w.i, "RATE_LIMITED", "", nil)
				return
			}
			series, err := h.yahoo.History(ctx, job.user, w.symbol, day.AddDate(0, 0, -yahooHistoryLookback), day)
			if err != nil {
				fail(w.i, err)
				return
			}
			if err = h.store.SaveHistory(ctx, w.ref.ID, w.symbol, series.Currency, marketdata.ProviderYahoo, series.Points, h.now()); err != nil {
				h.logger.Error("could not store Yahoo history", item(w.i, "symbol", w.symbol, "error", err.Error())...)
			}
			p, ok := series.LastCloseOnOrBefore(date)
			if !ok {
				h.logger.Warn("Yahoo history has no close on or before date", item(w.i, "symbol", w.symbol, "points", len(series.Points))...)
				set(w.i, "NOT_FOUND", "", nil)
				return
			}
			finish(w.i, p.Close, series.Currency, p.Day)
		}, func(k int) { set(work[k].i, "ERROR", "", nil) })
	}
	// Every row has its answer by now, so a prefetch still running belongs to a
	// currency no row needed, or the run stopped early (a 429): cancel it rather
	// than let an unused FX request delay the job, then wait so none outlives it.
	cancel()
	prefetch.Wait()
	h.jobs.mu.Lock()
	job.Status = "DONE"
	h.jobs.touch(job)
	h.jobs.mu.Unlock()
}

type realtimeEstimate struct {
	Requests  int     `json:"requests"`
	Remaining int     `json:"remaining"`
	NoSymbol  []int64 `json:"noSymbol"`
}

// realtimeEstimate counts the requests a real-time run would send: a symbol
// search where the symbol is unknown, one chart request per instrument (cached
// quotes are never reused) and one live FX request per foreign currency. The
// currency is only known from an earlier quote, so new listings may add one.
func (h *Handler) realtimeEstimate(ctx context.Context, rows []database.SavingPlanItem) (*realtimeEstimate, error) {
	out := &realtimeEstimate{NoSymbol: []int64{}}
	currencies := map[string]bool{}
	for _, row := range rows {
		ref, err := h.store.InstrumentRef(ctx, row.InstrumentID)
		if err != nil {
			return nil, err
		}
		switch {
		case ref.YahooSymbol != "":
		case ref.ISIN == "" || (!ref.YahooCheckedAt.IsZero() && time.Since(ref.YahooCheckedAt) < yahooRecheck):
			out.NoSymbol = append(out.NoSymbol, row.InstrumentID)
			continue
		default:
			out.Requests++ // symbol search
		}
		out.Requests++
		ccy, err := h.store.LatestQuoteCurrency(ctx, row.InstrumentID)
		if err != nil {
			return nil, err
		}
		if ccy = fxCurrency(ccy); ccy != "" && ccy != "EUR" {
			currencies[ccy] = true
		}
	}
	out.Requests += len(currencies)
	b, err := h.yahoo.Budget(ctx)
	out.Remaining = b.Remaining
	return out, err
}

// runYahooRealtime prices a job with the latest Yahoo price of each instrument,
// fetched now from the v8 chart endpoint even when today's quote is cached.
// Foreign currencies are converted at a live Yahoo rate ({CCY}EUR=X); when no
// live rate can be had, the ECB reference rate is used and labelled as such.
// It only runs when the user asked for it.
func (h *Handler) runYahooRealtime(job *priceJob, rows []database.SavingPlanItem, date string) {
	h.runYahooRealtimeWithin(h.ctx, 10*time.Minute, job, rows, date)
}

// runYahooRealtimeWithin is runYahooRealtime under a parent context and a time
// limit, for callers that wait for the run (starring a title) instead of
// handing it to a background job.
func (h *Handler) runYahooRealtimeWithin(parent context.Context, limit time.Duration, job *priceJob, rows []database.SavingPlanItem, date string) {
	ctx, cancel := context.WithTimeout(parent, limit)
	defer cancel()
	h.jobs.mu.Lock()
	job.Status = "RUNNING"
	h.jobs.touch(job)
	h.jobs.mu.Unlock()
	set := func(i int, status string, q *marketdata.Quote) {
		h.jobs.mu.Lock()
		job.Items[i] = priceItem{InstrumentID: rows[i].InstrumentID, Status: status, Quote: q}
		h.jobs.touch(job)
		h.jobs.mu.Unlock()
	}
	item := func(i int, attrs ...any) []any {
		return append([]any{"user", job.user, "instrument", rows[i].InstrumentID, "isin", rows[i].ISIN, "realtime", true}, attrs...)
	}
	var limited atomic.Bool
	fail := func(i int, err error) {
		h.logger.Warn("Yahoo could not price item in real time", item(i, "error", err.Error())...)
		switch {
		case errors.Is(err, marketdata.ErrYahooLimit):
			limited.Store(true)
			set(i, "RATE_LIMITED", nil)
		case errors.Is(err, marketdata.ErrYahooNotFound):
			set(i, "NOT_FOUND", nil)
		default:
			set(i, "ERROR", nil)
		}
	}
	// One live FX request per currency, however many rows share it: the first
	// caller asks Yahoo, the others wait for its answer (or the ECB fallback).
	// The currencies the rows are expected to use are asked for before any price
	// request is sent (below), so the rate is usually there when a price arrives.
	predicted := map[string]bool{}
	expected := h.expectedCurrencies(ctx, rows)
	for _, ccy := range expected {
		predicted[ccy] = true
	}
	rates := &fxMemo{keepErr: true}
	rate := func(ccy string) (*marketdata.FXRate, error) {
		major := fxCurrency(ccy)
		if major == "EUR" {
			return nil, nil
		}
		return rates.get(ctx, major, func() (*marketdata.FXRate, error) {
			if !predicted[major] {
				h.logger.Info("currency not predicted from stored data; fetching its live FX rate on demand", "currency", major)
			}
			var r *marketdata.FXRate
			err := marketdata.ErrYahooLimit
			if !limited.Load() {
				r, err = h.yahoo.LiveFX(ctx, job.user, major)
			}
			if err != nil {
				if errors.Is(err, marketdata.ErrYahooLimit) {
					limited.Store(true)
				}
				h.logger.Warn("no live Yahoo FX rate; using the ECB reference rate", "currency", major, "error", err.Error())
				r, err = h.fx.Rate(ctx, major, date)
			}
			return r, err
		})
	}
	// The FX lookups start first, so they take their gateway slots before the
	// price requests; a currency that no row ends up using costs one request and
	// is ignored. The runner waits for them before it ends.
	var prefetch sync.WaitGroup
	defer prefetch.Wait()
	for _, ccy := range expected {
		prefetch.Go(func() { _, _ = rate(ccy) })
	}
	// The rows are independent, so they run in parallel; the gateway caps the
	// requests in flight. Rows finish in any order and are stored by index.
	forEachParallel(ctx, len(rows), h.yahoo.Concurrency(), func(i int) {
		row := rows[i]
		if limited.Load() {
			set(i, "RATE_LIMITED", nil)
			return
		}
		ref, err := h.store.InstrumentRef(ctx, row.InstrumentID)
		if err != nil {
			h.logger.Error("could not load instrument for real-time pricing", item(i, "error", err.Error())...)
			set(i, "ERROR", nil)
			return
		}
		symbol, err := h.yahooSymbol(ctx, job.user, ref)
		if err != nil {
			fail(i, err)
			return
		}
		if symbol == "" {
			set(i, "NO_SYMBOL", nil)
			return
		}
		latest, err := h.yahoo.Latest(ctx, job.user, symbol)
		if err != nil {
			fail(i, err)
			return
		}
		q := &marketdata.Quote{InstrumentID: row.InstrumentID, OrigPrice: latest.Price, Price: latest.Price, Currency: latest.Currency, QuoteDate: marketdata.BerlinDay(latest.At), QuoteTime: latest.At, FetchedAt: h.now(), Provider: marketdata.ProviderYahoo, PrevClose: latest.PrevClose, PrevCloseDate: latest.PrevDay}
		attrs := []any{"symbol", symbol, "price", latest.Price, "currency", latest.Currency, "at", latest.At.UTC().Format(time.RFC3339)}
		fx, err := rate(latest.Currency)
		if err == nil {
			err = marketdata.ApplyFX(q, fx)
		}
		if err == nil && fx != nil && q.PrevClose != "" {
			// The FX close dated exactly like the instrument's previous close; absent
			// (no bars, ECB fallback, holiday gap) it stays empty and the summary flags it.
			if r, ok := fx.CloseOn(q.PrevCloseDate); ok {
				q.PrevFXRate = marketdata.Fixed(r, 8)
			}
		}

		if err != nil {
			h.logger.Error("real-time Yahoo price obtained but not converted to EUR", item(i, append(attrs, "status", quoteFailure(err), "error", err.Error())...)...)
			set(i, quoteFailure(err), nil)
			return
		}
		if err = h.store.SaveQuote(ctx, q, ""); err != nil {
			h.logger.Error("could not store real-time Yahoo quote", item(i, append(attrs, "error", err.Error())...)...)
			set(i, "ERROR", nil)
			return
		}
		if fx != nil {
			attrs = append(attrs, "fxRate", q.FXRate, "fxSource", q.FXSource, "eurPrice", q.Price)
		}
		h.logger.Info("real-time Yahoo quote stored", item(i, attrs...)...)
		set(i, "OK", q)
	}, func(i int) { set(i, "ERROR", nil) })
	// Every row has its answer by now, so a prefetch still running belongs to a
	// currency no row needed, or the run stopped early (a 429): cancel it rather
	// than let an unused FX request delay the job, then wait so none outlives it.
	cancel()
	prefetch.Wait()
	h.jobs.mu.Lock()
	job.Status = "DONE"
	h.jobs.touch(job)
	h.jobs.mu.Unlock()
}

type historyResponse struct {
	InstrumentID int64                   `json:"instrumentId"`
	Provider     string                  `json:"provider"`
	Symbol       string                  `json:"symbol"`
	Currency     string                  `json:"currency"`
	Prices       []database.HistoryPoint `json:"prices"`
}

func (h *Handler) registerYahooRoutes(mux *http.ServeMux) {
	// Linking: find the Yahoo symbol of an instrument by name or ticker, then store it.
	mux.HandleFunc("GET /api/instruments/{id}/yahoo-symbol/search", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		term, err := h.store.AVSearchTerm(r.Context(), id)
		if err != nil {
			storeError(w, err)
			return
		}
		if q := strings.TrimSpace(r.URL.Query().Get("q")); q != "" {
			term = q
		}
		if utf8.RuneCountInString(term) < 2 || utf8.RuneCountInString(term) > 100 || strings.ContainsFunc(term, unicode.IsControl) {
			apiError(w, 400, "INVALID_QUERY", "Enter between 2 and 100 characters.")
			return
		}
		result, err := h.searchProvider(r.Context(), marketdata.ProviderYahoo, user, term)
		if err != nil {
			marketError(w, err)
			return
		}
		if err = h.store.MatchOnline(r.Context(), user, 0, result.Results); err != nil {
			storeError(w, err)
			return
		}
		httpapi.JSON(w, 200, result)
	}))
	mux.HandleFunc("PUT /api/instruments/{id}/yahoo-symbol", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		var in struct {
			Symbol string `json:"symbol"`
		}
		if !decodeBody(w, r, &in) {
			return
		}
		if err := h.store.LinkYahooSymbol(r.Context(), id, in.Symbol); err != nil {
			marketError(w, err)
			return
		}
		// Link the ISIN as well where possible: needed by the Eulerpool fallback.
		ref, err := h.store.InstrumentRef(r.Context(), id)
		if err != nil {
			storeError(w, err)
			return
		}
		isin := ref.ISIN
		if isin == "" {
			var name string
			if name, err = h.store.InstrumentName(r.Context(), id); err == nil {
				if found := h.lookupISIN(r.Context(), user, name, ref.Type); found != "" {
					if filled, e := h.store.FillISIN(r.Context(), id, found); e == nil && filled {
						isin = found
						h.profileInBackground(id)
					}
				}
			}
		}
		httpapi.JSON(w, 200, map[string]string{"symbol": strings.ToUpper(strings.TrimSpace(in.Symbol)), "isin": isin})
	}))
	// Daily closes in the listing currency. Costs 1 Yahoo request (plus a symbol
	// search the first time). Results are stored and also feed historical price fetches.
	mux.HandleFunc("GET /api/instruments/{id}/price-history", h.protected(func(w http.ResponseWriter, r *http.Request, user string) {
		id, ok := portfolioID(w, r)
		if !ok {
			return
		}
		today := marketdata.BerlinDay(time.Now())
		to, from := r.URL.Query().Get("to"), r.URL.Query().Get("from")
		if to == "" {
			to = today
		}
		if from == "" {
			t, _ := time.Parse("2006-01-02", to)
			from = t.AddDate(-1, 0, 0).Format("2006-01-02")
		}
		f, e1 := time.Parse("2006-01-02", from)
		t, e2 := time.Parse("2006-01-02", to)
		if e1 != nil || e2 != nil || from < "1990-01-01" || to > today || t.Before(f) || t.Sub(f) > 40*366*24*time.Hour {
			apiError(w, 400, "INVALID_RANGE", "Use from/to as YYYY-MM-DD, from 1990-01-01 through today, at most 40 years.")
			return
		}
		ref, err := h.store.InstrumentRef(r.Context(), id)
		if err != nil {
			storeError(w, err)
			return
		}
		symbol, err := h.yahooSymbol(r.Context(), user, ref)
		if err != nil {
			marketError(w, err)
			return
		}
		if symbol == "" {
			apiError(w, 404, "NOT_FOUND", "Yahoo Finance has no listing for this instrument.")
			return
		}
		series, err := h.yahoo.History(r.Context(), user, symbol, f, t)
		if errors.Is(err, marketdata.ErrYahooNotFound) {
			apiError(w, 404, "NOT_FOUND", "Yahoo Finance has no data for this symbol.")
			return
		}
		if err != nil {
			marketError(w, err)
			return
		}
		if err = h.store.SaveHistory(r.Context(), id, symbol, series.Currency, marketdata.ProviderYahoo, series.Points, h.now()); err != nil {
			storeError(w, err)
			return
		}
		prices := make([]database.HistoryPoint, 0, len(series.Points))
		for _, p := range series.Points {
			prices = append(prices, database.HistoryPoint{Day: p.Day, Close: p.Close, Currency: series.Currency})
		}
		httpapi.JSON(w, 200, historyResponse{InstrumentID: id, Provider: marketdata.ProviderYahoo, Symbol: symbol, Currency: series.Currency, Prices: prices})
	}))
}

func yahooWarning(err error) string {
	switch {
	case errors.Is(err, marketdata.ErrYahooLimit):
		return marketdata.ErrYahooLimit.Error()
	case errors.Is(err, marketdata.ErrYahooAuth):
		return marketdata.ErrYahooAuth.Error()
	}
	return "YAHOO_UNAVAILABLE"
}

func providerWarning(provider string, err error) string {
	if provider == marketdata.ProviderYahoo {
		return yahooWarning(err)
	}
	return epWarning(err)
}

func yahooType(t string) string {
	if t == "ETF" {
		return "ETF"
	}
	return "STOCK"
}

// searchProvider runs one online search against Yahoo or Eulerpool and shapes
// the hits as picker rows. An ISIN query makes the ISIN of the rows known.
func (h *Handler) searchProvider(ctx context.Context, provider, user, q string) (marketdata.Results, error) {
	out := marketdata.Results{Provider: provider, Results: []marketdata.Result{}}
	if provider == marketdata.ProviderYahoo {
		hits, err := h.yahoo.Search(ctx, user, q, 10)
		if err != nil {
			return out, err
		}
		isin := ""
		if marketdata.Classify(q) == "ID_ISIN" {
			isin = marketdata.Normalize(q)
		}
		seen := map[string]bool{}
		for _, hit := range hits {
			if seen[hit.Symbol] {
				continue
			}
			seen[hit.Symbol] = true
			out.Results = append(out.Results, marketdata.Result{Source: provider, YahooSymbol: hit.Symbol, Ticker: hit.Symbol, Name: hit.Name, Type: yahooType(hit.Type), ExchangeName: hit.Exchange, Sector: hit.Sector, ISIN: isin})
		}
		return out, nil
	}
	hits, err := h.ep.Search(ctx, user, q)
	if err != nil {
		return out, err
	}
	for _, hit := range hits {
		out.Results = append(out.Results, marketdata.Result{Source: provider, ISIN: hit.ISIN, Ticker: hit.Ticker, Name: hit.Name, Type: hit.Type, Currency: hit.Currency})
	}
	return out, nil
}

// lookupISIN finds the ISIN of an instrument known by name and type through a
// Eulerpool search (1 request). It returns "" unless the match is clear, and
// never fails the caller: the instrument simply stays without an ISIN.
func (h *Handler) lookupISIN(ctx context.Context, user, name, typ string) string {
	hits, err := h.ep.Search(ctx, user, name)
	if err != nil {
		h.logger.Info("ISIN lookup via Eulerpool skipped", "error", err.Error())
		return ""
	}
	return marketdata.PickISIN(hits, name, typ)
}

// saveYahooPick stores a picked Yahoo row, reusing an instrument that already has
// the symbol or (when the ISIN is found) the ISIN.
func (h *Handler) saveYahooPick(ctx context.Context, user string, row marketdata.Result) (database.Instrument, error) {
	isin := marketdata.Normalize(row.ISIN)
	if !marketdata.ValidISIN(isin) {
		isin = ""
	}
	if isin == "" {
		exists, err := h.store.YahooSymbolExists(ctx, row.YahooSymbol)
		if err != nil {
			return database.Instrument{}, err
		}
		if !exists {
			isin = h.lookupISIN(ctx, user, row.Name, row.Type)
		}
	}
	instrument, err := h.store.SaveYahooInstrument(ctx, row, isin)
	if err == nil && instrument.Type == "ETF" && instrument.ISIN != "" {
		h.profileInBackground(instrument.ID)
	}
	return instrument, err
}
