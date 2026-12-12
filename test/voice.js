// Native Chrome capture + WebRTC + audio playback. Only the hardware is fake.
// On macOS with Tingting: node test/voice.js (or VOICE_MODE=headset node test/voice.js).
// VOICE_SERVER=/path/to/server.js selects a local baseline. VOICE_URL uses an existing site.
// VOICE_LOSS=5 applies simulated packet loss to one local browser, VOICE_RED=off disables redundancy.
// VOICE_WAV=/absolute/unused.wav exports the first receiver's synthetic clip locally only.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

const sentences = [
    '明天下午三点，我们在图书馆门口集合。请准时到达。',
    '你好，这是一段语音清晰度测试。七十七只白鸽飞过河岸。'
];

function speechFile(dir, index) {
    const file = path.join(dir, 'voice-' + index + '.wav');
    // Leave time for Chrome's audio pipeline to warm up, and avoid looping mid-clip.
    const speech = '[[slnc 1800]]' + sentences[index] + '[[slnc 2000]]';
    execFileSync('say', ['-v', 'Tingting', '-o', file, '--data-format=LEI16@48000', speech]);
    assert.ok(fs.statSync(file).size > 48000 * 2 * 4, 'macOS say did not generate speech. Check the Tingting voice.');
    return file;
}

// Optional blind-listening fixture: exclusively on the local synthetic room.
// An AudioWorklet taps decoded samples without adding a second lossy encode.
async function startWav(page) {
    await page.evaluate(async () => {
        const ctx = new AudioContext({ sampleRate: 48000 });
        const module = new Blob([`
            class Receiver extends AudioWorkletProcessor {
                process(inputs) {
                    if (inputs[0][0]) this.port.postMessage(inputs[0][0]);
                    return true;
                }
            }
            registerProcessor('receiver', Receiver);
        `], { type: 'text/javascript' });
        const uri = URL.createObjectURL(module);
        await ctx.audioWorklet.addModule(uri);
        URL.revokeObjectURL(uri);
        const tap = new AudioWorkletNode(ctx, 'receiver');
        const mic = document.querySelector('audio[data-slot="mic"]');
        const buffers = [];
        tap.port.onmessage = ({ data }) => buffers.push(data);
        ctx.createMediaStreamSource(mic.srcObject).connect(tap).connect(ctx.destination);
        await ctx.resume();
        window.finishVoiceSample = async () => {
            await ctx.close();
            const pcm = new Int16Array(buffers.reduce((n, b) => n + b.length, 0));
            let cursor = 0;
            for (const block of buffers) {
                for (const sample of block) pcm[cursor++] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
            }
            const bytes = new Uint8Array(pcm.buffer);
            let str = '';
            for (let i = 0; i < bytes.length; i += 8192) str += String.fromCharCode(...bytes.subarray(i, i + 8192));
            return btoa(str);
        };
    });
}

async function saveWav(page, file) {
    const pcm = Buffer.from(await page.evaluate(() => window.finishVoiceSample()), 'base64');
    assert.ok(pcm.length >= 48000 * 2 * 6, 'Missing decoded waveform');
    let power = 0, peak = 0;
    for (let offset = 0; offset < pcm.length; offset += 2) {
        const sample = pcm.readInt16LE(offset) / 32768;
        power += sample * sample;
        peak = Math.max(peak, Math.abs(sample));
    }
    const rms = 10 * Math.log10(power / (pcm.length / 2));
    console.log('Decoded WAV', { rmsDbfs: rms.toFixed(1), peakDbfs: (20 * Math.log10(peak)).toFixed(1) });
    assert.ok(rms > -55, 'Unexpectedly quiet decoded waveform');
    const header = Buffer.alloc(44);
    header.write('RIFF');
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(48000, 24);
    header.writeUInt32LE(96000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40);
    fs.writeFileSync(file, Buffer.concat([header, pcm]), { flag: 'wx', mode: 0o600 });
}

// Read only counters, media settings and allowlisted codec parameters, never full SDP.
async function snapshot(page) {
    return page.evaluate(async () => {
        const pc = window.voicePC;
        const report = await pc.getStats();
        const mic = document.querySelector('audio[data-slot="mic"]');
        const id = mic.srcObject.getAudioTracks()[0].id;
        const rx = [...report.values()].find(r => r.type === 'inbound-rtp' && r.trackIdentifier === id);
        const tx = [...report.values()].find(r => r.type === 'outbound-rtp' && r.mid === rx.mid);
        const sender = pc.getTransceivers().find(t => t.mid === rx.mid).sender;
        const codec = report.get(rx.codecId);
        const encoding = sender.getParameters().encodings[0];
        const { channelCount, sampleRate, echoCancellation, noiseSuppression, autoGainControl } = sender.track.getSettings();
        const section = pc.remoteDescription.sdp.split(/^m=/m).find(s => s.includes('a=mid:' + rx.mid + '\r\n'));
        const firstPayload = section.split('\r\n')[0].split(' ')[3];
        const firstCodec = section.split('\r\n').find(s => s.startsWith('a=rtpmap:' + firstPayload + ' '))?.split(' ')[1];
        const opus = section.match(/^a=rtpmap:(\d+) opus\/48000\/2/im)?.[1];
        const fmtp = section.split('\r\n').find(s => s.startsWith('a=fmtp:' + opus + ' '));
        const options = Object.fromEntries([...(fmtp || '').matchAll(/\b(stereo|sprop-stereo|useinbandfec|usedtx|maxaveragebitrate|minptime|maxplaybackrate|cbr)=(\d+)/g)]
            .map(([, k, v]) => [k, Number(v)]));
        return {
            capture: { channelCount, sampleRate, echoCancellation, noiseSuppression, autoGainControl },
            codec: codec.mimeType, clock: codec.clockRate, rtpChannels: codec.channels,
            maxBitrate: encoding?.maxBitrate, priority: encoding?.priority, networkPriority: encoding?.networkPriority,
            firstCodec, remoteOpus: options, ptime: section.match(/^a=ptime:(\d+)/m)?.[1],
            playback: mic.currentTime, audible: !mic.paused && !mic.muted && mic.volume > 0,
            time: rx.timestamp, sent: tx.bytesSent, received: rx.bytesReceived,
            lost: rx.packetsLost, packets: rx.packetsReceived, energy: rx.totalAudioEnergy,
            duration: rx.totalSamplesDuration, concealed: rx.concealedSamples, samples: rx.totalSamplesReceived,
            delay: rx.jitterBufferDelay, emitted: rx.jitterBufferEmittedCount,
            videoActive: [...report.values()].some(r => r.kind === 'video' && (r.bytesSent || r.bytesReceived))
        };
    });
}

function check(start, end, index) {
    const delta = k => end[k] - start[k];
    const seconds = delta('time') / 1000;
    const lost = Math.max(0, delta('lost'));
    const energy = 10 * Math.log10(delta('energy') / delta('duration'));
    const round = n => Math.round(n * 100) / 100;
    console.log('Endpoint', index + 1, {
        capture: end.capture, codec: end.codec, clock: end.clock, rtpChannels: end.rtpChannels,
        senderCapBps: end.maxBitrate, priority: end.priority, networkPriority: end.networkPriority,
        firstCodec: end.firstCodec, remoteOpus: end.remoteOpus, ptimeMs: end.ptime,
        seconds: round(seconds), playedSeconds: round(delta('playback')), rtcEnergyDb: round(energy),
        sendKbps: round(delta('sent') * .008 / seconds), receiveKbps: round(delta('received') * .008 / seconds),
        packetLossPct: round(100 * lost / (delta('packets') + lost)),
        concealedPct: round(100 * delta('concealed') / delta('samples')),
        bufferMs: round(1000 * delta('delay') / delta('emitted'))
    });
    assert.match(end.codec, /^audio\/opus$/i);
    assert.equal(end.clock, 48000);
    assert.ok(!end.videoActive && end.audible, 'Expected active voice-only playback');
    assert.ok(delta('playback') > seconds * .8 && delta('packets') > 20, 'Insufficient audio playback');
    assert.ok(Number.isFinite(energy) && energy > -55, 'Received voice is silent or extremely quiet');
    if (process.env.VOICE_MODE) {
        // Device constraints are ideal. In headset mode Chrome may expose
        // the hardware format (e.g. 44.1 kHz stereo) before Opus conversion.
        assert.ok(end.capture.channelCount > 0 && end.capture.sampleRate > 0);
        for (const feature of ['autoGainControl', 'noiseSuppression', 'echoCancellation']) {
            assert.equal(end.capture[feature], process.env.VOICE_MODE === 'clear', feature);
        }
        assert.equal(end.maxBitrate, 80000);
        assert.equal(end.remoteOpus.maxaveragebitrate, 80000);
        assert.equal(end.remoteOpus.stereo, 0);
        assert.equal(end.remoteOpus.useinbandfec, 1);
        assert.equal(end.remoteOpus.usedtx, 0);
        assert.equal(end.priority, 'high');
        if (process.env.VOICE_RED === 'off') assert.match(end.firstCodec, /^opus\//i);
    }
}

async function run() {
    const { VOICE_WAV, VOICE_MODE, VOICE_URL, VOICE_SERVER } = process.env;
    if (VOICE_WAV) assert.ok(!VOICE_URL && path.isAbsolute(VOICE_WAV), 'VOICE_WAV requires local testing and an absolute path');
    if (VOICE_MODE) assert.ok(['headset', 'clear'].includes(VOICE_MODE));
    const loss = Number(process.env.VOICE_LOSS ?? 0);
    assert.ok(loss >= 0 && loss <= 100 && !(loss && VOICE_URL), 'Loss simulation is local only');
    const browsers = [];
    const room = randomUUID();
    const service = VOICE_URL ? null : require(VOICE_SERVER || '../server').createServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trashsync-voice-'));
    try {
        if (service) {
            service.server.listen(0, '127.0.0.1');
            await once(service.server, 'listening');
        }
        const url = VOICE_URL || 'http://127.0.0.1:' + service.server.address().port;
        const pages = [];
        for (const i of [0, 1]) {
            const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [
                '--mute-audio', '--use-fake-device-for-media-stream',
                '--use-file-for-fake-audio-capture=' + speechFile(dir, i)
            ] });
            browsers.push(browser);
            const page = await browser.newPage();
            page.setDefaultTimeout(15000);
            await page.context().grantPermissions(['microphone'], { origin: new URL(url).origin });
            await page.addInitScript(() => {
                window.RTCPeerConnection = class extends RTCPeerConnection {
                    constructor(config) { super(config); window.voicePC = this; }
                };
            });
            if (loss && i === 0) {
                const session = await page.context().newCDPSession(page);
                await session.send('Network.enable');
                await session.send('Network.emulateNetworkConditionsByRule', {
                    offline: false, matchedNetworkConditions: [{
                        urlPattern: '', latency: 35, downloadThroughput: -1, uploadThroughput: -1, packetLoss: loss
                    }]
                });
            }
            await page.goto(url);
            await page.fill('#roomIdInput', room);
            await page.click('#joinBtn');
            await page.waitForSelector('#main-container');
            // The first peer may opt out before the other member enters.
            if (i === 0 && process.env.VOICE_RED === 'off') {
                await page.click('#settings-toggle');
                await page.uncheck('#voiceProtection');
                await page.click('#settings .close');
            }
            if (VOICE_MODE) {
                await page.click('#settings-toggle');
                await page.selectOption('#voiceMode', VOICE_MODE);
                await page.click('#settings .close');
            }
            pages.push(page);
        }
        await Promise.all(pages.map(p => p.waitForFunction(() => window.voicePC?.connectionState === 'connected')));
        await Promise.all(pages.map(p => p.click('#toggleMicBtn')));
        await Promise.all(pages.map(p => p.waitForFunction(() => {
            const mic = document.querySelector('audio[data-slot="mic"]');
            return !mic?.paused && mic?.currentTime > 1 && !mic.srcObject.getAudioTracks()[0].muted;
        })));
        if (VOICE_WAV) await startWav(pages[0]);
        const start = await Promise.all(pages.map(snapshot));
        await wait(8000);
        const end = await Promise.all(pages.map(snapshot));
        end.forEach((s, i) => check(start[i], s, i));
        if (VOICE_WAV) await saveWav(pages[0], VOICE_WAV);
    } finally {
        await Promise.all(browsers.map(b => b.close()));
        if (service) await service.io.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
