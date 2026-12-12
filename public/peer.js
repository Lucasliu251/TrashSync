import { configureVoiceSender, preferOpus, voiceDescription } from './voice.mjs';

// All routes are direct. Keep LAN and IPv6 candidates alongside STUN mappings.
const endpoints = {
    mi: 'stun:stun.miwifi.com:3478',
    cf: 'stun:stun.cloudflare.com:3478',
    google: 'stun:stun.l.google.com:19302'
};

const slots = ['video', 'screenAudio', 'mic'];
const CONNECT_TIMEOUT = 16000;
const DISCONNECT_GRACE = 5000;

// Prefer hardware-friendly codecs only when this browser can both send and
// receive them. Keep the full browser list (including retransmission and FEC).
function preferVideoCodecs(transceiver) {
    if (!transceiver.setCodecPreferences || !RTCRtpReceiver.getCapabilities || !RTCRtpSender.getCapabilities) return;
    const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
    const send = RTCRtpSender.getCapabilities('video')?.codecs;
    if (!codecs || !send) return;
    const preferred = ['video/h265', 'video/h264'].filter(type =>
        send.some(codec => codec.mimeType.toLowerCase() === type));
    const rank = codec => {
        const index = preferred.indexOf(codec.mimeType.toLowerCase());
        return index < 0 ? preferred.length : index;
    };
    try { transceiver.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b))); }
    catch { /* Keep the native codec order when custom ordering is unsupported. */ }
}

// Chromium starts probing with a low estimate even on fast links. This
// optional SDP hint affects startup only. Never force a minimum send rate.
function startupDescription(signal, bitrate) {
    const kbps = Math.min(2500, Math.floor(bitrate / 1000));
    const sections = signal.sdp.split(/(?=^m=)/m);
    const index = sections.findIndex(section => section.startsWith('m=video '));
    if (index < 0) return signal;
    const lines = sections[index].split('\r\n');
    const payloads = lines.flatMap(line => {
        const match = /^a=rtpmap:(\d+) (?:H26[45]|VP[89]|AV1)\/90000$/i.exec(line);
        return match ? [match[1]] : [];
    });
    for (const id of payloads) {
        const fmtp = lines.findIndex(line => line.startsWith('a=fmtp:' + id + ' '));
        const hint = 'x-google-start-bitrate=' + kbps;
        if (fmtp < 0) {
            const rtp = lines.findIndex(line => line.startsWith('a=rtpmap:' + id + ' '));
            lines.splice(rtp + 1, 0, 'a=fmtp:' + id + ' ' + hint);
        } else if (!lines[fmtp].includes('x-google-start-bitrate=')) {
            lines[fmtp] += ';' + hint;
        }
    }
    sections[index] = lines.join('\r\n');
    return { type: signal.type, sdp: sections.join('') };
}

export class Peer {
    constructor(info, route, actions) {
        this.info = info;
        this.actions = actions;
        this.stream = new MediaStream();
        this.state = 'connecting';
        this.queue = Promise.resolve();
        this.pending = [];
        this.senders = [];
        this.mapped = false;
        const urls = route === 'auto' ? Object.values(endpoints) : [endpoints[route]];
        const pc = this.pc = new RTCPeerConnection({
            iceServers: urls.map(urls => ({ urls })),
            bundlePolicy: 'max-bundle'
        });

        pc.onicecandidate = ({ candidate }) => {
            if (!candidate || this.closed) return;
            if (candidate.type === 'srflx') this.mapped = true;
            actions.send(candidate.toJSON());
        };
        pc.ontrack = ({ track, transceiver }) => {
            if (this.closed) return;
            const slot = slots[pc.getTransceivers().indexOf(transceiver)];
            if (track.kind === 'video') this.stream.addTrack(track);
            // Voice must play even if the video track never receives a frame.
            const play = () => { if (!this.closed) actions.play(track, slot); };
            track.onunmute = play;
            if (!track.muted) play();
        };
        pc.onconnectionstatechange = pc.oniceconnectionstatechange = () => {
            if (this.closed) return;
            if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
                this.waitForRecovery(1200);
            } else if (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected') {
                this.waitForRecovery(DISCONNECT_GRACE);
            } else if (pc.connectionState === 'connected' &&
                       ['connected', 'completed'].includes(pc.iceConnectionState)) {
                if (this.state === 'connected') return;
                clearTimeout(this.timer);
                this.state = 'connected';
                actions.changed();
                this.stableTimer = setTimeout(() => {
                    info.attempt = 0;
                    actions.stable();
                }, 5000);
            }
        };
        this.timer = setTimeout(() => this.retry(), CONNECT_TIMEOUT);

        // The offerer reserves all three slots even in an empty meeting.
        // Later start/stop operations never need competing SDP offers.
        if (info.offerer) {
            pc.onnegotiationneeded = () => this.run(async () => {
                if (pc.localDescription) return;
                await pc.setLocalDescription(await pc.createOffer());
                if (!this.closed) actions.send(voiceDescription(pc.localDescription.toJSON(), this.voice?.mid));
            });
            this.senders = slots.map(slot => {
                const t = pc.addTransceiver(slot === 'video' ? 'video' : 'audio', { direction: 'sendrecv' });
                this.prepare(t, slot);
                return t.sender;
            });
        }
    }

    prepare(transceiver, slot) {
        if (slot === 'video') preferVideoCodecs(transceiver);
        if (slot === 'mic') {
            this.voice = transceiver;
            preferOpus(transceiver, this.actions.protectVoice);
        }
    }

    run(task) {
        this.queue = this.queue.then(() => {
            if (!this.closed) return task();
        }).catch(() => {
            if (!this.closed) this.waitForRecovery(1200);
        });
    }

    receive(signal) {
        this.run(async () => {
            const { pc } = this;
            if (typeof signal.candidate === 'string') {
                if (pc.remoteDescription) await this.addCandidate(signal);
                else this.pending.push(signal);
                return;
            }
            const description = /Chrom(e|ium)\//.test(navigator.userAgent) ?
                startupDescription(signal, this.actions.media().maxBitrate) : signal;
            try {
                await pc.setRemoteDescription(description);
            } catch (error) {
                if (description === signal || this.closed) throw error;
                await pc.setRemoteDescription(signal);
            }
            if (this.closed) return;
            for (const candidate of this.pending) await this.addCandidate(candidate);
            this.pending = [];
            if (signal.type === 'offer') {
                this.senders = pc.getTransceivers().map((transceiver, index) => {
                    this.prepare(transceiver, slots[index]);
                    transceiver.direction = 'sendrecv';
                    return transceiver.sender;
                });
                await pc.setLocalDescription(await pc.createAnswer());
                if (!this.closed) this.actions.send(voiceDescription(pc.localDescription.toJSON(), this.voice?.mid));
            }
            this.syncTracks();
        });
    }

    async addCandidate(candidate) {
        // One unusable interface should not discard the rest of the candidates.
        try { await this.pc.addIceCandidate(candidate); } catch { /* ICE timeout handles total failure */ }
    }

    syncTracks() {
        this.run(async () => {
            if (!this.pc.remoteDescription) return;
            const { tracks, maxBitrate, maxFramerate } = this.actions.media();
            for (const [i, sender] of this.senders.entries()) {
                const track = tracks[slots[i]] || null;
                if (sender.track === track) continue;
                await sender.replaceTrack(track);
                if (track && sender === this.voice?.sender) await configureVoiceSender(sender);
            }
            const video = this.senders[0];
            if (!video?.track) return;
            const params = video.getParameters();
            if (!params.encodings?.length) return;
            Object.assign(params.encodings[0], { maxBitrate, maxFramerate });
            params.degradationPreference = 'maintain-framerate';
            try {
                await video.setParameters(params);
            } catch {
                // Some engines reject frame-rate controls but accept a bitrate cap.
                const fallback = video.getParameters();
                fallback.encodings[0].maxBitrate = maxBitrate;
                try { await video.setParameters(fallback); }
                catch { this.actions.unsupported(); }
            }
        });
    }

    waitForRecovery(delay) {
        if (this.state === 'recovering' || this.state === 'failed') return;
        clearTimeout(this.stableTimer);
        clearTimeout(this.timer);
        this.state = 'recovering';
        this.actions.changed();
        this.timer = setTimeout(() => this.retry(), delay);
    }

    retry(manual = false) {
        if (this.closed) return;
        clearTimeout(this.timer);
        clearTimeout(this.stableTimer);
        if (manual || this.info.attempt < 2) this.actions.retry(manual);
        else {
            this.state = 'failed';
            this.actions.changed();
        }
    }

    close() {
        this.closed = true;
        clearTimeout(this.timer);
        clearTimeout(this.stableTimer);
        this.pc.close();
    }
}
