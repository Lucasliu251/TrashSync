const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { execFileSync, spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { compileFunction } = require('node:vm');

const root = path.resolve(__dirname, '..');
let server, closed, buildDir, url, io;

// The production browser bundle uses XMLHttpRequest for HTTP long-polling.
// Supply its text-request interface with Node's fetch. WebSocket is native.
class PollingRequest {
    withCredentials = false;
    headers = new Headers();
    controller = new AbortController();
    open(method, url) { Object.assign(this, { method, url }); }
    setRequestHeader(name, value) { this.headers.set(name, value); }
    abort() { this.controller.abort(); }
    async send(body) {
        try {
            const response = await fetch(this.url, {
                method: this.method, headers: this.headers, body, signal: this.controller.signal
            });
            this.status = response.status;
            this.responseText = await response.text();
        } catch {
            this.status = 0;
        }
        this.readyState = 4;
        this.onreadystatechange?.();
    }
}

before(async () => {
    let binary = process.env.TRASHSYNC_BIN;
    if (!binary) {
        buildDir = mkdtempSync(path.join(tmpdir(), 'trashsync-test-'));
        binary = path.join(buildDir, process.platform === 'win32' ? 'trashsync.exe' : 'trashsync');
        execFileSync('go', ['build', '-o', binary, '.'], { cwd: root, stdio: 'inherit' });
    }
    server = spawn(path.resolve(binary), [], {
        cwd: root, env: { ...process.env, PORT: '0', STUN_URLS: '' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    closed = new Promise(resolve => server.once('close', resolve));
    url = await new Promise((resolve, reject) => {
        let logs = '';
        const timer = setTimeout(() => reject(Error('Server startup timed out. ' + logs)), 8000);
        function read(chunk) {
            logs += chunk;
            const match = logs.match(/http:\/\/127\.0\.0\.1:\d+(?=\s)/);
            if (match) { clearTimeout(timer); resolve(match[0]); }
        }
        server.stdout.on('data', read);
        server.stderr.on('data', read);
        server.once('error', error => { clearTimeout(timer); reject(error); });
        server.once('close', code => {
            clearTimeout(timer);
            reject(Error('Server exited (' + code + '). ' + logs));
        });
    });
    const bundle = await fetch(url + '/socket.io/socket.io.js');
    assert.equal(bundle.status, 200);
    const clientModule = { exports: {} };
    compileFunction(await bundle.text(), ['module', 'exports', 'XMLHttpRequest'])(
        clientModule, clientModule.exports, PollingRequest
    );
    io = clientModule.exports.io;
});

after(async () => {
    if (server) { server.kill(); await closed; }
    if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

function next(emitter, event) {
    return once(emitter, event, { signal: AbortSignal.timeout(5000) });
}

async function connect(t, transports, options = {}) {
    const client = io(url, { autoConnect: false, forceNew: true, reconnection: false, transports, ...options });
    t.after(() => client.disconnect());
    const ready = next(client, 'connect');
    client.connect();
    await ready;
    return client;
}

function join(client, room) {
    return client.timeout(5000).emitWithAck('join-room', room);
}

test('cross-origin polling permits browser GET and POST', async () => {
    const endpoint = url + '/socket.io/?EIO=4&transport=polling';
    const origin = 'https://viewer.example';
    const response = await fetch(endpoint, {
        method: 'OPTIONS', headers: {
            Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Content-Type'
        }
    });
    assert.ok(response.ok);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    const methods = response.headers.get('Access-Control-Allow-Methods').split(/\s*,\s*/);
    assert.ok(methods.includes('GET') && methods.includes('POST'));
    const headers = response.headers.get('Access-Control-Allow-Headers').toLowerCase().split(/\s*,\s*/);
    assert.ok(headers.includes('content-type') || headers.includes('*'));
    const handshake = await fetch(endpoint, { headers: { Origin: origin } });
    assert.equal(handshake.headers.get('Access-Control-Allow-Origin'), '*');
    const open = await handshake.text();
    assert.equal(open[0], '0');
    const sid = JSON.parse(open.slice(1)).sid;
    const close = await fetch(endpoint + '&sid=' + encodeURIComponent(sid), {
        method: 'POST', headers: { Origin: origin }, body: '1'
    });
    assert.equal(close.status, 200);
    assert.equal(close.headers.get('Access-Control-Allow-Origin'), '*');
});

for (const transport of ['polling', 'websocket']) {
    test('standalone ' + transport + ' connects and acknowledges a room join', async t => {
        const client = await connect(t, [transport]);
        assert.equal(client.io.engine.transport.name, transport);
        assert.deepEqual(await join(client, '   '), { error: 'Invalid room' });
        assert.deepEqual(await join(client, 'single-' + transport), { peers: [] });
    });
}

test('the default client starts with polling and upgrades to WebSocket', async t => {
    const client = io(url, { autoConnect: false, forceNew: true, reconnection: false });
    t.after(() => client.disconnect());
    const ready = next(client, 'connect');
    client.connect();
    const engine = client.io.engine;
    assert.equal(engine.transport.name, 'polling');
    const upgraded = next(engine, 'upgrade');
    await Promise.all([ready, upgraded]);
    assert.equal(engine.transport.name, 'websocket');
    assert.deepEqual(await join(client, 'upgrade'), { peers: [] });
});

test('concurrent joins receive consistent snapshots', async t => {
    const clients = await Promise.all(Array.from({ length: 6 }, (_, i) =>
        connect(t, [i % 2 ? 'polling' : 'websocket'])));
    const snapshots = await Promise.all(clients.map(client => join(client, 'concurrent')));
    assert.deepEqual(snapshots.map(result => result.peers.length).sort(), [0, 1, 2, 3, 4, 5]);
    const snapshot = await join(clients[0], 'concurrent');
    assert.deepEqual(snapshot.peers.map(peer => peer.id).sort(), clients.slice(1).map(client => client.id).sort());
});

test('rooms isolate signaling, preserve event order, and report room changes', async t => {
    const [sender, viewer, outsider] = await Promise.all([
        connect(t, ['websocket']), connect(t, ['polling']), connect(t, ['websocket'])
    ]);
    assert.deepEqual(await join(sender, 'one'), { peers: [] });
    const arrived = next(sender, 'user-connected');
    assert.deepEqual(await join(viewer, ' one '), { peers: [{ id: sender.id, isSharing: false }] });
    assert.deepEqual(await arrived, [viewer.id]);
    // Application room names may equal a Socket.IO private room name.
    assert.deepEqual(await join(outsider, viewer.id), { peers: [] });
    const events = [];
    viewer.onAny((name, payload) => events.push([name, payload]));
    const offer = { type: 'offer', sdp: 'v=0' };
    const restart = { type: 'restart-ice', ufrag: 'generation' };
    outsider.emit('signal', { to: viewer.id, signal: offer });
    outsider.emit('update-status', { roomId: 'one', isSharing: true });
    await join(outsider, viewer.id);
    const left = next(viewer, 'user-disconnected');
    const entered = next(outsider, 'user-connected');
    sender.emit('update-status', { roomId: 'one', isSharing: true });
    sender.emit('signal', { to: viewer.id, signal: offer });
    sender.emit('signal', { to: viewer.id, signal: { ...restart, extra: 'strip' } });
    const snapshot = await join(sender, viewer.id);
    assert.deepEqual(snapshot.peers, [{ id: outsider.id, isSharing: false }]);
    await Promise.all([left, entered]);
    assert.deepEqual(events, [
        ['user-status-updated', { userId: sender.id, isSharing: true }],
        ['signal', { from: sender.id, signal: offer }],
        ['signal', { from: sender.id, signal: restart }],
        ['user-disconnected', sender.id]
    ]);
    assert.deepEqual(await join(viewer, 'one'), { peers: [] });
    assert.deepEqual(await join(outsider, viewer.id), { peers: [{ id: sender.id, isSharing: false }] });
});

test('transport loss reconnects with a new socket id and refreshes room presence', async t => {
    const viewer = await connect(t, ['websocket']);
    const client = await connect(t, ['websocket'], { reconnection: true, reconnectionDelay: 20 });
    await join(viewer, 'reconnect');
    await join(client, 'reconnect');
    const previous = client.id;
    const left = next(viewer, 'user-disconnected');
    const reconnected = next(client, 'connect');
    client.io.engine.close();
    assert.deepEqual(await left, [previous]);
    await reconnected;
    assert.notEqual(client.id, previous);
    assert.deepEqual(await join(client, 'reconnect'), { peers: [{ id: viewer.id, isSharing: false }] });
    assert.deepEqual(await join(viewer, 'reconnect'), { peers: [{ id: client.id, isSharing: false }] });
});

test('signals before a graceful disconnect in one polling POST arrive in order', async t => {
    const viewer = await connect(t, ['websocket']);
    await join(viewer, 'batch');
    const base = url + '/socket.io/?EIO=4&transport=polling';
    const open = await (await fetch(base)).text();
    const endpoint = base + '&sid=' + encodeURIComponent(JSON.parse(open.slice(1)).sid);
    const post = body => fetch(endpoint, { method: 'POST', body });
    t.after(() => post('1')); // close the Engine.IO transport after its namespace leaves
    const read = async () => (await fetch(endpoint, { signal: AbortSignal.timeout(5000) })).text();
    assert.ok((await post('40')).ok);
    const sender = JSON.parse((await read()).slice(2)).sid;
    assert.ok((await post('420["join-room","batch"]')).ok);
    assert.match(await read(), /^430/);

    const received = [];
    viewer.on('signal', message => received.push(message));
    const left = next(viewer, 'user-disconnected');
    const signals = Array.from({ length: 64 }, (_, i) => ({ candidate: String(i) }));
    const packets = signals.map(signal => '42' + JSON.stringify(['signal', { to: viewer.id, signal }]));
    packets.push('41'); // Socket.IO namespace disconnect
    assert.ok((await post(packets.join('\x1e'))).ok);
    assert.deepEqual(await left, [sender]);
    assert.deepEqual(received, signals.map(signal => ({ from: sender, signal })));
});
