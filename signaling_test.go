package main

import (
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestSignalFormats(t *testing.T) {
	for _, signal := range []map[string]any{
		{"candidate": "", "sdpMid": "0"},
		{"candidate": "candidate:1", "usernameFragment": "ice"},
		{"type": "offer", "sdp": "v=0"},
		{"type": "answer", "sdp": ""},
	} {
		if !reflect.DeepEqual(validSignal(signal), signal) {
			t.Errorf("modified signal %#v", signal)
		}
	}
	limit := strings.Repeat("😀", 128) // 256 JavaScript UTF-16 units
	if got := validSignal(map[string]any{"type": "restart-ice", "ufrag": limit, "extra": 1}); !reflect.DeepEqual(got, map[string]any{"type": "restart-ice", "ufrag": limit}) {
		t.Errorf("invalid restart-ice payload %#v", got)
	}
	for _, signal := range []map[string]any{
		nil, {"type": "answer"}, {"type": "offer", "sdp": false}, {"candidate": nil},
		{"type": "restart-ice", "ufrag": limit + "a"}, {"type": "restart-ice", "ufrag": 1},
		{"type": "restart-ice", "ufrag": " \uFEFF\n", "candidate": ""},
	} {
		if validSignal(signal) != nil {
			t.Errorf("accepted invalid signal %#v", signal)
		}
	}
}

func TestRoomChangesAndSnapshots(t *testing.T) {
	d := &roomDirectory{rooms: make(map[string]*signalRoom)}
	var events []string
	member := func(id string) *roomMember {
		return &roomMember{id: id, directory: d, emit: func(event string, _ any) {
			events = append(events, id+" "+event)
		}}
	}
	a, b, c := member("alice"), member("bob"), member("carol")
	a.join(" \uFEFFgroup ", nil)
	a.updateStatus(map[string]any{"roomId": "group", "isSharing": true})
	b.join("group", nil)
	c.join("group", func(result any) {
		if !reflect.DeepEqual(result, joinReply{[]peerInfo{{a.id, true}, {b.id, false}}}) {
			t.Errorf("unexpected snapshot %#v", result)
		}
		events = append(events, "carol ack")
	})
	a.join("group", nil) // idempotent
	a.join(b.id, nil)    // a room may be named after a private socket
	a.signal(map[string]any{"to": b.id, "signal": map[string]any{"candidate": ""}})
	wantEvents := []string{"alice user-connected", "carol ack", "alice user-connected", "bob user-connected", "bob user-disconnected", "carol user-disconnected"}
	if !reflect.DeepEqual(events, wantEvents) {
		t.Errorf("got %v, want %v", events, wantEvents)
	}
	b.join(b.id, func(result any) {
		if !reflect.DeepEqual(result, joinReply{[]peerInfo{{a.id, false}}}) {
			t.Errorf("stale sharing status %#v", result)
		}
	})
	for _, p := range []*roomMember{a, b, c} {
		p.disconnect()
		p.disconnect()
		p.join("late", nil)
	}
	if len(d.rooms) != 0 {
		t.Fatal("empty rooms survived disconnect")
	}
}

func TestForwardSignalPayload(t *testing.T) {
	d := &roomDirectory{rooms: make(map[string]*signalRoom)}
	sender := &roomMember{id: "sender", directory: d, emit: func(string, any) {}}
	var delivered any
	viewer := &roomMember{id: "viewer", directory: d, emit: func(_ string, payload any) { delivered = payload }}
	sender.join("room", nil)
	viewer.join("room", nil)
	signal := map[string]any{"type": "answer", "sdp": "v=0", "custom": "value"}
	data := map[string]any{"from": "ignored", "to": viewer.id, "signal": signal}
	sender.signal(data)
	if !reflect.DeepEqual(delivered, signalEvent{sender.id, signal}) {
		t.Errorf("incorrect SDP envelope %#v", delivered)
	}
	signal["custom"] = []byte{1, 2, 3}
	sender.signal(data)
	if !reflect.DeepEqual(delivered, map[string]any{"from": sender.id, "signal": signal}) {
		t.Errorf("incorrect binary envelope %#v", delivered)
	}
}

func TestConcurrentRoomChangesAndDisconnect(t *testing.T) {
	d := &roomDirectory{rooms: make(map[string]*signalRoom)}
	var tasks sync.WaitGroup
	peers := make([]*roomMember, 16)
	for i := range peers {
		peers[i] = &roomMember{id: strconv.Itoa(i), directory: d, emit: func(string, any) {}}
		peers[i].join("initial", nil)
	}
	for i, p := range peers {
		target := peers[(i+1)%len(peers)]
		tasks.Go(func() {
			for j := range 25 {
				room := strconv.Itoa(j % 3)
				p.join(room, nil)
				p.updateStatus(map[string]any{"roomId": room, "isSharing": true})
			}
			p.disconnect()
		})
		tasks.Go(func() {
			for range 50 {
				p.signal(map[string]any{"to": target.id, "signal": map[string]any{"candidate": ""}})
			}
			target.disconnect()
		})
	}
	tasks.Wait()
	if len(d.rooms) != 0 {
		t.Fatalf("room directory retained %d rooms", len(d.rooms))
	}
}

// Measure validation and room routing alone; Socket.IO encoding and network
// delivery are outside this benchmark.
func BenchmarkRoomSignalRouting(b *testing.B) {
	d := &roomDirectory{rooms: make(map[string]*signalRoom)}
	const count = 32
	peers := make([]*roomMember, count)
	events := make([]map[string]any, count)
	for i := range count {
		peers[i] = &roomMember{id: strconv.Itoa(i), directory: d, emit: func(string, any) {}}
		peers[i].join("meeting", nil)
		events[i] = map[string]any{"to": strconv.Itoa((i + 1) % count), "signal": map[string]any{"candidate": "candidate:1 1 UDP 100 192.0.2.1 10000 typ host", "sdpMid": "0"}}
	}
	var workers atomic.Uint64
	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		i := workers.Add(1) % count
		for pb.Next() {
			peers[i].signal(events[i])
		}
	})
}
