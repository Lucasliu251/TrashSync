package main

import (
	"context"
	"net/netip"
	"syscall"
	"time"
)

func lookupAAAA(ctx context.Context, host string) aaaaRecord {
	result := make(chan aaaaRecord, 1)
	go func() {
		var first *syscall.DNSRecord
		var record aaaaRecord
		if err := syscall.DnsQuery(host, syscall.DNS_TYPE_AAAA, 0, nil, &first, nil); err == nil {
			defer syscall.DnsRecordListFree(first, 1)
			for rr := first; rr != nil; rr = rr.Next {
				if rr.Type == syscall.DNS_TYPE_AAAA && rr.Dw&3 == syscall.DnsSectionAnswer && rr.Length == 16 {
					record = aaaaRecord{netip.AddrFrom16([16]byte(rr.Data[:16])), time.Duration(rr.Ttl) * time.Second}
					break
				}
			}
		}
		result <- record
	}()
	select {
	case record := <-result:
		return record
	case <-ctx.Done():
		return aaaaRecord{}
	}
}
