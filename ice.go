package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const ipv6ProbeHost = "stun.cloudflare.com"

type iceServer struct {
	URLs string `json:"urls"`
}

var stunURI = regexp.MustCompile(`^(?i:stun):(?:\[([[:xdigit:]:.]+(?:%[A-Za-z0-9.:-]+)?)\]|[A-Za-z0-9.-]+)(?::([0-9]{1,5}))?$`)

func parseSTUNURLs(value string) ([]iceServer, error) {
	servers := []iceServer{}
	seen := make(map[string]bool)
	invalid := errors.New("invalid STUN_URLS entry: use stun:host:port or stun:[IPv6]:port")
	for _, entry := range strings.Split(value, ",") {
		url := trimClientSpace(entry)
		if url == "" || seen[url] {
			continue
		}
		match := stunURI.FindStringSubmatch(url)
		if match == nil {
			return nil, invalid
		}
		if match[1] != "" {
			addr, err := netip.ParseAddr(match[1])
			if err != nil || !addr.Is6() {
				return nil, invalid
			}
		}
		if match[2] != "" {
			port, err := strconv.ParseUint(match[2], 10, 16)
			if err != nil || port == 0 {
				return nil, invalid
			}
		}
		seen[url] = true
		servers = append(servers, iceServer{url})
	}
	return servers, nil
}

type iceCache struct {
	lookup    func(context.Context, string) aaaaRecord
	mu        sync.Mutex
	current   *iceSnapshot
	expiresAt time.Time
}

type aaaaRecord struct {
	addr netip.Addr
	ttl  time.Duration
}

type iceSnapshot struct {
	ready   chan struct{}
	servers []iceServer
}

func (cache *iceCache) get() []iceServer {
	cache.mu.Lock()
	if current := cache.current; current != nil && (cache.expiresAt.IsZero() || time.Now().Before(cache.expiresAt)) {
		cache.mu.Unlock()
		<-current.ready
		return current.servers
	}
	current := &iceSnapshot{ready: make(chan struct{})}
	cache.current = current
	cache.expiresAt = time.Time{} // Concurrent requests wait for this refresh.
	cache.mu.Unlock()

	servers := []iceServer{
		{"stun:" + ipv6ProbeHost + ":3478"},
		{"stun:stun.l.google.com:19302"},
		{"stun:stun.aliyun.com:3478"},
	}
	// This lookup is shared by concurrent requests, each of which can disconnect.
	ctx, cancel := context.WithTimeout(context.Background(), 750*time.Millisecond)
	defer cancel()
	record := cache.lookup(ctx, ipv6ProbeHost)
	ttl := 30 * time.Second
	if record.addr.Is6() {
		servers = append(servers, iceServer{"stun:" + net.JoinHostPort(record.addr.String(), "3478")})
		ttl = min(record.ttl, time.Hour)
	}
	cache.mu.Lock()
	current.servers = servers
	cache.expiresAt = time.Now().Add(ttl)
	close(current.ready)
	cache.mu.Unlock()
	return servers
}

func newICEHandler() (http.Handler, error) {
	cache := &iceCache{lookup: lookupAAAA}
	get := cache.get
	if value, configured := os.LookupEnv("STUN_URLS"); configured {
		servers, err := parseSTUNURLs(value)
		if err != nil {
			return nil, err
		}
		get = func() []iceServer { return servers }
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet {
			json.NewEncoder(w).Encode(struct {
				Servers []iceServer `json:"iceServers"`
			}{get()})
		}
	}), nil
}
