// Start either server locally, then run: node integration/bench.cjs [port]
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { io } = require('../third_party/socket.io-client/socket.io.js');

const rooms = 16;
const windowSize = 4; // Maximum outstanding signals per sender.
const rounds = 5;
const candidate = 'candidate:1 1 UDP 2122260223 192.0.2.1 51234 typ host';

// Both ends use the same process and monotonic clock. Measure from sender emit
// to recipient callback, including serialization, forwarding and client queues.
function measure(clients, perSender) {
    return new Promise((resolve, reject) => {
        const total = clients.length * perSender;
        const latency = new Float64Array(total);
        const listeners = [];
        let received = 0;
        const start = performance.now();
        const timer = setTimeout(() => reject(Error(`received ${received}/${total} signals`)), 30000);
        for (let i = 0; i < clients.length; i++) {
            const sender = clients[i];
            const receiver = clients[i ^ 1]; // Two members in each room.
            const sentAt = new Float64Array(perSender);
            let sent = 0, next = 0;
            const send = () => {
                const seq = sent++;
                sentAt[seq] = performance.now();
                sender.emit('signal', { to: receiver.id, signal: { candidate, sdpMid: '0', sdpMLineIndex: 0, seq } });
            };
            const onSignal = ({ from, signal }) => {
                if (from !== sender.id || signal.candidate !== candidate || signal.seq !== next || next >= sent) {
                    clearTimeout(timer);
                    reject(Error('unexpected source, payload or sequence at message ' + next));
                    return;
                }
                latency[i * perSender + next] = performance.now() - sentAt[next];
                next++;
                received++;
                if (sent < perSender) send();
                if (received === total) {
                    const elapsed = performance.now() - start;
                    clearTimeout(timer);
                    for (const [client, fn] of listeners) client.off('signal', fn);
                    latency.sort();
                    resolve({
                        sent: total, received,
                        signalsPerSecond: Math.round(1000 * total / elapsed),
                        p95Milliseconds: Number(latency[Math.ceil(0.95 * total) - 1].toFixed(3))
                    });
                }
            };
            receiver.on('signal', onSignal);
            listeners.push([receiver, onSignal]);
            for (let j = 0; j < Math.min(windowSize, perSender); j++) send();
        }
    });
}

async function main() {
    const port = Number(process.argv[2] ?? 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('invalid loopback port');
    const url = 'http://127.0.0.1:' + port;
    const prefix = 'bench-' + randomUUID();
    const clients = Array.from({ length: rooms * 2 }, () => io(url, {
        autoConnect: false, reconnection: false, transports: ['websocket'], forceNew: true
    }));
    try {
        await Promise.all(clients.map(async (client, i) => {
            const connected = once(client, 'connect', { signal: AbortSignal.timeout(5000) });
            client.connect();
            await connected;
            const reply = await client.timeout(5000).emitWithAck('join-room', prefix + '-' + Math.floor(i / 2));
            if (!Array.isArray(reply?.peers)) throw Error('join failed');
        }));
        await measure(clients, 256);
        console.log(JSON.stringify({ rooms, connections: clients.length, windowSize, warmup: 256 * clients.length }));
        for (let round = 1; round <= rounds; round++) {
            console.log(JSON.stringify({ round, ...await measure(clients, 1024) }));
        }
    } finally {
        for (const client of clients) client.disconnect();
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
