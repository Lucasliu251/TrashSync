package main

import (
	"slices"
	"strings"
	"sync"
	"unicode"
	"unicode/utf16"

	"github.com/zishang520/socket.io/parsers/socket/v3/parser"
	"github.com/zishang520/socket.io/servers/socket/v3"
)

type roomDirectory struct {
	mu    sync.Mutex
	rooms map[string]*signalRoom
}

type signalRoom struct {
	name string
	refs int // protected by roomDirectory.mu, includes joins in progress

	mu      sync.RWMutex
	members map[string]*roomMember
	ordered []*roomMember // the peer snapshot follows join order
}

func (d *roomDirectory) acquire(name string) *signalRoom {
	d.mu.Lock()
	defer d.mu.Unlock()
	room := d.rooms[name]
	if room == nil {
		room = &signalRoom{name: name, members: make(map[string]*roomMember)}
		d.rooms[name] = room
	}
	room.refs++
	return room
}

func (d *roomDirectory) release(room *signalRoom) {
	d.mu.Lock()
	defer d.mu.Unlock()
	room.refs--
	if room.refs == 0 {
		delete(d.rooms, room.name)
	}
}

type roomMember struct {
	id        string
	directory *roomDirectory
	emit      func(string, any) // encodes and submits to the transport's write queue

	mu     sync.Mutex // serializes this member's events with transport close
	room   *signalRoom
	closed bool

	sharing bool // protected by the current room's mutex
}

type peerInfo struct {
	ID        string `json:"id"`
	IsSharing bool   `json:"isSharing"`
}

type joinReply struct {
	Peers []peerInfo `json:"peers"`
}

type statusEvent struct {
	UserID    string `json:"userId"`
	IsSharing bool   `json:"isSharing"`
}

type signalEvent struct {
	From   string         `json:"from"`
	Signal map[string]any `json:"signal"`
}

// Match JavaScript String.prototype.trim for room names and restart tokens.
func trimClientSpace(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		return r == '\uFEFF' || (r != '\u0085' && unicode.IsSpace(r))
	})
}

func (p *roomMember) join(name string, reply func(any)) {
	name = trimClientSpace(name)
	if name == "" {
		if reply != nil {
			reply(map[string]any{"error": "Invalid room"})
		}
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	changed := p.room == nil || p.room.name != name
	if changed {
		p.leave()
		p.room = p.directory.acquire(name)
	}
	room := p.room
	room.mu.Lock()
	defer room.mu.Unlock()
	if changed {
		p.sharing = false
		room.members[p.id] = p
		room.ordered = append(room.ordered, p)
	}
	if reply != nil {
		peers := make([]peerInfo, 0, len(room.members)-1)
		for _, other := range room.ordered {
			if other != p {
				peers = append(peers, peerInfo{other.id, other.sharing})
			}
		}
		reply(joinReply{peers})
	}
	if changed {
		room.broadcast(p, "user-connected", p.id)
	}
}

// Caller holds p.mu. Remove the old membership before releasing the room.
func (p *roomMember) leave() {
	room := p.room
	if room == nil {
		return
	}
	room.mu.Lock()
	delete(room.members, p.id)
	index := slices.Index(room.ordered, p)
	room.ordered = slices.Delete(room.ordered, index, index+1)
	room.broadcast(p, "user-disconnected", p.id)
	room.mu.Unlock()
	p.room = nil
	p.directory.release(room)
}

func (p *roomMember) disconnect() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	p.leave()
}

// Caller holds the room lock until Socket.IO submits the event to each
// transport. A room switch therefore cannot overtake an old room's events.
func (room *signalRoom) broadcast(sender *roomMember, event string, payload any) {
	for _, other := range room.ordered {
		if other != sender {
			other.emit(event, payload)
		}
	}
}

func (p *roomMember) updateStatus(data map[string]any) {
	name, nameOK := data["roomId"].(string)
	sharing, sharingOK := data["isSharing"].(bool)
	if !nameOK || !sharingOK {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	room := p.room
	if room == nil || room.name != name {
		return
	}
	room.mu.Lock()
	defer room.mu.Unlock()
	p.sharing = sharing
	room.broadcast(p, "user-status-updated", statusEvent{p.id, sharing})
}

func validSignal(signal map[string]any) map[string]any {
	kind, _ := signal["type"].(string)
	if kind == "restart-ice" {
		ufrag, ok := signal["ufrag"].(string)
		if !ok || trimClientSpace(ufrag) == "" {
			return nil
		}
		units := 0
		for _, r := range ufrag {
			units += utf16.RuneLen(r)
			if units > 256 {
				return nil
			}
		}
		return map[string]any{"type": kind, "ufrag": ufrag}
	}
	_, candidate := signal["candidate"].(string)
	_, sdp := signal["sdp"].(string)
	if candidate || ((kind == "offer" || kind == "answer") && sdp) {
		return signal
	}
	return nil
}

func (p *roomMember) signal(data map[string]any) {
	to, _ := data["to"].(string)
	if to == "" || to == p.id {
		return
	}
	payload, _ := data["signal"].(map[string]any)
	signal := validSignal(payload)
	if signal == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	room := p.room
	if room == nil {
		return
	}
	room.mu.RLock()
	defer room.mu.RUnlock()
	if recipient := room.members[to]; recipient != nil {
		// Socket.IO scans maps for binary attachments. Plain WebRTC signals can
		// use a typed envelope and skip the encoder's recursive map copies.
		if parser.HasBinary(signal) {
			recipient.emit("signal", map[string]any{"from": p.id, "signal": signal})
		} else {
			recipient.emit("signal", signalEvent{p.id, signal})
		}
	}
}

func registerSignaling(io *socket.Server) {
	directory := &roomDirectory{rooms: make(map[string]*signalRoom)}
	io.On("connection", func(args ...any) {
		client := args[0].(*socket.Socket)
		member := &roomMember{
			id: string(client.Id()), directory: directory,
			emit: func(event string, value any) {
				_ = client.Emit(event, value)
			},
		}
		client.On("disconnecting", func(...any) {
			// A transport drain can close the connection during an Engine.IO
			// write. Release its locks before taking a room lock for cleanup.
			// Socket.IO drains already submitted tasks when closing its FIFO.
			client.Enqueue(member.disconnect)
		})
		// Consume application events in the incoming packet's FIFO slot. This
		// avoids a second dispatch and preserves the order of a polling batch
		// that contains both application events and a namespace disconnect.
		client.Use(func(event []any, next func(error)) {
			if !client.Connected() {
				return
			}
			if len(event) < 2 {
				next(nil)
				return
			}
			switch event[0] {
			case "join-room":
				name, _ := event[1].(string)
				var reply func(any)
				if ack, ok := event[len(event)-1].(socket.Ack); ok {
					reply = func(value any) { ack([]any{value}, nil) }
				}
				member.join(name, reply)
			case "signal":
				data, _ := event[1].(map[string]any)
				member.signal(data)
			case "update-status":
				data, _ := event[1].(map[string]any)
				member.updateStatus(data)
			default:
				next(nil)
			}
		})
	})
}
