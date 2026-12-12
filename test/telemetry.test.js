const { test } = require('node:test');
const assert = require('node:assert/strict');

test('receive telemetry uses interval deltas, no fabricated loss after counter reset', async () => {
    const { videoMetrics } = await import('../public/telemetry.mjs');
    const prev = { timestamp: 1000, bytesReceived: 500, packetsReceived: 150, packetsLost: 6, framesDecoded: 70, totalDecodeTime: 1 };
    const now = { type: 'inbound-rtp', timestamp: 3000, bytesReceived: 500500, packetsReceived: 248, packetsLost: 8,
        framesDecoded: 170, totalDecodeTime: 1.3, jitter: .009, framesDropped: 4 };
    assert.deepEqual(videoMetrics(now, prev), {
        down: '2.00 Mbps', loss: '2.0%', jitter: '9.0 ms', decode: '3.0 ms', dropped: '4 帧'
    });
    assert.equal(videoMetrics(now).loss, '—');
    assert.equal(videoMetrics(now, { ...prev, packetsLost: 10 }).loss, '—');
    assert.equal(videoMetrics(now, { ...prev, ssrc: 2 }).down, '—');
    assert.equal(videoMetrics(now, now).decode, '—');
});

test('send metrics use peer feedback and suppress missing or stale measurements', async () => {
    const { videoMetrics } = await import('../public/telemetry.mjs');
    const sent = { timestamp: 30000, type: 'outbound-rtp', bytesSent: 12500 };
    const remote = { timestamp: 29000, fractionLost: 0.015, jitter: 0 };
    const stats = videoMetrics(sent, { timestamp: 29000, bytesSent: 0 }, remote);
    assert.equal(stats.up, '100 kbps');
    assert.equal(stats.remoteLoss, '1.5%');
    assert.equal(stats.remoteJitter, '0.0 ms');
    assert.equal(videoMetrics(sent, null, { ...remote, timestamp: 5000 }).remoteLoss, '—');
});

test('Ping uses seconds, preserves zero and expires old points after 30 seconds', async () => {
    const { pingSeries } = await import('../public/telemetry.mjs');
    const samples = [];
    assert.equal(pingSeries(samples, 0, 0).ping, '0.0 ms');
    const value = pingSeries(samples, 1000, 0.1);
    assert.equal(value.mean, '50.0 ms');
    assert.equal(value.peak, '100.0 ms');
    assert.equal(pingSeries(samples, 32000, undefined).mean, '—');
    assert.equal(samples.length, 0);
});
