// Keep only rolling RTT values and the latest formatted summary per connection.
const finite = Number.isFinite;
const ms = seconds => finite(seconds) ? (seconds * 1000).toFixed(1) + ' ms' : '—';
const percent = fraction => finite(fraction) ? (fraction * 100).toFixed(1) + '%' : '—';
function bitrate(bps) {
    if (!finite(bps)) return '—';
    return bps >= 1e6 ? (bps / 1e6).toFixed(2) + ' Mbps' : Math.round(bps / 1000) + ' kbps';
}

function delta(current, previous, key) {
    if (!previous || current.timestamp <= previous.timestamp || current.ssrc !== previous.ssrc) return null;
    const n = current[key] - previous[key];
    return finite(n) && n >= 0 ? n : null;
}

export function videoMetrics(current, previous, remote) {
    if (!current) return {};
    const incoming = current.type === 'inbound-rtp';
    const bytes = delta(current, previous, incoming ? 'bytesReceived' : 'bytesSent');
    const bps = bytes == null ? null : 8000 * bytes / (current.timestamp - previous.timestamp);
    const frames = delta(current, previous, incoming ? 'framesDecoded' : 'framesEncoded');
    const time = delta(current, previous, incoming ? 'totalDecodeTime' : 'totalEncodeTime');
    const cost = ms(frames && time != null ? time / frames : null);
    if (!incoming) {
        // RTCP feedback can lag behind local samples. Expire old reports.
        const recent = remote && current.timestamp - remote.timestamp < 10000 ? remote : null;
        return {
            up: bitrate(bps), encode: cost,
            remoteLoss: percent(recent?.fractionLost), remoteJitter: ms(recent?.jitter)
        };
    }
    const received = delta(current, previous, 'packetsReceived');
    const lost = delta(current, previous, 'packetsLost');
    // Late packets can reduce the cumulative loss count. Never show negative loss.
    const loss = received != null && lost != null && received + lost > 0 ? lost / (received + lost) : null;
    return {
        down: bitrate(bps), loss: percent(loss), jitter: ms(current.jitter), decode: cost,
        dropped: finite(current.framesDropped) ? current.framesDropped + ' 帧' : '—'
    };
}

// Both microphone and shared-system audio are Opus. Match their negotiated
// MID instead of taking the first audio report. Keep these values local.
export function voiceMetrics(report, previous, mid, sending, receiving) {
    if (mid == null || (!sending && !receiving)) return {};
    const rows = [...report.values()].filter(r => r.mid === mid && r.kind === 'audio');
    const tx = sending && rows.find(r => r.type === 'outbound-rtp');
    const rx = receiving && rows.find(r => r.type === 'inbound-rtp');
    const audioRate = (row, key) => {
        if (!row) return '—';
        const prev = previous?.get(row.id);
        const bytes = delta(row, prev, key);
        return bytes == null ? '—' : bitrate(bytes * 8000 / (row.timestamp - prev.timestamp));
    };
    const result = {
        voiceCodec: report.get(rx?.codecId ?? tx?.codecId)?.mimeType?.split('/')[1]?.toUpperCase() || '—',
        voiceRates: audioRate(tx, 'bytesSent') + ' / ' + audioRate(rx, 'bytesReceived')
    };
    if (!rx) return result;
    const prev = previous?.get(rx.id);
    const change = key => delta(rx, prev, key);
    const lost = change('packetsLost');
    const received = change('packetsReceived');
    const samples = change('totalSamplesReceived');
    const concealed = change('concealedSamples');
    const duration = change('jitterBufferDelay');
    const emitted = change('jitterBufferEmittedCount');
    return {
        ...result,
        voiceLoss: percent(lost != null && received != null && lost + received ? lost / (lost + received) : null),
        voiceJitter: ms(rx.jitter),
        voiceBuffer: ms(duration != null && emitted ? duration / emitted : null),
        concealment: percent(samples && concealed != null ? concealed / samples : null)
    };
}

export function pingSeries(history, now, seconds) {
    while (history.length && now - history[0].at > 30000) history.shift();
    if (finite(seconds)) history.push({ at: now, seconds });
    const peak = history.length ? Math.max(...history.map(sample => sample.seconds)) : null;
    const mean = history.length ? history.reduce((sum, sample) => sum + sample.seconds, 0) / history.length : null;
    const scale = Math.max(0.05, peak || 0);
    const path = history.map((sample, i) => {
        const start = !i || sample.at - history[i - 1].at > 2500;
        const x = 290 - (now - sample.at) * 290 / 30000;
        const y = 44 - 42 * sample.seconds / scale;
        return (start ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1) + (start ? 'h-0.1' : '');
    }).join(' ');
    return { ping: ms(seconds), mean: ms(mean), peak: ms(peak), path };
}

export class Telemetry {
    constructor(id) {
        this.name = '访客 ' + id.slice(0, 4);
        this.card = document.getElementById('telemetry-card').content.firstElementChild.cloneNode(true);
        this.history = [];
        this.fields = [...this.card.querySelectorAll('[data-value]')];
        document.getElementById('telemetry-list').appendChild(this.card);
    }

    update(pair, metrics) {
        if (this.pairId !== pair?.id) this.history = [];
        this.pairId = pair?.id;
        const latency = pair?.currentRoundTripTime;
        this.card.dataset.delay = !finite(latency) ? '' : latency >= 0.2 ? 'high' : latency >= 0.1 ? 'moderate' : 'low';
        this.values = {
            ...pingSeries(this.history, performance.now(), pair?.currentRoundTripTime),
            capacity: bitrate(pair?.availableOutgoingBitrate), ...metrics
        };
    }

    render(status, connected) {
        if (!connected) {
            this.values = null;
            this.history = [];
        }
        if (document.getElementById('telemetry').hidden) return;
        this.card.querySelector('.voice-stats').hidden = !this.values?.voiceRates;
        this.card.querySelector('.peer-name').textContent = this.name + ' · ' + status;
        for (const field of this.fields) {
            field.textContent = this.values?.[field.dataset.value] ?? '—';
        }
        this.card.querySelector('.ping-line').setAttribute('d', this.values?.path || '');
    }
}
