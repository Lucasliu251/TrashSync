// Isolated Chrome profiles. The only capture target is the generated test tab.
const { chromium } = require('playwright-core');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { createServer } = require('../server');

async function sample(page, direction) {
    return page.evaluate(async direction => {
        const stats = await window.pc.getStats();
        const reports = [...stats.values()];
        const r = reports.find(s => s.type === direction + '-rtp' && s.kind === 'video');
        const source = stats.get(r.mediaSourceId);
        const transport = reports.find(s => s.type === 'transport' && s.selectedCandidatePairId);
        const pair = stats.get(transport.selectedCandidatePairId);
        const candidate = stats.get(pair.localCandidateId);
        const audio = reports.find(s => s.type === direction + '-rtp' && s.kind === 'audio' && s.codecId);
        const video = document.querySelector('video:not(#localVideo)');
        const playback = video.getVideoPlaybackQuality();
        return {
            presented: direction === 'inbound' ? playback.totalVideoFrames - playback.droppedVideoFrames : undefined,
            time: r.timestamp, width: r.frameWidth, height: r.frameHeight,
            codec: stats.get(r.codecId)?.mimeType, audio: stats.get(audio?.codecId)?.mimeType,
            captured: source?.frames, encoded: r.framesEncoded, decoded: r.framesDecoded,
            bytes: r.bytesSent ?? r.bytesReceived, dropped: r.framesDropped, limiter: r.qualityLimitationReason,
            implementation: r.encoderImplementation || r.decoderImplementation,
            network: candidate.address?.includes(':') ? 'IPv6' : candidate.address?.includes('.') && !candidate.address.endsWith('.local') ? 'IPv4' : 'unknown',
            protocol: candidate.protocol, type: candidate.candidateType,
            rtt: pair.currentRoundTripTime, available: pair.availableOutgoingBitrate
        };
    }, direction);
}

async function run() {
    const { server, io } = createServer();
    const browsers = [];
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const flags = ['--mute-audio'];

    try {
        const sender = await chromium.launch({
            channel: 'chrome', headless: true, args: [...flags,
                '--auto-select-tab-capture-source-by-title=TrashSync-QA-1080',
                '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling']
        });
        browsers.push(sender);
        const receiver = await chromium.launch({ channel: 'chrome', headless: true, args: [...flags, '--use-fake-device-for-media-stream'] });
        browsers.push(receiver);
        const ctx = await sender.newContext({ viewport: { width: 1920, height: 1080 } });
        const source = await ctx.newPage();
        await source.setContent(`<title>TrashSync-QA-1080</title>
            <style>body{margin:0;overflow:hidden;background:repeating-linear-gradient(45deg,#244 0 20px,#234 20px 40px)}
            div{font:48px monospace;color:white;width:600px;height:480px;background:linear-gradient(120deg,#12abcd,#6c33cc);
                animation:move 4s linear alternate infinite}
            @keyframes move{to{transform:translate(1300px,600px) rotate(180deg)}}</style>
            <div>TrashSync 1920 × 1080</div>`);
        const a = await ctx.newPage();
        const b = await receiver.newPage({ viewport: { width: 1920, height: 1080 } });
        // This isolated receiver uses a synthetic microphone. Permission makes
        // local host candidates available even when mDNS is blocked.
        if (!process.env.TEST_NO_PERMISSION && !process.env.TEST_RESELECT) await b.context().grantPermissions(['microphone'], { origin: url });
        for (const page of [a, b]) {
            await page.addInitScript(() => {
                const PC = window.RTCPeerConnection;
                window.RTCPeerConnection = class extends PC {
                    constructor(options) { super(options); window.pc = this; }
                };
            });
            page.on('pageerror', error => console.error(error.message));
            await page.goto(url);
            await page.fill('#roomIdInput', 'quality-test');
            await page.click('#joinBtn');
            await page.waitForSelector('#main-container');
        }
        console.log('Chrome', sender.version(), 'default', await a.inputValue('#qualitySelect'));
        await a.waitForFunction(() => window.pc?.connectionState === 'connected');
        console.log('Codecs', await a.evaluate(() => [...new Set(RTCRtpSender.getCapabilities('video').codecs.map(c => c.mimeType))]));
        await a.click('#toggleShareBtn');
        await a.waitForFunction(() => document.querySelector('#localVideo').srcObject || document.querySelector('#media-warning').textContent, null, { timeout: 10000 });
        console.log('Capture:', await a.evaluate(() => {
            const v = document.querySelector('#localVideo').srcObject?.getVideoTracks()[0];
            if (!v) return document.querySelector('#media-warning').textContent;
            const { displaySurface, width, height, frameRate } = v.getSettings();
            return { displaySurface, width, height, frameRate, hint: v.contentHint };
        }));
        await b.waitForFunction(() => document.querySelector('video:not(#localVideo)')?.videoWidth > 0, null, { timeout: 10000 });
        await source.bringToFront();
        for (let i = 0; i < 4; i++) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            const r = await sample(a, 'outbound');
            console.log('Warmup height, RTT, available bitrate:', r.height, r.rtt, r.available);
        }
        if (process.env.TEST_RESELECT) {
            // Simulate a viewer opting into voice after joining, then reselecting.
            await b.context().grantPermissions(['microphone'], { origin: url });
            await b.click('#toggleMicBtn');
            await b.waitForFunction(() => document.querySelector('#toggleMicBtn').classList.contains('active'));
            await b.evaluate(() => { window.previous = window.pc; });
            await b.click('#settings-toggle');
            await b.click('#retryBtn');
            await b.waitForFunction(() => window.pc !== window.previous && window.pc.connectionState === 'connected');
            await b.waitForFunction(() => document.querySelector('video:not(#localVideo)')?.videoWidth > 0);
            await new Promise(resolve => setTimeout(resolve, 4000));
        }
        const read = () => Promise.all([sample(a, 'outbound'), sample(b, 'inbound')]);
        const start = await read();
        const samples = [];
        for (let i = 0; i < 10; i++) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            samples.push(await read());
        }
        const end = samples.at(-1);
        for (const [i, result] of end.entries()) {
            const elapsed = (result.time - start[i].time) / 1000;
            const rate = key => (result[key] - start[i][key]) / elapsed;
            console.log(result, 'Mbps', (rate('bytes') * 8e-6).toFixed(2), 'avg fps',
                i ? [rate('decoded').toFixed(2), rate('presented').toFixed(2)] : [rate('captured').toFixed(2), rate('encoded').toFixed(2)]);
        }
        console.log('On-screen statistics:', await b.locator('.video-item:not(#local-video-container)').innerText());
        console.log('Receiver height each second:', samples.map(([, r]) => r.height));
        const fullHD = samples.filter(([, r]) => r.width === 1920 && r.height === 1080).length;
        console.log('Full HD samples:', fullHD, '/', samples.length);
        const seconds = (end[1].time - start[1].time) / 1000;
        assert.equal(fullHD, samples.length);
        assert.ok((end[1].decoded - start[1].decoded) / seconds >= 55);
        assert.ok((end[1].presented - start[1].presented) / seconds >= 55);
        await a.bringToFront();
        await a.click('#settings-toggle');
        for (const [value, width, height, fps] of [['720p30', 1280, 720, 30], ['1080p60', 1920, 1080, 60]]) {
            await a.selectOption('#qualitySelect', value);
            await a.waitForFunction(([w, h, f]) => {
                const sender = window.pc.getSenders().find(s => s.track?.kind === 'video');
                const capture = sender.track.getSettings();
                return capture.width === w && capture.height === h && capture.frameRate === f &&
                    sender.getParameters().encodings[0].maxFramerate === f;
            }, [width, height, fps], { timeout: 6000 });
        }
        console.log('Live capture and sender switching between 720p30 and 1080p60 OK');
    } finally {
        await Promise.all(browsers.map(browser => browser.close()));
        await io.close();
    }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
