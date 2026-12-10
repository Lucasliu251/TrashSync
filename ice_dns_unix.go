//go:build !windows

package main

import (
	"context"
	"net"
	"net/netip"
	"time"

	"github.com/miekg/dns"
)

func lookupAAAA(ctx context.Context, host string) aaaaRecord {
	config, err := dns.ClientConfigFromFile("/etc/resolv.conf")
	if err != nil {
		return aaaaRecord{}
	}
	query := new(dns.Msg)
	query.SetQuestion(dns.Fqdn(host), dns.TypeAAAA)
	deadline, _ := ctx.Deadline()
	for i, server := range config.Servers {
		// Leave time for fallback resolvers when the first is unreachable.
		attempt, cancel := context.WithTimeout(ctx, time.Until(deadline)/time.Duration(len(config.Servers)-i))
		address := net.JoinHostPort(server, config.Port)
		reply, _, err := (&dns.Client{Net: "udp"}).ExchangeContext(attempt, query, address)
		if err == nil && reply.Truncated {
			reply, _, err = (&dns.Client{Net: "tcp"}).ExchangeContext(attempt, query, address)
		}
		cancel()
		if err != nil || reply.Rcode != dns.RcodeSuccess {
			continue
		}
		for _, rr := range reply.Answer {
			if aaaa, ok := rr.(*dns.AAAA); ok {
				if addr, ok := netip.AddrFromSlice(aaaa.AAAA); ok && addr.Is6() {
					return aaaaRecord{addr, time.Duration(aaaa.Hdr.Ttl) * time.Second}
				}
			}
		}
		return aaaaRecord{}
	}
	return aaaaRecord{}
}
