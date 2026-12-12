const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('../server');

async function run() {
    const records = [];
    const { server, io } = createServer({ write: row => records.push(row) });
    const browsers = [];
    const errors = [];
    const pages = [];
    const observed = new Set();
    let filter = 'none';
    let offers = 0;
    io.on('connection', socket => socket.use(([event, data], next) => {
        if (event === 'signal') {
            const { signal } = data;
            if (signal.type === 'offer') offers++;
            if (signal.candidate) {
                const type = signal.candidate.match(/ typ (\w+)/)?.[1];
                observed.add(type);
                if (filter === 'all' || (filter === 'host' && type === 'host')) return;
            }
            if (signal.sdp && filter !== 'none') {
                signal.sdp = signal.sdp.split('\r\n').filter(line =>
                    !line.startsWith('a=candidate:') || (filter === 'host' && !line.includes(' typ host'))
                ).join('\r\n');
            }
        }
        next();
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    async function enter(width) {
        const browser = await chromium.launch({
            channel: 'chrome', headless: true, args: ['--mute-audio', '--use-fake-device-for-media-stream', '--disable-background-timer-throttling']
        });
        browsers.push(browser);
        const page = await browser.newPage({ viewport: { width, height: 800 } });
        await page.context().grantPermissions(['microphone'], { origin: url });
        pages.push(page);
        page.setDefaultTimeout(10000);
        page.on('pageerror', err => errors.push(err.message));
        await page.addInitScript(() => {
            // Only the capture sources are synthetic. Real ICE, RTP and codecs.
            // Exercise negotiation with an endpoint that cannot decode HEVC.
            if (innerWidth === 390) {
                const set = RTCRtpTransceiver.prototype.setCodecPreferences;
                RTCRtpTransceiver.prototype.setCodecPreferences = function(codecs) {
                    return set.call(this, codecs.filter(c => c.mimeType.toLowerCase() !== 'video/h265'));
                };
            }
            const Native = window.RTCPeerConnection;
            window.RTCPeerConnection = class extends Native {
                constructor(config) {
                    super(config);
                    window.pc = this;
                    if (config.iceServers.some(s => !s.urls.startsWith('stun:'))) throw Error('unexpected ICE config');
                }
            };
            function tone() {
                const ctx = new AudioContext();
                const dest = ctx.createMediaStreamDestination();
                const osc = ctx.createOscillator();
                osc.connect(dest);
                osc.start();
                return dest.stream;
            }
            navigator.mediaDevices.getUserMedia = async () => tone();
            navigator.mediaDevices.getDisplayMedia = async () => {
                const canvas = document.createElement('canvas');
                canvas.width = 640;
                canvas.height = 360;
                const ctx = canvas.getContext('2d');
                const timer = setInterval(() => {
                    const phase = performance.now() / 1200;
                    const dusk = innerWidth < 600;
                    const sky = ctx.createLinearGradient(0, 0, 0, 240);
                    sky.addColorStop(0, dusk ? '#142449' : '#557e94');
                    sky.addColorStop(.54, dusk ? '#7771ad' : '#ffc587');
                    sky.addColorStop(1, dusk ? '#ed94a1' : '#fe9163');
                    ctx.fillStyle = sky;
                    ctx.fillRect(0, 0, 640, 360);
                    ctx.fillStyle = dusk ? '#ffeddd' : '#fff2c1';
                    ctx.beginPath();
                    ctx.arc(360 + 20 * Math.sin(phase), 154, 49, 0, 7);
                    ctx.fill();
                    const ridges = dusk ? ['#a76b95','#684e80','#423968','#26274b','#171933','#090f1b'] :
                        ['#dd9066','#b86b51','#844745','#502f39','#282634','#121723'];
                    ridges.forEach((color, i) => {
                        ctx.fillStyle = color;
                        ctx.beginPath();
                        ctx.moveTo(0, 360);
                        for (let x = 0; x <= 640; x += 2) {
                            const t = x + 90 * i + phase * (i + 1);
                            ctx.lineTo(x, 175 + i * 32 - Math.abs(x - 340) * .16 +
                                Math.sin(t / 50) * 17 + Math.sin(t / 25) * 9 +
                                Math.sin(t / 6) * 2 + Math.sin(t * 3) * (i + 1));
                        }
                        ctx.lineTo(640, 360);
                        ctx.fill();
                    });
                }, 60);
                const stream = canvas.captureStream(16);
                stream.addTrack(tone().getAudioTracks()[0]);
                window.endCapture = () => {
                    clearInterval(timer);
                    stream.getVideoTracks()[0].dispatchEvent(new Event('ended'));
                };
                return stream;
            };
        });
        await page.goto(url);
        if (process.env.TEST_PREVIEW) await page.screenshot({ path: process.env.TEST_PREVIEW + '/lobby-' + width + '.png' });
        await page.click('#help-button');
        await page.click('#help .close');
        await page.click('#random');
        assert.match(await page.inputValue('#roomIdInput'), /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
        await page.fill('#roomIdInput', 'Studio-01');
        await page.press('#roomIdInput', 'Enter');
        await page.waitForSelector('#main-container');
        return page;
    }
    async function connected(page) {
        await page.waitForFunction(() => document.querySelector('#room-status').textContent === '已直连 1/1');
    }
    async function frames(page) {
        const start = await page.evaluate(() =>
            document.querySelector('video:not(#localVideo)')?.getVideoPlaybackQuality().totalVideoFrames || 0);
        await page.waitForFunction(first => {
            const video = document.querySelector('.sharing video:not(#localVideo)');
            return video?.videoWidth > 0 && !video.paused && video.getVideoPlaybackQuality().totalVideoFrames >= first + 5;
        }, start);
    }
    async function voice(page) {
        await page.waitForFunction(() => {
            const a = document.querySelector('audio[data-slot="mic"]');
            return a && !a.paused && !a.muted && a.currentTime > 0 && !a.srcObject.getAudioTracks()[0].muted;
        });
        const start = await page.evaluate(() => document.querySelector('audio[data-slot="mic"]').currentTime);
        await page.waitForFunction(async start => {
            const audio = document.querySelector('audio[data-slot="mic"]');
            const r = [...(await window.pc.getStats()).values()].find(s => s.type === 'inbound-rtp' &&
                s.trackIdentifier === audio.srcObject.getAudioTracks()[0].id);
            return r?.totalAudioEnergy > 0 && audio.currentTime - start > .2;
        }, start);
    }
    async function receiving(page, audioCount) {
        await page.waitForFunction(async count => {
            const stats = [...(await window.pc.getStats()).values()];
            return stats.filter(r => r.type === 'inbound-rtp' && r.kind === 'audio' && r.packetsReceived > 2).length >= count;
        }, audioCount);
    }
    try {
        const a = await enter(1280);
        if (process.env.TEST_PREVIEW) await a.screenshot({ path: process.env.TEST_PREVIEW + '/waiting.png' });
        const b = await enter(390);
        await Promise.all(pages.map(connected));
        assert.equal(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        console.log('Empty-room handshake and mobile layout OK');
        assert.equal(await a.isVisible('#waiting'), true);
        await a.click('#members-toggle');
        assert.equal(await a.locator('.member').count(), 2);
        await a.click('.member .mute-btn');
        assert.equal(await a.locator('video:not(#localVideo)').evaluate(el => el.muted), true);
        await a.click('.member .mute-btn');
        await a.keyboard.press('Escape');
        await Promise.all(pages.map(p => p.click('#toggleMicBtn')));
        await Promise.all(pages.map(voice));
        assert.equal(await a.isVisible('#waiting'), true);
        assert.equal(await a.innerText('#waiting-title'), '语音通话中');
        await a.click('#telemetry-toggle');
        await a.waitForFunction(() => document.querySelector('[data-value="voiceCodec"]').textContent === 'OPUS' &&
            document.querySelector('[data-value="voiceRates"]').textContent.match(/kbps \/ \d+ kbps/));
        await a.click('#settings-toggle');
        await a.evaluate(() => {
            window.firstMic = window.pc.getSenders().find(s => s.track?.kind === 'audio').track;
        });
        await a.selectOption('#voiceMode', 'headset');
        await a.waitForFunction(() => window.firstMic.readyState === 'ended' &&
            window.pc.getSenders().some(s => s.track?.kind === 'audio' && s.track.readyState === 'live' &&
                s.getParameters().encodings[0].maxBitrate === 80000));
        await voice(b);
        await a.evaluate(() => {
            const get = navigator.mediaDevices.getUserMedia;
            navigator.mediaDevices.getUserMedia = async () => {
                navigator.mediaDevices.getUserMedia = get;
                throw Error('test missing device');
            };
        });
        await a.selectOption('#voiceMode', 'clear');
        await a.waitForFunction(() => document.querySelector('#mic-status').textContent.includes('切换失败'));
        assert.equal(await a.inputValue('#voiceMode'), 'headset');
        await voice(b);
        await a.selectOption('#voiceMode', 'clear');
        await a.waitForFunction(() => document.querySelector('#mic-status').textContent.includes('已开麦'));
        await a.click('#settings .close');
        await voice(b);
        assert.equal(offers, 1);
        console.log('Mic-only stats, live voice mode changes and rollback on device failure OK');
        await a.click('#toggleShareBtn');
        await frames(b);
        await voice(a);
        await b.waitForFunction(() => [...document.querySelectorAll('audio')].filter(a => !a.paused && a.currentTime > 0).length === 2);
        await a.click('#toggleShareBtn');
        await voice(b);
        await Promise.all(pages.map(p => p.click('#toggleMicBtn')));
        console.log('Mic-only bidirectional playback, viewer mic and independent screen audio OK');
        await Promise.all(pages.map(p => p.click('#toggleShareBtn')));
        await Promise.all(pages.map(frames));
        assert.equal(await a.inputValue('#qualitySelect'), '1080p60');
        await b.waitForFunction(() => document.querySelector('.video-item:not(#local-video-container) .fps-counter').textContent.includes('H264'));
        console.log('H.264 fallback and codec indicator OK');
        for (const page of pages) {
            await page.click('#telemetry-toggle');
            await page.waitForFunction(() =>
                document.querySelector('.video-item:not(#local-video-container) .label').textContent.includes('Ping ') &&
                ['ping', 'mean', 'peak', 'down', 'up', 'jitter'].every(key =>
                    document.querySelector('[data-value="' + key + '"]').textContent !== '—'));
            assert.match(await page.innerText('#join-time'), /入房响应 \d+ ms/);
            assert.equal(await page.locator('.telemetry-card').count(), 1);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            if (process.env.TEST_PREVIEW) {
                await page.screenshot({ path: process.env.TEST_PREVIEW + '/' + page.viewportSize().width + '.png', fullPage: true });
            }
            await page.click('#telemetry-toggle');
            assert.equal(await page.isVisible('#telemetry'), false);
        }
        console.log('Live ping, connection metrics and responsive panel OK');
        assert.equal(records.length, 0);
        for (const p of pages) {
            await p.click('#telemetry-toggle');
            await p.click('#diag-toggle');
            await p.waitForSelector('#diag-code:not([hidden])');
            assert.match(await p.innerText('#diag-code'), /^[0-9A-F]{10}$/);
        }
        await a.waitForTimeout(3500);
        await a.click('#diag-mark');
        await a.waitForFunction(() => document.querySelector('#diag-mark').textContent === '已标记');
        for (const p of pages) {
            await p.click('#diag-toggle');
            await p.click('#telemetry-toggle');
        }
        const sampleRows = records.filter(r => r.event === 'sample');
        assert.equal(new Set(sampleRows.map(r => r.pair)).size, 1);
        assert.equal(new Set(sampleRows.map(r => r.code)).size, 2);
        assert.ok(sampleRows.some(row => row.playFps > 0 && row.encodeFps > 0 && row.bufferMs >= 0));
        assert.equal(records.filter(r => r.event === 'mark').length, 1);
        assert.ok(!JSON.stringify(records).includes('Studio-01'));
        console.log('Diagnostics opt-in, matched pairs, video timing and stall marker OK');
        await a.click('#toggleMicBtn');
        await receiving(b, 2);
        await a.click('#toggleMicBtn');
        await a.click('#settings-toggle');
        await a.selectOption('#qualitySelect', '720p30');
        await a.click('#settings .close');
        await a.waitForFunction(() => window.pc.getSenders().find(s => s.track?.kind === 'video')
            ?.getParameters().encodings[0].maxFramerate === 30);
        await a.evaluate(() => window.endCapture());
        await b.waitForSelector('.sharing video:not(#localVideo)', { state: 'hidden' });
        await frames(a);
        assert.equal(await a.locator('.video-item:visible').count(), 1);
        if (process.env.TEST_PREVIEW) {
            await a.screenshot({ path: process.env.TEST_PREVIEW + '/room.png' });
            await a.click('#telemetry-toggle');
            await a.waitForTimeout(1100);
            await a.screenshot({ path: process.env.TEST_PREVIEW + '/network.png' });
            await a.click('#telemetry-toggle');
        }
        await a.click('#toggleShareBtn');
        await frames(b);
        assert.equal(offers, 1);
        console.log('Simultaneous screens, both audio streams, capture stop/resume without another offer OK');
        const before = offers;
        filter = 'all';
        await a.click('#settings-toggle');
        await a.selectOption('#stunSelect', 'mi');
        await a.waitForFunction(() => document.body.innerText.includes('重试 1/2'), null, { timeout: 24000 });
        filter = 'none';
        await Promise.all(pages.map(p => p.waitForFunction(() => document.body.innerText.includes('已直连 1/1'), null, { timeout: 23000 })));
        await Promise.all(pages.map(frames));
        assert.ok(offers >= before + 2);
        console.log('All ICE candidates dropped, bounded automatic retry with restored connectivity OK');
        const previous = offers;
        for (const socket of io.sockets.sockets.values()) socket.conn.close();
        await a.waitForFunction(() => document.querySelectorAll('.video-item').length === 1);
        await Promise.all(pages.map(connected));
        await Promise.all(pages.map(frames));
        assert.ok(offers > previous);
        for (const page of pages) assert.equal(await page.locator('.telemetry-card').count(), 1);
        console.log('Forced signaling disconnect, rejoin and resumed video OK');
        if (process.env.TEST_STUN === '1') {
            filter = 'host';
            await a.selectOption('#stunSelect', 'auto');
            await a.waitForFunction(() => document.body.innerText.includes('正在直连'));
            await Promise.all(pages.map(connected));
            await Promise.all(pages.map(frames));
            for (const page of pages) {
                const types = await page.evaluate(async () => {
                    const stats = await window.pc.getStats();
                    const transport = [...stats.values()].find(s => s.type === 'transport' && s.selectedCandidatePairId);
                    const pair = stats.get(transport.selectedCandidatePairId);
                    return [stats.get(pair.localCandidateId).candidateType, stats.get(pair.remoteCandidateId).candidateType];
                });
                console.log('Selected ICE candidate pair with host addresses filtered:', types.join(' / '));
                assert.ok(types.some(t => ['srflx', 'prflx'].includes(t)));
            }
        }
        // Exercise failure UI and the manual retry after both attempts fail.
        if (process.env.TEST_FAILURE === '1') {
            filter = 'all';
            await b.click('#settings-toggle');
            await b.selectOption('#stunSelect', 'cf');
            await a.waitForSelector('#connection-warning:not(.hidden)', { timeout: 58000 });
            assert.match(await a.innerText('#connection-warning'), /直连失败/);
            filter = 'none';
            await a.click('#retryBtn');
            await Promise.all(pages.map(connected));
            await Promise.all(pages.map(frames));
            console.log('Failure notice and manual recovery OK');
        }
        await a.click('#leaveBtn');
        await b.waitForFunction(() => document.querySelectorAll('.video-item').length === 1);
        assert.equal(await b.locator('.telemetry-card').count(), 0);
        assert.deepEqual(errors, []);
        console.log('Leave cleanup OK. Observed candidate types:', [...observed].join(', '));
    } catch (err) {
        console.error('Candidate types:', [...observed], 'offers:', offers, 'errors:', errors);
        for (const p of pages) console.error(await p.locator('body').innerText());
        throw err;
    } finally {
        await Promise.all(browsers.map(browser => browser.close()));
        await io.close();
    }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
