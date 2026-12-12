const express = require('express');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { Server } = require('socket.io');

// Each pair has one offerer and one generation. Both ends may request a
// reconnect, but only the first request for the current generation wins.
function connectPair(a, b, attempt = 0) {
    const generation = randomUUID();
    for (const [self, other] of [[a, b], [b, a]]) {
        self.data.links.set(other.id, { generation, attempt });
        self.emit('peer', {
            id: other.id, generation, attempt,
            offerer: self.id < other.id,
            sharing: other.data.sharing
        });
    }
}

function createServer() {
    const app = express();
    const server = http.createServer(app);
    const io = new Server(server, { maxHttpBufferSize: 128 * 1024 });
    app.use(express.static(path.join(__dirname, 'public')));

    io.on('connection', socket => {
        const { data } = socket;
        data.links = new Map();
        socket.on('join-room', (request, ack) => {
            if (typeof ack !== 'function') return;
            const name = typeof request?.name === 'string' && request.name.trim();
            if (!name || name.length > 64) return ack({ error: '请输入 1 至 64 个字符的房间号' });
            const room = 'room:' + name;
            if (data.room) return ack({ error: '请先离开当前房间' });
            const members = [...(io.sockets.adapter.rooms.get(room) || [])];

            data.room = room;
            data.sharing = request.sharing === true;
            socket.join(room);
            ack({ ok: true });
            for (const id of members) connectPair(io.sockets.sockets.get(id), socket);
        });

        socket.on('signal', message => {
            const link = data.links.get(message?.to);
            if (!link || link.generation !== message.generation) return;
            const { to, generation, signal } = message;
            if (!signal || typeof signal !== 'object') return;
            const sdp = typeof signal.sdp === 'string';
            if (sdp && signal.type !== (socket.id < to ? 'offer' : 'answer')) return;
            if (!sdp && typeof signal.candidate !== 'string') return;
            io.sockets.sockets.get(to)?.emit('signal', { from: socket.id, generation, signal });
        });

        socket.on('peer-stable', message => {
            const link = data.links.get(message?.to);
            if (link && link.generation === message.generation) link.attempt = 0;
        });

        socket.on('retry-peer', message => {
            const link = data.links.get(message?.to);
            if (!link || link.generation !== message.generation) return;
            const attempt = message.manual === true ? 0 : link.attempt + 1;
            const other = io.sockets.sockets.get(message.to);
            if (other && attempt <= 2) connectPair(socket, other, attempt);
        });

        socket.on('update-status', sharing => {
            if (!data.room || typeof sharing !== 'boolean') return;
            data.sharing = sharing;
            socket.to(data.room).emit('user-status-updated', { id: socket.id, sharing });
        });

        socket.on('disconnecting', () => {
            for (const id of data.links.keys()) {
                const other = io.sockets.sockets.get(id);
                other?.data.links.delete(socket.id);
                other?.emit('user-disconnected', socket.id);
            }
        });
    });
    return { server, io };
}

if (require.main === module) {
    const port = Number(process.env.PORT || 3000);
    createServer().server.listen(port, '127.0.0.1', () => {
        console.log(`TrashSync running on http://127.0.0.1:${port}`);
    });
}

module.exports = { createServer };
