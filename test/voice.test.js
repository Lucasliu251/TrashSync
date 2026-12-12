const { test } = require('node:test');
const assert = require('node:assert/strict');

const screenSection = 'm=audio 9 UDP/TLS/RTP/SAVPF 109\r\na=mid:screen\r\na=rtpmap:109 opus/48000/2\r\na=fmtp:109 stereo=1\r\n';
const microphoneSection = 'm=audio 9 UDP/TLS/RTP/SAVPF 109\r\na=mid:mic\r\na=rtpmap:109 Opus/48000/2\r\n';

test('Opus preferences apply only to the mic MID and preserve native options', async () => {
    const { voiceDescription } = await import('../public/voice.mjs');
    const source = { type: 'offer', sdp: 'v=0\r\n' + screenSection + microphoneSection +
        'a=fmtp:109 minptime=10; stereo=1;usedtx=1;maxaveragebitrate=40000;useinbandfec=0\r\n' };
    const result = voiceDescription(source, 'mic');
    assert.ok(result.sdp.includes(screenSection));
    assert.ok(result.sdp.endsWith('a=fmtp:109 minptime=10;stereo=0;usedtx=0;maxaveragebitrate=40000;useinbandfec=0\r\n'));
    assert.deepEqual(voiceDescription(result, 'mic'), result);
    assert.equal(voiceDescription(source, 'missing'), source);
    assert.equal(voiceDescription(source, null), source);
    assert.ok(source.sdp.includes('usedtx=1'));
});

test('Opus line creation handles dynamic payload types and skips rejected audio', async () => {
    const { voiceDescription } = await import('../public/voice.mjs');
    const source = { type: 'answer', sdp: screenSection + microphoneSection };
    assert.match(voiceDescription(source, 'mic').sdp, /a=fmtp:109 maxaveragebitrate=80000;stereo=0;usedtx=0;useinbandfec=1/);
    for (const sdp of [microphoneSection.replace('audio 9', 'audio 0'), microphoneSection.replace('Opus/48000/2', 'PCMA/8000')]) {
        assert.equal(voiceDescription({ type: 'answer', sdp }, 'mic').sdp, sdp);
    }
});

test('older senders fall back without interrupting voice', async () => {
    const { configureVoiceSender } = await import('../public/voice.mjs');
    const attempts = [];
    await configureVoiceSender({
        getParameters: () => ({ encodings: [{ active: true }] }),
        async setParameters({ encodings }) {
            attempts.push(encodings[0]);
            throw Error('unsupported');
        }
    });
    assert.deepEqual(attempts, [
        { active: true, priority: 'high', networkPriority: 'high', maxBitrate: 80000 },
        { active: true, maxBitrate: 80000 }
    ]);
});

test('voice metrics exclude screen audio and use interval counts', async () => {
    const { voiceMetrics } = await import('../public/telemetry.mjs');
    const report = new Map([
        ['screen', { id: 'screen', type: 'inbound-rtp', mid: '1', kind: 'audio', bytesReceived: 800000 }],
        ['codec', { mimeType: 'audio/opus' }],
        ['r', { id: 'r', type: 'inbound-rtp', mid: '2', kind: 'audio', timestamp: 2000, bytesReceived: 12000,
            codecId: 'codec', totalSamplesReceived: 96000, concealedSamples: 500, jitterBufferDelay: 1600,
            jitterBufferEmittedCount: 96000, packetsReceived: 149, packetsLost: 2, jitter: .008 }]
    ]);
    const prev = new Map([['r', { timestamp: 1000, bytesReceived: 2000, packetsReceived: 100, packetsLost: 1,
        jitterBufferDelay: 640, jitterBufferEmittedCount: 48000, totalSamplesReceived: 48000, concealedSamples: 20 }]]);
    assert.deepEqual(voiceMetrics(report, prev, '2', false, true), {
        voiceRates: '— / 80 kbps', voiceCodec: 'OPUS', voiceBuffer: '20.0 ms',
        voiceJitter: '8.0 ms', voiceLoss: '2.0%', concealment: '1.0%'
    });
    assert.deepEqual(voiceMetrics(report, prev, null, true, true), {});
    assert.deepEqual(voiceMetrics(report, prev, '2', false, false), {});
});
