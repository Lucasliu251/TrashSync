const express = require('express');
const http = require('node:http');
const net = require('node:net');
const dns = require('node:dns/promises');
const path = require('node:path');
const { Server } = require('socket.io');

const IPV6_PROBE_HOST = 'stun.cloudflare.com';
const DEFAULT_STUN = [
    'stun:' + IPV6_PROBE_HOST + ':3478',
    'stun:stun.l.google.com:19302',
    'stun:stun.aliyun.com:3478'
];

function parseStunUrls(value) {
    const urls = [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))];
    for (const url of urls) {
        const match = /^stun:(?:\[([^\]]+)\]|([a-z\d.-]+))(?::(\d{1,5}))?$/i.exec(url);
        if (!match || (match[1] && !net.isIPv6(match[1])) ||
            (match[3] && (+match[3] < 1 || +match[3] > 65535))) {
            throw new Error('Invalid STUN_URLS entry. Use stun:host:port or stun:[IPv6]:port.');
        }
    }
    return urls.map(url => ({ urls: url }));
}

function createIceConfig(configuredUrls, resolve6) {
    if (configuredUrls !== undefined) {
        const iceServers = parseStunUrls(configuredUrls);
        return () => ({ iceServers });
    }

    if (!resolve6) {
        const resolver = new dns.Resolver({ timeout: 600, tries: 1 });
        resolve6 = resolver.resolve6.bind(resolver);
    }
    const defaults = DEFAULT_STUN.map(url => ({ urls: url }));
    let iceServers = defaults;
    let expiresAt = 0;
    let pending;

    // Some browsers resolve a mixed A/AAAA hostname to IPv4 only. Include an
    // IPv6 literal when available, without delaying all ICE for a slow resolver.
    async function refresh() {
        let timer;
        try {
            const timeout = new Promise(resolve => { timer = setTimeout(resolve, 750, []); });
            const records = await Promise.race([resolve6(IPV6_PROBE_HOST, { ttl: true }), timeout]);
            const record = records.find(item => net.isIPv6(item.address));
            if (record) {
                iceServers = [...defaults, { urls: 'stun:[' + record.address + ']:3478' }];
                expiresAt = Date.now() + 1000 * Math.min(record.ttl, 3600);
                return;
            }
        } catch {
            // IPv4-only deployments can still use host candidates and DNS names.
        } finally {
            clearTimeout(timer);
        }
        iceServers = defaults;
        expiresAt = Date.now() + 30000;
    }

    return async () => {
        if (Date.now() >= expiresAt) {
            pending ??= refresh().finally(() => { pending = undefined; });
            await pending;
        }
        return { iceServers };
    };
}

function createServer({ stunUrls = process.env.STUN_URLS, resolve6 } = {}) {
    const getIceConfig = createIceConfig(stunUrls, resolve6);
    const app = express();
    const server = http.createServer(app);
    const io = new Server(server, { cors: { origin: '*', methods: ['GET', 'POST'] } });

    app.get('/api/ice', async (_req, res) => {
        res.set('Cache-Control', 'no-store').json(await getIceConfig());
    });
    app.use(express.static(path.join(__dirname, 'public')));

    io.on('connection', socket => {
        // Socket.IO gives each socket a private room named after its id.
        // Keep application rooms in a separate namespace.
        socket.on('join-room', (roomId, acknowledge) => {
            const reply = typeof acknowledge === 'function' ? acknowledge : () => {};
            if (typeof roomId !== 'string' || !roomId.trim()) {
                reply({ error: 'Invalid room' });
                return;
            }
            const room = 'room:' + roomId.trim();
            const previous = socket.data.room;
            if (room !== previous) {
                if (previous) {
                    socket.to(previous).emit('user-disconnected', socket.id);
                    socket.leave(previous);
                }
                socket.join(room);
                socket.data.room = room;
                socket.data.isSharing = false;
            }
            const peers = [];
            for (const id of io.sockets.adapter.rooms.get(room)) {
                if (id !== socket.id) {
                    peers.push({ id, isSharing: io.sockets.sockets.get(id).data.isSharing });
                }
            }
            reply({ peers });
            if (room !== previous) socket.to(room).emit('user-connected', socket.id);
        });

        socket.on('signal', data => {
            const room = socket.data.room;
            const recipient = io.sockets.sockets.get(data?.to);
            if (!room || !recipient || recipient === socket || recipient.data.room !== room) return;
            const signal = data.signal;
            if (signal?.type === 'restart-ice') {
                const { ufrag } = signal;
                if (typeof ufrag !== 'string' || ufrag.length > 256 || !ufrag.trim()) return;
                recipient.emit('signal', { from: socket.id, signal: { type: 'restart-ice', ufrag } });
            } else if (signal && (typeof signal.candidate === 'string' ||
                (['offer', 'answer'].includes(signal.type) && typeof signal.sdp === 'string'))) {
                recipient.emit('signal', { from: socket.id, signal });
            }
        });

        socket.on('update-status', data => {
            const room = socket.data.room;
            if (!room || typeof data?.roomId !== 'string' || room !== 'room:' + data.roomId ||
                typeof data.isSharing !== 'boolean') return;
            socket.data.isSharing = data.isSharing;
            socket.to(room).emit('user-status-updated', { userId: socket.id, isSharing: data.isSharing });
        });

        socket.on('disconnecting', () => {
            if (socket.data.room) socket.to(socket.data.room).emit('user-disconnected', socket.id);
        });
    });
    return { server, io };
}

if (require.main === module) {
    const { server } = createServer();
    const port = process.env.PORT || 3000;
    server.listen(port, '127.0.0.1', () => {
        console.log('Server running on http://127.0.0.1:' + server.address().port);
    });
}

module.exports = { createServer, createIceConfig };
