package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"reflect"
	"sync"
	"testing"
	"time"
)

func TestICEHandlerCustomSTUN(t *testing.T) {
	for _, tc := range []struct {
		value string
		want  []iceServer
	}{
		{"", []iceServer{}},
		{"\uFEFFstun:v6.example.org\uFEFF", []iceServer{{"stun:v6.example.org"}}},
		{"stun:[2001:db8::8]:3478, stun:v6.example.org, stun:v6.example.org", []iceServer{{"stun:[2001:db8::8]:3478"}, {"stun:v6.example.org"}}},
	} {
		t.Setenv("STUN_URLS", tc.value)
		handler, err := newICEHandler()
		if err != nil {
			t.Fatal(err)
		}
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/ice", nil))
		var body struct {
			Servers []iceServer `json:"iceServers"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != "no-store" || !reflect.DeepEqual(body.Servers, tc.want) {
			t.Errorf("for %q received %d %v %s", tc.value, response.Code, response.Header(), response.Body)
		}
	}
	for _, invalid := range []string{"turn:relay", "stun:[:::]", "stun:host:65536", "stun:host:0", "stun:2001:db8::8", "stun:[fe80::1%eth 0]"} {
		t.Setenv("STUN_URLS", invalid)
		if _, err := newICEHandler(); err == nil {
			t.Errorf("accepted %q", invalid)
		}
	}
}

func TestICECache(t *testing.T) {
	addr := netip.MustParseAddr("2001:db8::17")
	for _, tc := range []struct {
		name   string
		record aaaaRecord
		ttl    time.Duration
	}{
		{"positive", aaaaRecord{addr, 2 * time.Minute}, 2 * time.Minute},
		{"upper bound", aaaaRecord{addr, 2 * time.Hour}, time.Hour},
		{"empty answer", aaaaRecord{}, 30 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			cache := &iceCache{lookup: func(ctx context.Context, host string) aaaaRecord {
				calls++
				deadline, ok := ctx.Deadline()
				if !ok || time.Until(deadline) > 750*time.Millisecond || host != ipv6ProbeHost {
					t.Errorf("unexpected DNS lookup %q, deadline %v", host, deadline)
				}
				return tc.record
			}}
			want := []iceServer{{"stun:stun.cloudflare.com:3478"}, {"stun:stun.l.google.com:19302"}, {"stun:stun.aliyun.com:3478"}}
			if tc.record.addr.Is6() {
				want = append(want, iceServer{"stun:[2001:db8::17]:3478"})
			}
			start := time.Now()
			var clients sync.WaitGroup
			for i := 0; i < 8; i++ {
				clients.Add(1)
				go func() {
					defer clients.Done()
					if got := cache.get(); !reflect.DeepEqual(got, want) {
						t.Errorf("got %v, want %v", got, want)
					}
				}()
			}
			clients.Wait()
			if calls != 1 || cache.expiresAt.Before(start.Add(tc.ttl)) || cache.expiresAt.After(time.Now().Add(tc.ttl)) {
				t.Errorf("%d lookups, expires at %v, expected TTL %v", calls, cache.expiresAt, tc.ttl)
			}
			cache.expiresAt = start
			cache.get()
			if calls != 2 {
				t.Error("expired record was not refreshed")
			}
		})
	}
}
