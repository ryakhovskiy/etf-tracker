package marketdata

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const ProviderYahoo = "YAHOO"

var ErrYahooLimit = errors.New("YAHOO_LIMIT_REACHED")
var ErrYahooAuth = errors.New("YAHOO_AUTH_ERROR")
var ErrYahooNotFound = errors.New("YAHOO_NOT_FOUND")

const (
	// DefaultYahooUserAgent is required: Yahoo answers 429 "Edge: Too Many Requests" to clients without one.
	DefaultYahooUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
	YahooQuoteBatchSize   = 40
)

// YahooTransport performs one GET. The real implementation owns a cookie jar.
type YahooTransport interface {
	Get(ctx context.Context, rawURL string) (status int, header http.Header, body []byte, err error)
}

// YahooHTTP is the live transport: browser User-Agent, a cookie jar that keeps
// the A3 cookie between the cookie request and the crumb request, and redirects.
type YahooHTTP struct {
	mu        sync.Mutex
	client    *http.Client
	timeout   time.Duration
	log       *slog.Logger
	UserAgent string
}

func NewYahooHTTP(timeout time.Duration, log *slog.Logger, userAgent string) *YahooHTTP {
	if userAgent == "" {
		userAgent = DefaultYahooUserAgent
	}
	y := &YahooHTTP{timeout: timeout, log: log, UserAgent: userAgent}
	y.ResetCookies()
	return y
}

// ResetCookies drops every cookie so a new session starts from scratch.
func (y *YahooHTTP) ResetCookies() {
	jar, _ := cookiejar.New(nil)
	c := NewLoggedClient(y.timeout, y.log)
	c.Jar = jar
	y.mu.Lock()
	y.client = c
	y.mu.Unlock()
}

func (y *YahooHTTP) Get(ctx context.Context, rawURL string) (int, http.Header, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, nil, nil, ErrUpstream
	}
	req.Header.Set("User-Agent", y.UserAgent)
	req.Header.Set("Accept", "application/json, text/plain, */*")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
	y.mu.Lock()
	client := y.client
	y.mu.Unlock()
	started := time.Now()
	res, err := client.Do(req)
	if err != nil {
		logUpstream(y.log, slog.LevelError, ProviderYahoo, "request failed", "elapsed", time.Since(started).Round(time.Millisecond).String(), "error", cleanErr(err))
		return 0, nil, nil, ErrUpstream
	}
	defer func() { _ = res.Body.Close() }()
	b, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if err != nil {
		logUpstream(y.log, slog.LevelError, ProviderYahoo, "reading response failed", "status", res.StatusCode, "error", cleanErr(err))
		return 0, nil, nil, ErrUpstream
	}
	return res.StatusCode, res.Header, b, nil
}

type YahooBudget struct {
	Remaining    int        `json:"remaining"`
	BlockedUntil *time.Time `json:"blockedUntil,omitempty"`
}

// YahooGateway is the only code that talks to Yahoo Finance. It owns the
// cookie + crumb session, paces requests, records every exchange in the ledger
// and stops for a cool-down after a 429.
type YahooGateway struct {
	Store       EPStore
	Transport   YahooTransport
	CookieURL   string // answers 404 but sets the A3 cookie
	QueryURL    string // query1: chart, quote, crumb
	FallbackURL string // query2: search, second crumb host
	SoftDaily   int
	// MinInterval is the minimum gap between the starts of two requests (0 = none).
	MinInterval time.Duration
	// MaxConcurrency caps the requests in flight at once; values below 1 mean
	// DefaultYahooConcurrency. With 1 and a MinInterval the gateway sends one
	// request at a time, as it did before requests ran in parallel.
	MaxConcurrency int
	Cooldown       time.Duration
	Now            func() time.Time
	Sleep          func(context.Context, time.Duration) error
	Log            *slog.Logger

	// slots limits the requests in flight. It is rebuilt when MaxConcurrency changes.
	slotMu sync.Mutex
	slots  chan struct{}
	// startMu guards nextStart, the earliest start of the next request.
	startMu   sync.Mutex
	nextStart time.Time
	// cdMu guards cooldownUntil, set the moment a 429 arrives so that no request
	// starts after it, even while the ledger and the persisted state catch up.
	cdMu          sync.Mutex
	cooldownUntil time.Time
	// sessMu guards the cookie + crumb session. gen identifies the current
	// session; attempt is the session build in progress, which concurrent callers
	// share instead of repeating it.
	sessMu  sync.Mutex
	crumb   string
	gen     uint64
	attempt *sessionAttempt
	closed  bool
	// life bounds every session build; Close cancels it and waits for the builds.
	life     context.Context
	stop     context.CancelFunc
	attempts sync.WaitGroup
}

// sessionBuildTimeout bounds one cookie + crumb build, which runs on its own
// context so that no single caller's cancellation fails the callers sharing it.
const sessionBuildTimeout = 20 * time.Second

// sessionAttempt is one cookie + crumb build. Callers that arrive while it runs
// wait for done and share its result.
type sessionAttempt struct {
	done  chan struct{}
	crumb string
	gen   uint64
	err   error
}

// DefaultYahooConcurrency is the in-flight cap used when none is configured.
const DefaultYahooConcurrency = 10

// Concurrency returns the effective in-flight cap.
func (g *YahooGateway) Concurrency() int {
	if g.MaxConcurrency < 1 {
		return DefaultYahooConcurrency
	}
	return g.MaxConcurrency
}

// acquire waits for a free in-flight slot; the returned func frees it.
func (g *YahooGateway) acquire(ctx context.Context) (func(), error) {
	g.slotMu.Lock()
	if n := g.Concurrency(); g.slots == nil || cap(g.slots) != n {
		g.slots = make(chan struct{}, n)
	}
	slots := g.slots
	g.slotMu.Unlock()
	select {
	case slots <- struct{}{}:
		return func() { <-slots }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (g *YahooGateway) cooldown() time.Time {
	g.cdMu.Lock()
	defer g.cdMu.Unlock()
	return g.cooldownUntil
}

func (g *YahooGateway) startCooldown(until time.Time) {
	g.cdMu.Lock()
	defer g.cdMu.Unlock()
	if until.After(g.cooldownUntil) {
		g.cooldownUntil = until
	}
}

// reserveStart books the next request start at least MinInterval after the
// previous booking and returns how long to wait for it. It is called once the
// budget check has passed, right before the request is sent, so a slow budget
// query cannot compress the real starts.
func (g *YahooGateway) reserveStart() time.Duration {
	if g.MinInterval <= 0 {
		return 0
	}
	g.startMu.Lock()
	defer g.startMu.Unlock()
	now := g.Now()
	start := g.nextStart
	if start.Before(now) {
		start = now
	}
	g.nextStart = start.Add(g.MinInterval)
	return start.Sub(now)
}

func NewYahooGateway(store EPStore, t YahooTransport, softDaily int, minInterval, cooldown time.Duration) *YahooGateway {
	if softDaily <= 0 {
		softDaily = 1000
	}
	if cooldown <= 0 {
		cooldown = 15 * time.Minute
	}
	life, stop := context.WithCancel(context.Background())
	return &YahooGateway{life: life, stop: stop, Store: store, Transport: t, CookieURL: "https://fc.yahoo.com", QueryURL: "https://query1.finance.yahoo.com", FallbackURL: "https://query2.finance.yahoo.com",
		SoftDaily: softDaily, MinInterval: minInterval, MaxConcurrency: DefaultYahooConcurrency, Cooldown: cooldown, Now: time.Now, Sleep: waitContext}
}

func (g *YahooGateway) Budget(ctx context.Context) (YahooBudget, error) {
	b := YahooBudget{}
	used, err := g.Store.ProviderUsage(ctx, ProviderYahoo, g.Now().Add(-24*time.Hour))
	if err != nil {
		return b, err
	}
	b.Remaining = max(0, g.SoftDaily-used)
	v, err := g.Store.ProviderState(ctx, ProviderYahoo, "blocked_until")
	if err != nil {
		return b, err
	}
	if t, e := time.Parse(time.RFC3339Nano, v); e == nil && t.After(g.Now()) {
		b.BlockedUntil = &t
		b.Remaining = 0
	}
	if t := g.cooldown(); t.After(g.Now()) && (b.BlockedUntil == nil || t.After(*b.BlockedUntil)) {
		b.BlockedUntil = &t
		b.Remaining = 0
	}
	return b, nil
}

// crumbPattern accepts what Yahoo hands out (letters, digits and . _ - /) and
// rejects error pages and "Too Many Requests" text, which contain spaces or markup.
var crumbPattern = regexp.MustCompile(`^[A-Za-z0-9._/\-]{4,64}$`)

// get performs one counted, paced exchange. It holds an in-flight slot from the
// budget check until the response is read, so at most MaxConcurrency requests run
// at once. The daily limit is checked per request against the ledger, so with
// parallel requests it may be exceeded by at most MaxConcurrency-1 requests; that
// is accepted. A 429 starts the cool-down in memory at once, before the ledger and
// the persisted state are written, so requests that have not started are refused
// while those in flight finish.
func (g *YahooGateway) get(ctx context.Context, user, function, rawURL string) (int, []byte, error) {
	release, err := g.acquire(ctx)
	if err != nil {
		return 0, nil, err
	}
	defer release()
	if err = ctx.Err(); err != nil {
		return 0, nil, err
	}
	refuse := func(b YahooBudget) (int, []byte, error) {
		logUpstream(g.Log, slog.LevelWarn, ProviderYahoo, "request refused locally: budget exhausted or cooling down", "function", function, "blockedUntil", b.BlockedUntil)
		return 0, nil, ErrYahooLimit
	}
	b, err := g.Budget(ctx)
	if err != nil {
		return 0, nil, err
	}
	if b.Remaining <= 0 {
		return refuse(b)
	}
	if wait := g.reserveStart(); wait > 0 {
		if err = g.Sleep(ctx, wait); err != nil {
			return 0, nil, err
		}
		// A 429 may have landed while this request waited for its start.
		if g.cooldown().After(g.Now()) {
			return refuse(YahooBudget{})
		}
	}
	status, _, body, err := g.Transport.Get(ctx, rawURL)
	if err != nil {
		logUpstream(g.Log, slog.LevelError, ProviderYahoo, "transport error", "function", function, "error", cleanErr(err))
		return 0, nil, ErrUpstream
	}
	var until time.Time
	if status == http.StatusTooManyRequests {
		until = g.Now().Add(g.Cooldown)
		g.startCooldown(until)
	}
	if e := g.Store.RecordProviderRequest(ctx, ProviderYahoo, user, function, g.Now(), true); e != nil {
		return 0, nil, e
	}
	if status == http.StatusTooManyRequests {
		logUpstream(g.Log, slog.LevelWarn, ProviderYahoo, "rate limited (429); cooling down", "function", function, "until", until.Format(time.RFC3339), "body", snippet(body))
		if e := g.Store.SetProviderState(ctx, ProviderYahoo, "blocked_until", until.UTC().Format(time.RFC3339Nano)); e != nil {
			return 0, nil, e
		}
		return status, body, ErrYahooLimit
	}
	return status, body, nil
}

// session returns the current crumb ("" when there is none) and its generation.
func (g *YahooGateway) session() (string, uint64) {
	g.sessMu.Lock()
	defer g.sessMu.Unlock()
	return g.crumb, g.gen
}

// Close cancels the session build in progress, if any, and waits for it, so no
// request touches the store afterwards. Later session builds are refused.
func (g *YahooGateway) Close() {
	g.sessMu.Lock()
	g.closed = true
	g.sessMu.Unlock()
	if g.stop != nil {
		g.stop()
	}
	g.attempts.Wait()
}

// buildSession returns the current session, building one first when there is
// none. The build runs once, on its own context, and every caller waiting for it
// shares its result, success or failure; each caller stops waiting when its own
// ctx ends. A later request after a failure starts a new build.
func (g *YahooGateway) buildSession(ctx context.Context, user string) (string, uint64, error) {
	g.sessMu.Lock()
	if g.crumb != "" {
		crumb, gen := g.crumb, g.gen
		g.sessMu.Unlock()
		return crumb, gen, nil
	}
	a := g.attempt
	if a == nil {
		if g.closed {
			g.sessMu.Unlock()
			return "", 0, ErrUpstream
		}
		a = &sessionAttempt{done: make(chan struct{})}
		g.attempt = a
		g.attempts.Add(1)
		go g.runAttempt(a, user) // #nosec G118 -- one shared session build for all waiters, so it must outlive any single request; it runs on the gateway lifetime g.life, bounded by sessionBuildTimeout
	}
	g.sessMu.Unlock()
	select {
	case <-a.done:
		return a.crumb, a.gen, a.err
	case <-ctx.Done():
		return "", 0, ctx.Err()
	}
}

func (g *YahooGateway) runAttempt(a *sessionAttempt, user string) {
	defer g.attempts.Done()
	base := g.life
	if base == nil {
		base = context.Background()
	}
	ctx, cancel := context.WithTimeout(base, sessionBuildTimeout)
	defer cancel()
	a.crumb, a.err = g.refreshCrumb(ctx, user)
	if ctx.Err() != nil {
		// Cancellation (Close, or the build timeout) is authoritative: a build that
		// was cancelled never publishes a session, and its waiters see the
		// cancellation rather than whatever the interrupted requests reported.
		a.crumb, a.err = "", ctx.Err()
	}
	g.sessMu.Lock()
	if a.err == nil {
		// The generation names the published crumb: a request that saw no crumb,
		// or an older one, can never discard this one.
		g.crumb = a.crumb
		g.gen++
	}
	a.gen = g.gen
	g.attempt = nil
	g.sessMu.Unlock()
	close(a.done)
}

// dropSession discards the session of generation gen after Yahoo rejected it.
// A newer session, built meanwhile by another request, is left alone; so is a
// session published after the rejected request saw none.
func (g *YahooGateway) dropSession(gen uint64) {
	g.sessMu.Lock()
	defer g.sessMu.Unlock()
	if g.gen == gen {
		g.crumb = ""
	}
}

// refreshCrumb starts a new session: fresh cookie jar, A3 cookie from the cookie
// host (its 404 is expected), then the crumb text from query1, falling back to query2.
// Only the caller that owns the session attempt runs it.
func (g *YahooGateway) refreshCrumb(ctx context.Context, user string) (string, error) {
	if r, ok := g.Transport.(interface{ ResetCookies() }); ok {
		r.ResetCookies()
	}
	if _, _, err := g.get(ctx, user, "cookie", g.CookieURL+"/"); err != nil {
		return "", err
	}
	var lastStatus int
	for _, host := range []string{g.QueryURL, g.FallbackURL} {
		status, body, err := g.get(ctx, user, "crumb", host+"/v1/test/getcrumb")
		if err != nil {
			return "", err
		}
		lastStatus = status
		crumb := strings.TrimSpace(string(body))
		if status == http.StatusOK && crumbPattern.MatchString(crumb) {
			return crumb, nil
		}
		logUpstream(g.Log, slog.LevelWarn, ProviderYahoo, "crumb request did not yield a crumb", "host", host, "status", status, "body", snippet(body))
	}
	logUpstream(g.Log, slog.LevelError, ProviderYahoo, "could not obtain a crumb", "lastStatus", lastStatus)
	return "", ErrYahooAuth
}

// call sends a request with the session crumb. A 401/403 means the crumb or
// cookie expired: the session is rebuilt once and the request retried once.
func (g *YahooGateway) call(ctx context.Context, user, function, host, path string, q url.Values) ([]byte, error) {
	return g.send(ctx, user, function, host, path, q, true)
}

// callPublic is for endpoints that answer without a session (v8 chart): no
// cookie or crumb requests are spent up front. A crumb already held is still
// attached, and a 401/403 falls back to building a session once.
func (g *YahooGateway) callPublic(ctx context.Context, user, function, host, path string, q url.Values) ([]byte, error) {
	return g.send(ctx, user, function, host, path, q, false)
}

func (g *YahooGateway) send(ctx context.Context, user, function, host, path string, q url.Values, needCrumb bool) ([]byte, error) {
	for attempt := 0; ; attempt++ {
		crumb, gen := g.session()
		if needCrumb && crumb == "" {
			var err error
			if crumb, gen, err = g.buildSession(ctx, user); err != nil {
				return nil, err
			}
		}
		if crumb != "" {
			q.Set("crumb", crumb)
		} else {
			q.Del("crumb")
		}
		status, body, err := g.get(ctx, user, function, host+path+"?"+q.Encode())
		if err != nil {
			return body, err
		}
		switch {
		case status == http.StatusUnauthorized || status == http.StatusForbidden:
			logUpstream(g.Log, slog.LevelWarn, ProviderYahoo, "session rejected; rebuilding cookie and crumb", "function", function, "status", status, "attempt", attempt+1, "body", snippet(body))
			g.dropSession(gen)
			if attempt == 0 {
				needCrumb = true
				continue
			}
			return nil, ErrYahooAuth
		case status == http.StatusNotFound:
			return body, ErrYahooNotFound
		case status >= 400:
			logUpstream(g.Log, slog.LevelError, ProviderYahoo, "error response", "function", function, "status", status, "body", snippet(body))
			return nil, ErrUpstream
		}
		return body, nil
	}
}

// ---- parsing ----

type YahooHit struct{ Symbol, Name, Type, Exchange, Sector, Industry string }

// ParseYahooSearch keeps equities and ETFs, in Yahoo's ranking order.
func ParseYahooSearch(b []byte) ([]YahooHit, error) {
	var raw struct {
		Quotes []struct {
			Symbol    string `json:"symbol"`
			QuoteType string `json:"quoteType"`
			Longname  string `json:"longname"`
			Shortname string `json:"shortname"`
			Exchange  string `json:"exchange"`
			ExchDisp  string `json:"exchDisp"`
			Sector    string `json:"sectorDisp"`
			Industry  string `json:"industryDisp"`
		} `json:"quotes"`
	}
	if json.Unmarshal(b, &raw) != nil {
		return nil, ErrUpstream
	}
	out := []YahooHit{}
	for _, q := range raw.Quotes {
		if q.Symbol == "" || (q.QuoteType != "EQUITY" && q.QuoteType != "ETF") {
			continue
		}
		name := q.Longname
		if name == "" {
			name = strings.Join(strings.Fields(q.Shortname), " ")
		}
		exchange := q.ExchDisp
		if exchange == "" {
			exchange = q.Exchange
		}
		out = append(out, YahooHit{Symbol: q.Symbol, Name: name, Type: q.QuoteType, Exchange: exchange, Sector: q.Sector, Industry: q.Industry})
	}
	return out, nil
}

// YahooQuote is a latest price.
type YahooQuote struct {
	Symbol, Currency, Price string
	At                      time.Time
	// PrevClose and PrevDay are the close and the exchange-local date of the last
	// completed daily bar before the session of At (same scale as Price); empty when
	// the bars hold no earlier session. Closes lists every such earlier bar,
	// ascending. They come from the daily bars of the chart response, never from
	// meta.chartPreviousClose, which refers to the start of the requested range.
	PrevClose, PrevDay string
	Closes             []YahooPoint
}

// ParseYahooQuotes reads v7/finance/quote. Unknown symbols are simply absent.
func ParseYahooQuotes(b []byte) (map[string]YahooQuote, error) {
	var raw struct {
		Response struct {
			Result []struct {
				Symbol   string      `json:"symbol"`
				Currency string      `json:"currency"`
				Price    json.Number `json:"regularMarketPrice"`
				Time     json.Number `json:"regularMarketTime"`
			} `json:"result"`
			Error *struct {
				Code, Description string
			} `json:"error"`
		} `json:"quoteResponse"`
	}
	if json.Unmarshal(b, &raw) != nil {
		return nil, ErrUpstream
	}
	if raw.Response.Error != nil {
		return nil, ErrUpstream
	}
	out := map[string]YahooQuote{}
	for _, r := range raw.Response.Result {
		ts, e1 := r.Time.Int64()
		price, e2 := Scaled(r.Price.String(), 4)
		if e1 != nil || e2 != nil || ts <= 0 || len(r.Currency) < 3 || len(r.Currency) > 4 || r.Symbol == "" {
			continue
		}
		out[r.Symbol] = YahooQuote{Symbol: r.Symbol, Currency: r.Currency, Price: Fixed(price, 4), At: time.Unix(ts, 0)}
	}
	return out, nil
}

// ParseYahooLatest reads the latest regular-market price from the meta block of
// v8/finance/chart (range=5d, 1d bars). It is the same value v7/finance/quote reports,
// with the same exchange delay (real time for US listings, ~15 min for XETRA/LSE).
func ParseYahooLatest(b []byte) (YahooQuote, error) {
	q, err := parseLatest(b, 4)
	return q, err
}

// parseLatest returns the meta price at the given scale (4 for prices, 8 for FX).
func parseLatest(b []byte, scale int) (YahooQuote, error) {
	var raw struct {
		Chart struct {
			Result []struct {
				Meta struct {
					Symbol   string      `json:"symbol"`
					Currency string      `json:"currency"`
					Price    json.Number `json:"regularMarketPrice"`
					Time     json.Number `json:"regularMarketTime"`
					Timezone string      `json:"exchangeTimezoneName"`
				} `json:"meta"`
				Timestamp  []int64 `json:"timestamp"`
				Indicators struct {
					Quote []struct {
						Close []*json.Number `json:"close"`
					} `json:"quote"`
				} `json:"indicators"`
			} `json:"result"`
			Error *struct {
				Code string `json:"code"`
			} `json:"error"`
		} `json:"chart"`
	}
	if json.Unmarshal(b, &raw) != nil {
		return YahooQuote{}, ErrUpstream
	}
	if e := raw.Chart.Error; e != nil {
		if strings.EqualFold(e.Code, "Not Found") {
			return YahooQuote{}, ErrYahooNotFound
		}
		return YahooQuote{}, fmt.Errorf("%w: %s", ErrUpstream, e.Code)
	}
	if len(raw.Chart.Result) != 1 {
		return YahooQuote{}, ErrYahooNotFound
	}
	res := raw.Chart.Result[0]
	m := res.Meta
	ts, e1 := m.Time.Int64()
	price, e2 := Scaled(m.Price.String(), scale)
	if e1 != nil || e2 != nil || ts <= 0 || len(m.Currency) < 3 || len(m.Currency) > 4 || m.Symbol == "" {
		return YahooQuote{}, ErrYahooNotFound
	}
	out := YahooQuote{Symbol: m.Symbol, Currency: m.Currency, Price: Fixed(price, scale), At: time.Unix(ts, 0)}
	// Daily bars: keep the completed sessions before the session of regularMarketTime.
	// A bar is dated in the exchange's time zone; null closes (holidays) are skipped.
	if len(res.Indicators.Quote) > 0 && len(res.Indicators.Quote[0].Close) == len(res.Timestamp) {
		loc := time.UTC
		if l, err := time.LoadLocation(m.Timezone); err == nil {
			loc = l
		}
		sessionDay := out.At.In(loc).Format("2006-01-02")
		for i, t := range res.Timestamp {
			c := res.Indicators.Quote[0].Close[i]
			day := time.Unix(t, 0).In(loc).Format("2006-01-02")
			if c == nil || day >= sessionDay {
				continue
			}
			if v, err := Scaled(c.String(), scale); err == nil {
				out.Closes = append(out.Closes, YahooPoint{Day: day, Close: Fixed(v, scale)})
			}
		}
		sort.Slice(out.Closes, func(a, b int) bool { return out.Closes[a].Day < out.Closes[b].Day })
		if n := len(out.Closes); n > 0 {
			out.PrevClose, out.PrevDay = out.Closes[n-1].Close, out.Closes[n-1].Day
		}
	}
	return out, nil
}

// YahooPoint is one daily close, dated in the exchange's time zone.
type YahooPoint struct{ Day, Close string }

type YahooSeries struct {
	Symbol, Currency string
	Points           []YahooPoint // ascending, nulls removed
}

// ParseYahooChart reads v8/finance/chart with interval=1d. The unadjusted
// close is used (split-adjusted but not dividend-adjusted: what was payable).
func ParseYahooChart(b []byte) (*YahooSeries, error) {
	var raw struct {
		Chart struct {
			Result []struct {
				Meta struct {
					Symbol   string `json:"symbol"`
					Currency string `json:"currency"`
					Timezone string `json:"exchangeTimezoneName"`
				} `json:"meta"`
				Timestamp  []int64 `json:"timestamp"`
				Indicators struct {
					Quote []struct {
						Close []*json.Number `json:"close"`
					} `json:"quote"`
				} `json:"indicators"`
			} `json:"result"`
			Error *struct {
				Code        string `json:"code"`
				Description string `json:"description"`
			} `json:"error"`
		} `json:"chart"`
	}
	if json.Unmarshal(b, &raw) != nil {
		return nil, ErrUpstream
	}
	if e := raw.Chart.Error; e != nil {
		if strings.EqualFold(e.Code, "Not Found") {
			return nil, ErrYahooNotFound
		}
		return nil, fmt.Errorf("%w: %s", ErrUpstream, e.Code)
	}
	if len(raw.Chart.Result) != 1 {
		return nil, ErrYahooNotFound
	}
	r := raw.Chart.Result[0]
	s := &YahooSeries{Symbol: r.Meta.Symbol, Currency: r.Meta.Currency, Points: []YahooPoint{}}
	if len(s.Currency) < 3 || len(s.Currency) > 4 {
		return nil, ErrUpstream
	}
	loc := time.UTC
	if l, err := time.LoadLocation(r.Meta.Timezone); err == nil {
		loc = l
	}
	if len(r.Indicators.Quote) == 0 {
		return s, nil
	}
	closes := r.Indicators.Quote[0].Close
	if len(closes) != len(r.Timestamp) {
		return nil, ErrUpstream
	}
	for i, ts := range r.Timestamp {
		if closes[i] == nil {
			continue // holiday or missing bar
		}
		v, err := Scaled(closes[i].String(), 4)
		if err != nil {
			continue
		}
		s.Points = append(s.Points, YahooPoint{Day: time.Unix(ts, 0).In(loc).Format("2006-01-02"), Close: Fixed(v, 4)})
	}
	return s, nil
}

// ---- gateway operations ----

// Search finds equities and ETFs by name, ticker or ISIN, best match first.
func (g *YahooGateway) Search(ctx context.Context, user, q string, limit int) ([]YahooHit, error) {
	b, err := g.call(ctx, user, "search", g.FallbackURL, "/v1/finance/search", url.Values{"q": {q}, "quotesCount": {strconv.Itoa(limit)}, "newsCount": {"0"}, "listsCount": {"0"}})
	if err != nil {
		if errors.Is(err, ErrYahooNotFound) {
			return []YahooHit{}, nil
		}
		return nil, err
	}
	hits, err := ParseYahooSearch(b)
	if err != nil {
		logUpstream(g.Log, slog.LevelError, ProviderYahoo, "unparseable search response", "body", snippet(b))
	}
	return hits, err
}

// ResolveSymbol maps an ISIN to the Yahoo symbol of its best listing.
func (g *YahooGateway) ResolveSymbol(ctx context.Context, user, isin string) (string, error) {
	hits, err := g.Search(ctx, user, isin, 5)
	if err != nil || len(hits) == 0 {
		return "", err
	}
	return hits[0].Symbol, nil
}

// Quotes fetches the latest prices of up to YahooQuoteBatchSize symbols in one request.
func (g *YahooGateway) Quotes(ctx context.Context, user string, symbols []string) (map[string]YahooQuote, error) {
	if len(symbols) == 0 || len(symbols) > YahooQuoteBatchSize {
		return nil, fmt.Errorf("quotes need 1..%d symbols", YahooQuoteBatchSize)
	}
	logUpstream(g.Log, slog.LevelInfo, ProviderYahoo, "requesting quotes", "symbols", strings.Join(symbols, ","))
	b, err := g.call(ctx, user, "quote", g.QueryURL, "/v7/finance/quote", url.Values{"symbols": {strings.Join(symbols, ",")}})
	if err != nil {
		logUpstream(g.Log, slog.LevelError, ProviderYahoo, "quote request failed", "symbols", strings.Join(symbols, ","), "error", err.Error(), "body", snippet(b))
		return nil, err
	}
	out, err := ParseYahooQuotes(b)
	if err != nil {
		logUpstream(g.Log, slog.LevelError, ProviderYahoo, "unparseable quote response", "body", snippet(b))
		return out, err
	}
	var missing []string
	for _, s := range symbols {
		if q, ok := out[s]; ok {
			logUpstream(g.Log, slog.LevelInfo, ProviderYahoo, "quote received", "symbol", s, "price", q.Price, "currency", q.Currency, "at", q.At.UTC().Format(time.RFC3339))
		} else {
			missing = append(missing, s)
		}
	}
	if len(missing) > 0 {
		// Unknown symbols and rows without price, time or currency are dropped by the parser.
		logUpstream(g.Log, slog.LevelWarn, ProviderYahoo, "symbols missing or incomplete in quote response", "missing", strings.Join(missing, ","), "body", snippet(b))
	}
	return out, nil
}

// Latest fetches the current regular-market price of one symbol from the chart
// endpoint (1 request, no session needed). The 1d interval keeps the response
// to ~1 KB; the price lives in the meta block either way.
func (g *YahooGateway) Latest(ctx context.Context, user, symbol string) (YahooQuote, error) {
	return g.latest(ctx, user, symbol, 4)
}

func (g *YahooGateway) latest(ctx context.Context, user, symbol string, scale int) (YahooQuote, error) {
	b, err := g.callPublic(ctx, user, "latest", g.QueryURL, "/v8/finance/chart/"+url.PathEscape(symbol), url.Values{"interval": {"1d"}, "range": {"5d"}})
	if err != nil {
		logUpstream(g.Log, slog.LevelError, ProviderYahoo, "latest price request failed", "symbol", symbol, "error", err.Error(), "body", snippet(b))
		return YahooQuote{}, err
	}
	q, err := parseLatest(b, scale)
	if err != nil {
		logUpstream(g.Log, slog.LevelWarn, ProviderYahoo, "no usable latest price", "symbol", symbol, "error", err.Error(), "body", snippet(b))
		return q, err
	}
	logUpstream(g.Log, slog.LevelInfo, ProviderYahoo, "latest price received", "symbol", symbol, "price", q.Price, "currency", q.Currency, "at", q.At.UTC().Format(time.RFC3339))
	return q, nil
}

// FXSourceYahoo marks a live Yahoo rate; ECB rates have no source.
const FXSourceYahoo = "YAHOO"

// LiveFX fetches the live EUR value of one unit of currency from the Yahoo pair
// {CCY}EUR=X (1 request), in the same orientation as the stored ECB rates.
// Minor units use their major currency; ApplyFX divides by 100.
func (g *YahooGateway) LiveFX(ctx context.Context, user, currency string) (*FXRate, error) {
	ccy := MajorUnit(currency)
	if ccy == "EUR" {
		return nil, nil
	}
	if len(ccy) != 3 {
		return nil, ErrFXUnsupported
	}
	q, err := g.latest(ctx, user, ccy+"EUR=X", 8)
	if err != nil {
		return nil, err
	}
	rate, err := Scaled(q.Price, 8)
	if err != nil || q.Currency != "EUR" {
		return nil, ErrFXUnavailable
	}
	fx := &FXRate{Date: BerlinDay(q.At), Base: ccy, Quote: "EUR", Rate: rate, Source: FXSourceYahoo}
	for _, p := range q.Closes {
		if v, err := Scaled(p.Close, 8); err == nil {
			if fx.Closes == nil {
				fx.Closes = map[string]int64{}
			}
			fx.Closes[p.Day] = v
		}
	}
	return fx, nil
}

// History fetches daily closes for the inclusive day range [from, to].
func (g *YahooGateway) History(ctx context.Context, user, symbol string, from, to time.Time) (*YahooSeries, error) {
	q := url.Values{"period1": {strconv.FormatInt(from.Unix(), 10)}, "period2": {strconv.FormatInt(to.Add(24*time.Hour).Unix(), 10)}, "interval": {"1d"}, "includeAdjustedClose": {"false"}}
	days := []any{"symbol", symbol, "from", from.Format("2006-01-02"), "to", to.Format("2006-01-02")}
	logUpstream(g.Log, slog.LevelInfo, ProviderYahoo, "requesting history", days...)
	b, err := g.call(ctx, user, "chart", g.QueryURL, "/v8/finance/chart/"+url.PathEscape(symbol), q)
	if err != nil {
		logUpstream(g.Log, slog.LevelError, ProviderYahoo, "history request failed", append(days, "error", err.Error(), "body", snippet(b))...)
		return nil, err
	}
	s, err := ParseYahooChart(b)
	switch {
	case errors.Is(err, ErrYahooNotFound):
		logUpstream(g.Log, slog.LevelWarn, ProviderYahoo, "history not found", append(days, "body", snippet(b))...)
	case err != nil:
		logUpstream(g.Log, slog.LevelError, ProviderYahoo, "unparseable chart response", append(days, "error", err.Error(), "body", snippet(b))...)
	default:
		attrs := append(days, "currency", s.Currency, "points", len(s.Points))
		if n := len(s.Points); n > 0 {
			attrs = append(attrs, "first", s.Points[0].Day, "last", s.Points[n-1].Day, "lastClose", s.Points[n-1].Close)
		}
		logUpstream(g.Log, slog.LevelInfo, ProviderYahoo, "history received", attrs...)
	}
	return s, err
}

// LastCloseOnOrBefore returns the newest point whose day is <= day.
func (s *YahooSeries) LastCloseOnOrBefore(day string) (YahooPoint, bool) {
	var best YahooPoint
	found := false
	for _, p := range s.Points {
		if p.Day <= day && (!found || p.Day >= best.Day) {
			best, found = p, true
		}
	}
	return best, found
}

// MockYahoo answers from the recorded fixtures and emulates the crumb rules:
// the quote endpoint is Unauthorized without the mock crumb.
type MockYahoo struct{}

const mockCrumb = "mockcrumb1"

func (MockYahoo) Get(ctx context.Context, rawURL string) (int, http.Header, []byte, error) {
	read := func(name string) []byte {
		b, err := fixtures.ReadFile("testdata/marketdata/yahoo/" + name + ".json")
		if err != nil {
			panic(err)
		}
		return b
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return 0, nil, nil, err
	}
	h := http.Header{}
	q := u.Query()
	switch {
	case u.Path == "/" || u.Path == "":
		return 404, h, []byte("not found"), nil
	case u.Path == "/v1/test/getcrumb":
		return 200, h, []byte(mockCrumb), nil
	case u.Path == "/v1/finance/search":
		switch strings.ToUpper(q.Get("q")) {
		case "IE00B8GKDB10":
			return 200, h, read("search-isin-etf"), nil
		case "DE0007164600", "SAP", "SAP SE":
			return 200, h, read("search-isin-stock"), nil
		case "VANGUARD HIGH DIVIDEND", "VHYD":
			return 200, h, read("search-isin-etf"), nil
		case "DE000A0F5UH1":
			return 200, h, read("search-isin-ispa"), nil
		case "IE00B4L5Y983":
			return 200, h, read("search-isin-iwda"), nil
		}
		return 200, h, read("search-empty"), nil
	case u.Path == "/v7/finance/quote":
		if q.Get("crumb") != mockCrumb {
			return 401, h, []byte(`{"finance":{"result":null,"error":{"code":"Unauthorized"}}}`), nil
		}
		var page struct {
			Response struct {
				Result []json.RawMessage `json:"result"`
			} `json:"quoteResponse"`
		}
		if json.Unmarshal(read("quote-multi"), &page) != nil {
			return 0, nil, nil, ErrUpstream
		}
		want := map[string]bool{}
		for _, s := range strings.Split(q.Get("symbols"), ",") {
			want[s] = true
		}
		keep := []json.RawMessage{}
		for _, raw := range page.Response.Result {
			var r struct {
				Symbol string `json:"symbol"`
			}
			_ = json.Unmarshal(raw, &r)
			if want[r.Symbol] {
				keep = append(keep, raw)
			}
		}
		b, _ := json.Marshal(map[string]any{"quoteResponse": map[string]any{"result": keep, "error": nil}})
		return 200, h, b, nil
	case strings.HasPrefix(u.Path, "/v8/finance/chart/") && q.Get("range") != "":
		// Latest prices (range=5d) need no crumb; only the meta block is read,
		// so the recorded series fixtures serve as well. FX pairs were recorded
		// live on 2026-11-10 with interval=1d&range=1d, then given daily bars of the
		// preceding days so the dated previous-close path is exercised.
		switch strings.TrimPrefix(u.Path, "/v8/finance/chart/") {
		case "SAP.DE":
			return 200, h, read("chart-sap"), nil
		case "VHYD.L":
			return 200, h, read("chart-vhyd"), nil
		case "ULVR.L":
			return 200, h, read("chart-div-ulvr"), nil
		case "AAPL":
			return 200, h, read("chart-div-aapl"), nil
		case "ISPA.DE":
			return 200, h, read("chart-div-ispa"), nil
		case "IWDA.L":
			return 200, h, read("chart-div-iwda"), nil
		case "USDEUR=X":
			return 200, h, read("chart-fx-usdeur"), nil
		case "GBPEUR=X":
			return 200, h, read("chart-fx-gbpeur"), nil
		}
		return 404, h, read("chart-not-found"), nil
	case strings.HasPrefix(u.Path, "/v8/finance/chart/") && q.Get("events") == "div":
		// Recorded 2023-01-01..2026-11-07 with events=div, trimmed to the bars
		// around each ex-date and the last 10 bars (see docs/yahoo-notes.md).
		switch strings.TrimPrefix(u.Path, "/v8/finance/chart/") {
		case "ISPA.DE":
			return 200, h, read("chart-div-ispa"), nil
		case "VHYD.L":
			return 200, h, read("chart-div-vhyd"), nil
		case "AAPL":
			return 200, h, read("chart-div-aapl"), nil
		case "ULVR.L":
			return 200, h, read("chart-div-ulvr"), nil
		case "SAP.DE":
			return 200, h, read("chart-div-sap"), nil
		case "IWDA.L":
			return 200, h, read("chart-div-iwda"), nil
		}
		return 404, h, read("chart-not-found"), nil
	case strings.HasPrefix(u.Path, "/v8/finance/chart/"):
		symbol := strings.TrimPrefix(u.Path, "/v8/finance/chart/")
		p1, _ := strconv.ParseInt(q.Get("period1"), 10, 64)
		p2, _ := strconv.ParseInt(q.Get("period2"), 10, 64)
		if p2-p1 > mockLongHistoryDays*86400 {
			// A long history (the Monte Carlo estimates): a generated series, as the
			// recorded fixtures hold only ten bars.
			if b, ok := mockLongHistory(symbol, time.Unix(p1, 0).UTC(), time.Unix(p2, 0).UTC()); ok {
				return 200, h, b, nil
			}
		}
		switch symbol {
		case "SAP.DE":
			return 200, h, read("chart-sap"), nil
		case "VHYD.L":
			return 200, h, read("chart-vhyd"), nil
		}
		return 404, h, read("chart-not-found"), nil
	}
	return 404, h, []byte("not found"), nil
}

// pickNoise are words that do not identify a fund or company.
var pickNoise = map[string]bool{"ucits": true, "etf": true, "acc": true, "accumulating": true, "dist": true, "distributing": true, "inc": true, "corp": true, "plc": true, "se": true, "ag": true, "sa": true, "nv": true, "ltd": true, "the": true, "usd": true, "eur": true, "gbp": true, "chf": true, "class": true, "shs": true, "fund": true, "funds": true, "dr": true, "de": true, "ie": true}

func nameTokens(s string) map[string]bool {
	out := map[string]bool{}
	for _, w := range strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return (r < 'a' || r > 'z') && (r < '0' || r > '9') }) {
		if !pickNoise[w] {
			out[w] = true
		}
	}
	return out
}

// PickISIN chooses the ISIN of a Eulerpool search result list for an instrument
// known by name and type, or "" when the match is not clear. A match needs at
// least 80% overlap of the identifying words (both ways) and must beat the
// runner-up by a clear margin, so lookalike funds are never mixed up.
func PickISIN(hits []EPHit, name, typ string) string {
	want := nameTokens(name)
	if len(want) == 0 {
		return ""
	}
	type scored struct {
		isin  string
		score float64
	}
	var all []scored
	for _, h := range hits {
		if h.Type != typ {
			continue
		}
		got := nameTokens(h.Name)
		inter := 0
		for w := range want {
			if got[w] {
				inter++
			}
		}
		union := len(want) + len(got) - inter
		if union == 0 {
			continue
		}
		all = append(all, scored{h.ISIN, float64(inter) / float64(union)})
	}
	best, second := scored{}, 0.0
	for _, s := range all {
		switch {
		case s.score > best.score:
			second, best = best.score, s
		case s.score > second:
			second = s.score
		}
	}
	if best.score >= 0.8 && best.score-second >= 0.15 {
		return best.isin
	}
	return ""
}
