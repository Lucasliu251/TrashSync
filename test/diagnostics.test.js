const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createLogStore, sanitize, installDiagnostics } = require('../diagnostics');
const { EventEmitter } = require('node:events');

test('allowlist excludes identifiers and arbitrary strings', () => {
    assert.deepEqual(sanitize({ quality: '720p30', sendCodec: 'H265', pingMs: 24.352, room: 'private',
        sdp: 'private', candidate: 'private', address: 'private', mic: true, ip: 'private',
        protocol: 'private', playback: -1, lossPct: NaN, playFps: 999999999, code: 'abc' }),
        { quality: '720p30', sendCodec: 'H265', pingMs: 24.35, mic: true });
});

test('diagnostics need opt-in and current peer, throttle bursts and stop immediately', async () => {
    const rows = [];
    const socket = new EventEmitter();
    socket.data = { room: 'private', links: new Map([['peer', { generation: 'token', pair: 'pair' }]]) };
    installDiagnostics(socket, { write: row => rows.push(row) });
    const msg = { to: 'peer', generation: 'token', sample: { pingMs: 2, room: 'private' } };
    socket.emit('diagnostic-sample', msg);
    assert.equal(rows.length, 0);
    const answer = await new Promise(resolve => socket.emit('diagnostic-start', resolve));
    assert.ok(answer.ok);
    socket.emit('diagnostic-sample', { ...msg, generation: 'old' });
    socket.emit('diagnostic-sample', msg);
    socket.emit('diagnostic-sample', msg);
    socket.emit('diagnostic-stop');
    socket.emit('diagnostic-sample', msg);
    assert.deepEqual(rows.map(row => row.event), ['start', 'sample', 'stop']);
    assert.equal(rows[1].pair, 'pair');
    assert.doesNotMatch(JSON.stringify(rows), /private|token/);
});

test('private rotated log files and report CLI', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-qa-'));
    const expired = path.join(dir, 'diagnostics-1000.jsonl');
    fs.writeFileSync(expired, 'expired');
    const store = createLogStore(dir);
    t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    assert.ok(!fs.existsSync(expired));
    await store.write({ event: 'sample', code: 'A123456789', pair: 'xyz', state: 'connected', visible: true, playFps: 45 });
    await store.write({ event: 'mark', code: 'A123456789' });
    assert.equal(fs.statSync(path.join(dir, fs.readdirSync(dir)[0])).mode & 0o777, 0o600);
    const result = execFileSync('./serve.sh', ['report', 'a123456789'], { env: { ...process.env, TRASHSYNC_LOG_DIR: dir } });
    const [conn] = JSON.parse(result).connections;
    assert.equal(conn.foreground.ranges.playFps.median, 45);
    assert.equal(conn.nearMarks.length, 1);
});

test('capture, render, jitter buffer and freeze counts are per interval', async () => {
    const { performanceSample } = await import('../public/diagnostics.mjs');
    const video = { kind: 'video', timestamp: 2000 };
    const report = new Map([
        ['rx', { ...video, id: 'rx', type: 'inbound-rtp', freezeCount: 4, totalFreezesDuration: 2.5,
            jitterBufferEmittedCount: 70, jitterBufferDelay: 1.4, framesDecoded: 70, packetsLost: 5, packetsReceived: 500 }],
        ['tx', { ...video, id: 'tx', type: 'outbound-rtp', mediaSourceId: 'src', framesEncoded: 100 }],
        ['src', { ...video, id: 'src', frames: 130 }]
    ]);
    const prev = new Map([['rx', { timestamp: 1000, freezeCount: 3, totalFreezesDuration: 2,
        jitterBufferDelay: .8, jitterBufferEmittedCount: 40, framesDecoded: 40, packetsLost: 4, packetsReceived: 401 }],
        ['tx', { timestamp: 1000, framesEncoded: 45 }], ['src', { timestamp: 1000, frames: 70 }]]);
    const row = sanitize(performanceSample(report, prev, null, 22, true, true));
    assert.deepEqual(row, { captureFps: 60, encodeFps: 55, decodeFps: 30, playFps: 22, freezeCount: 1,
        freezeMs: 500, bufferMs: 20, intervalMs: 1000, lossPct: 1 });
});
