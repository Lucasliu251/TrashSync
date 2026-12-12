const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const DURATION = 600_000;
const HOUR = 3600_000;
const MAX_BYTES = 8 * 1024 * 1024;
const numberFields = [
    'intervalMs', 'pingMs', 'availableKbps', 'captureFps', 'encodeFps', 'sendFps', 'receiveFps',
    'decodeFps', 'playFps', 'upKbps', 'downKbps', 'targetKbps', 'queueMs', 'encodeMs', 'decodeMs',
    'bufferMs', 'jitterMs', 'lossPct', 'remoteLossPct', 'remoteJitterMs', 'freezeCount', 'freezeMs',
    'dropCount', 'retransmits', 'nackCount', 'pliCount', 'frameGapMs', 'lastFrameAgeMs',
    'sendWidth', 'sendHeight', 'receiveWidth', 'receiveHeight'
];
const codecs = ['H265', 'H264', 'VP8', 'VP9', 'AV1'];
const categories = {
    network: ['IPv4', 'IPv6'], protocol: ['udp', 'tcp'],
    ice: ['host', 'srflx', 'prflx'], limiter: ['none', 'cpu', 'bandwidth', 'other'],
    sendCodec: codecs, receiveCodec: codecs, quality: ['auto', '720p30', '1080p60', '1080p120', '4k60'],
    state: ['connecting', 'connected', 'recovering', 'failed']
};

function sanitize(sample) {
    const result = {};
    for (const key of numberFields) {
        const v = sample?.[key];
        if (Number.isFinite(v) && v >= 0 && v <= 1e7) result[key] = Math.round(v * 100) / 100;
    }
    for (const [key, values] of Object.entries(categories)) {
        if (values.includes(sample?.[key])) result[key] = sample[key];
    }
    for (const key of ['visible', 'sending', 'receiving', 'mic']) {
        if (typeof sample?.[key] === 'boolean') result[key] = sample[key];
    }
    return result;
}

// One writer per service. The directory is private and outside the web root.
function createLogStore(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let bucket, file, size, pending = 0;
    function rotate() {
        const current = Math.floor(Date.now() / HOUR);
        if (bucket === current) return;
        const next = path.join(dir, 'diagnostics-' + current + '.jsonl');
        const bytes = fs.statSync(next, { throwIfNoEntry: false })?.size || 0;
        for (const name of fs.readdirSync(dir)) {
            const match = /^diagnostics-(\d+)\.jsonl$/.exec(name);
            if (match && Number(match[1]) <= current - 24) fs.unlinkSync(path.join(dir, name));
        }
        bucket = current;
        file = next;
        size = bytes;
    }
    function cleanup() {
        try { rotate(); } catch { console.error('Diagnostic log rotation failed'); }
    }
    cleanup();
    const timer = setInterval(cleanup, 60_000);
    timer.unref();
    return {
        close: () => clearInterval(timer),
        write(record) {
            const line = JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n';
            const bytes = Buffer.byteLength(line);
            rotate();
            if (size + bytes > MAX_BYTES || pending >= 128) throw Error('Log capacity reached');
            size += bytes;
            pending++;
            return fs.promises.appendFile(file, line, { mode: 0o600 }).finally(() => { pending--; });
        }
    };
}

function installDiagnostics(socket, store) {
    const { data } = socket;
    let active, timer, lastStart = 0;
    function end(reason) {
        const session = active;
        if (!session) return;
        active = null;
        clearTimeout(timer);
        if (socket.connected) socket.emit('diagnostic-ended', reason);
        if (reason !== 'error') void save(session, { event: reason });
    }
    async function save(session, fields) {
        try {
            await store.write({ code: session.code, ...fields });
            return true;
        } catch {
            if (active === session) end('error');
            return false;
        }
    }
    socket.on('diagnostic-start', async ack => {
        if (typeof ack !== 'function') return;
        const now = Date.now();
        if (!data.room || !store || active || now - lastStart < 3000) return ack({ ok: false });
        lastStart = now;
        const session = active = { code: randomBytes(5).toString('hex').toUpperCase(), start: now, mark: 0 };
        timer = setTimeout(() => end('expired'), DURATION);
        timer.unref();
        const ok = await save(session, { event: 'start' });
        if (ok && active === session) ack({ ok, code: session.code, duration: DURATION });
        else ack({ ok: false });
    });
    socket.on('diagnostic-stop', () => end('stop'));
    socket.on('disconnect', () => end('disconnect'));
    socket.on('diagnostic-mark', async ack => {
        if (typeof ack !== 'function') return;
        const now = Date.now();
        if (!active || now - active.mark < 1000) return ack(false);
        active.mark = now;
        ack(await save(active, { event: 'mark' }));
    });
    socket.on('diagnostic-sample', message => {
        if (!active || !data.room) return;
        const link = data.links.get(message?.to);
        if (!link || link.generation !== message.generation) return;
        const now = Date.now();
        if (now - active.start >= DURATION) return end('expired');
        if (now - (link.lastSample || 0) < 800) return;
        link.lastSample = now;
        void save(active, { event: 'sample', pair: link.pair, ...sanitize(message.sample) });
    });
}

module.exports = { installDiagnostics, createLogStore, sanitize };
