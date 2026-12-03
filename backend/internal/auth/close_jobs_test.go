package auth

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	"holdings/backend/internal/marketdata"
)

// closeProbe is a provider call that never answers until its context ends. It
// reports when the first call arrives and, through cancelled, when a call ended by
// cancellation, which is how the tests tell a Close-driven stop from a timeout or a
// normal end. The gateways may return to the runner before the transport goroutine
// has seen the cancellation, so tests wait on the channel instead of reading a flag.
type closeProbe struct {
	started   chan struct{}
	cancelled chan struct{}
	once      sync.Once
}

func newCloseProbe() *closeProbe {
	return &closeProbe{started: make(chan struct{}, 1), cancelled: make(chan struct{})}
}

func (p *closeProbe) hold(ctx context.Context) error {
	select {
	case p.started <- struct{}{}:
	default:
	}
	<-ctx.Done()
	p.once.Do(func() { close(p.cancelled) })
	return ctx.Err()
}

type closeProbeEP struct{ *closeProbe }

func (p closeProbeEP) Do(ctx context.Context, _, _ string, _ []byte) (int, http.Header, []byte, error) {
	return 0, nil, nil, p.hold(ctx)
}

// assertCloseStopsJob waits for the probe to be hit, closes the handler and checks
// that Close returned long before the runner's own timeout, that the provider call
// saw its context cancelled, and that the job ended DONE with no item left PENDING.
func assertCloseStopsJob(t *testing.T, h *Handler, key string, p *closeProbe) {
	t.Helper()
	select {
	case <-p.started:
	case <-time.After(5 * time.Second):
		t.Fatal("the job never reached the provider")
	}
	closed := make(chan struct{})
	go func() { h.Close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("Handler.Close did not return: the running price job is not stopped by Close")
	}
	select {
	case <-p.cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("the provider call was not cancelled by Close")
	}
	h.jobs.mu.Lock()
	defer h.jobs.mu.Unlock()
	job := h.jobs.entries[key]
	if job == nil {
		t.Fatal("job is gone")
	}
	if job.Status != "DONE" {
		t.Fatalf("job status after Close = %q, want DONE", job.Status)
	}
	for i, it := range job.Items {
		if it.Status == "PENDING" || it.Status == "" {
			t.Fatalf("item %d left %q after Close", i, it.Status)
		}
	}
}

func TestCloseStopsARunningEulerpoolPriceJob(t *testing.T) {
	h, handler, cookies, _, _ := epSetup(t)
	probe := newCloseProbe()
	h.ep.Transport = closeProbeEP{probe}
	ctx := context.Background()
	p, err := h.store.SavePortfolio(ctx, pollUser, 0, "EP")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = h.store.AddItems(ctx, pollUser, p.ID, []int64{1, 7}); err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf(`{"date":%q,"instrumentIds":[1,7]}`, marketdata.BerlinDay(time.Now()))
	key := startPriceJob(t, handler, fmt.Sprintf("/api/portfolios/%d", p.ID), body, cookies)
	assertCloseStopsJob(t, h, key, probe)
}

func TestCloseStopsARunningAlphaVantagePriceJob(t *testing.T) {
	h, handler := auditHandler(t, ":memory:")
	cookies := auditLogin(t, h, handler)
	ctx := context.Background()
	h.av.Limits.Minute = 1000000
	h.av.Limits.User = 10
	probe := newCloseProbe()
	h.av.Transport = avTestTransport(func(c context.Context, _, _ string) ([]byte, error) { return nil, probe.hold(c) })
	p, err := h.store.SavePortfolio(ctx, pollUser, 0, "AV")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = h.store.AddItems(ctx, pollUser, p.ID, []int64{1}); err != nil {
		t.Fatal(err)
	}
	if err = h.store.LinkSymbol(ctx, pollUser, 1, "S1", "EUR", ""); err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf(`{"date":%q,"instrumentIds":[1]}`, marketdata.BerlinDay(time.Now()))
	key := startPriceJob(t, handler, fmt.Sprintf("/api/portfolios/%d", p.ID), body, cookies)
	assertCloseStopsJob(t, h, key, probe)
}
