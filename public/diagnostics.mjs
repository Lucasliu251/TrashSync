const byId = id => document.getElementById(id);
const ms = value => Number.isFinite(value) ? value * 1000 : undefined;

function interval(r, previous) {
    const before = previous?.get(r?.id);
    const dt = r?.timestamp - before?.timestamp;
    function delta(key) {
        if (!(dt > 0) || before.ssrc !== r.ssrc) return;
        const n = r[key] - before[key];
        if (Number.isFinite(n) && n >= 0) return n;
    }
    return {
        dt, delta,
        rate: key => delta(key) * 1000 / dt,
        meanMs: (time, count) => delta(count) > 0 ? ms(delta(time) / delta(count)) : undefined
    };
}

// Keep the timing of frame presentation, never the frame contents.
function trackFrames(video) {
    let last, max = 0, handle;
    function frame(now) {
        if (last != null) max = Math.max(max, now - last);
        last = now;
        handle = video.requestVideoFrameCallback(frame);
    }
    handle = video.requestVideoFrameCallback(frame);
    return {
        sample() {
            const result = { frameGapMs: max || undefined, lastFrameAgeMs: last == null ? undefined : performance.now() - last };
            max = 0;
            return result;
        },
        stop() { video.cancelVideoFrameCallback(handle); }
    };
}

export function performanceSample(report, previous, pair, playback, sending, receiving) {
    const rows = [...report.values()];
    const video = type => rows.find(r => r.kind === 'video' && r.type === type);
    const codec = r => report.get(r?.codecId)?.mimeType?.split('/')[1].toUpperCase();
    const local = report.get(pair?.localCandidateId);
    const out = { pingMs: ms(pair?.currentRoundTripTime), availableKbps: pair?.availableOutgoingBitrate / 1000,
        protocol: local?.protocol, ice: local?.candidateType };
    const tx = sending && video('outbound-rtp');
    if (tx) {
        const { rate, meanMs, delta, dt } = interval(tx, previous);
        const source = report.get(tx.mediaSourceId);
        const remote = report.get(tx.remoteId);
        Object.assign(out, {
            intervalMs: dt, captureFps: interval(source, previous).rate('frames'),
            encodeFps: rate('framesEncoded'), sendFps: rate('framesSent'),
            sendWidth: tx.frameWidth, sendHeight: tx.frameHeight, sendCodec: codec(tx),
            upKbps: rate('bytesSent') * .008, targetKbps: tx.targetBitrate / 1000,
            encodeMs: meanMs('totalEncodeTime', 'framesEncoded'),
            queueMs: meanMs('totalPacketSendDelay', 'packetsSent'),
            retransmits: delta('retransmittedPacketsSent'), limiter: tx.qualityLimitationReason
        });
        if (remote && tx.timestamp - remote.timestamp < 10000) {
            out.remoteLossPct = remote.fractionLost * 100;
            out.remoteJitterMs = ms(remote.jitter);
        }
    }
    const rx = receiving && video('inbound-rtp');
    if (rx) {
        const { rate, meanMs, delta, dt } = interval(rx, previous);
        const lost = delta('packetsLost');
        const total = lost + delta('packetsReceived');
        Object.assign(out, {
            intervalMs: dt, playFps: playback, receiveFps: rate('framesReceived'), decodeFps: rate('framesDecoded'),
            receiveWidth: rx.frameWidth, receiveHeight: rx.frameHeight, receiveCodec: codec(rx),
            downKbps: rate('bytesReceived') * .008, lossPct: total > 0 ? lost * 100 / total : undefined,
            jitterMs: ms(rx.jitter), bufferMs: meanMs('jitterBufferDelay', 'jitterBufferEmittedCount'),
            decodeMs: meanMs('totalDecodeTime', 'framesDecoded'), dropCount: delta('framesDropped'),
            freezeCount: delta('freezeCount'), freezeMs: ms(delta('totalFreezesDuration')),
            nackCount: delta('nackCount'), pliCount: delta('pliCount')
        });
    }
    return out;
}

export function setupDiagnostics(socket, peers) {
    const toggle = byId('diag-toggle');
    const status = byId('diag-status');
    const mark = byId('diag-mark');
    const code = byId('diag-code');
    let active = false, deadline = 0, timer;
    function hideTracker(peer) {
        peer.tracker?.stop();
        peer.tracker = null;
    }
    function countdown() {
        const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        if (!seconds) {
            if (socket.connected) socket.emit('diagnostic-stop');
            return finish('诊断已结束');
        }
        status.textContent = (peers.size ? '正在记录' : '等待成员加入') + ' · 剩余 ' +
            Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
    }
    function finish(text) {
        active = false;
        clearInterval(timer);
        for (const peer of peers.values()) hideTracker(peer);
        toggle.disabled = false;
        toggle.textContent = '开启诊断';
        byId('telemetry-toggle').classList.remove('recording');
        mark.hidden = true;
        status.textContent = text;
    }
    toggle.onclick = () => {
        if (!socket.connected) return finish('等待房间重新连接');
        if (active) {
            socket.emit('diagnostic-stop');
            return finish('已停止记录');
        }
        toggle.disabled = true;
        const session = socket.id;
        socket.timeout(5000).emit('diagnostic-start', (err, result) => {
            if (!socket.connected || socket.id !== session) return;
            if (err || !result?.ok) {
                socket.emit('diagnostic-stop');
                return finish('未能开启，请稍后重试');
            }
            active = true;
            deadline = Date.now() + result.duration;
            code.textContent = result.code;
            code.hidden = mark.hidden = toggle.disabled = false;
            toggle.textContent = '停止诊断';
            byId('telemetry-toggle').classList.add('recording');
            countdown();
            timer = setInterval(countdown, 1000);
        });
    };
    mark.onclick = () => {
        if (!active || !socket.connected) return;
        mark.disabled = true;
        socket.timeout(4000).emit('diagnostic-mark', (err, ok) => {
            mark.textContent = !err && ok ? '已标记' : '未标记';
            setTimeout(() => { mark.textContent = '标记卡顿'; mark.disabled = false; }, 1500);
        });
    };
    code.onclick = async () => {
        try {
            await navigator.clipboard.writeText(code.textContent);
            status.textContent = '诊断编号已复制';
        } catch { window.getSelection().selectAllChildren(code); }
    };
    socket.on('diagnostic-ended', reason => {
        if (reason === 'error') finish('日志写入失败，已停止');
        else if (active) finish('诊断已结束');
    });
    socket.on('disconnect', () => {
        if (active || toggle.disabled) finish('连接中断，重新入房后可再次开启');
    });
    return {
        remove: hideTracker,
        sample(peer, context, report, pair, played) {
            if (!active || !socket.connected || peer.closed) return;
            const { id, generation, sharing } = peer.info;
            const sample = { ...context, state: peer.state, receiving: sharing, visible: !document.hidden };
            const video = peer.tile.querySelector('video');
            if (sharing && sample.visible && peer.state === 'connected' && video.requestVideoFrameCallback) {
                peer.tracker ??= trackFrames(video);
                Object.assign(sample, peer.tracker.sample());
            } else hideTracker(peer);
            if (report) Object.assign(sample, performanceSample(report, peer.last, pair, played, context.sending, sharing));
            socket.volatile.emit('diagnostic-sample', { to: id, generation, sample });
        }
    };
}
