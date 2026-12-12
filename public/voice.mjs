// Settings for the microphone transceiver only. Opus uses a 48 kHz RTP
// clock even when the physical microphone runs at a different sample rate.
export const VOICE_BITRATE = 80000;

export function microphoneConstraints(mode, deviceId) {
    const enhance = mode !== 'headset';
    return {
        channelCount: { ideal: 1 },
        sampleRate: { ideal: 48000 },
        echoCancellation: { ideal: enhance },
        noiseSuppression: { ideal: enhance },
        autoGainControl: { ideal: enhance },
        ...(deviceId ? { deviceId: { exact: deviceId } } : {})
    };
}

export function preferOpus(transceiver, protect) {
    const codecs = globalThis.RTCRtpReceiver?.getCapabilities?.('audio')?.codecs;
    if (!transceiver.setCodecPreferences || !codecs?.some(c => c.mimeType.toLowerCase() === 'audio/opus')) return;
    // RFC 2198 redundant Opus carries a previous frame as well. Remove RED
    // entirely on opt-out, so either endpoint can limit its data usage.
    const useRed = protect && globalThis.RTCRtpSender?.getCapabilities?.('audio')?.codecs
        .some(c => c.mimeType.toLowerCase() === 'audio/red');
    const preference = ['audio/red', 'audio/opus'];
    const rank = codec => {
        const index = preference.indexOf(codec.mimeType.toLowerCase());
        return index === -1 ? preference.length : index;
    };
    const allowed = codecs.filter(c => useRed || c.mimeType.toLowerCase() !== 'audio/red');
    try { transceiver.setCodecPreferences(allowed.sort((a, b) => rank(a) - rank(b))); }
    catch { /* Keep the browser's full default list on older engines. */ }
}

// RFC 7587 parameters express the local decoder's receive preferences. Only
// change the copy sent to the peer, never override a remote receiver's limits.
export function voiceDescription(description, mid) {
    if (mid == null) return description;
    const sections = description.sdp.split(/(?=^m=)/m);
    for (const [index, section] of sections.entries()) {
        if (!section.startsWith('m=audio ') || section.startsWith('m=audio 0 ')) continue;
        const lines = section.split('\r\n');
        if (!lines.includes('a=mid:' + mid)) continue;
        const map = lines.findIndex(line => /^a=rtpmap:\d+ opus\/48000\/2$/i.test(line));
        if (map < 0) return description;
        const payload = lines[map].split(/[: ]/)[1];
        const prefix = 'a=fmtp:' + payload + ' ';
        const fmtp = lines.findIndex(line => line.startsWith(prefix));
        const options = new Map();
        if (fmtp >= 0) {
            for (const part of lines[fmtp].slice(prefix.length).split(';')) {
                const key = part.split('=')[0].trim().toLowerCase();
                if (key) options.set(key, part.trim());
            }
        }
        const previous = Number(options.get('maxaveragebitrate')?.split('=')[1]);
        const cap = previous >= 6000 ? Math.min(VOICE_BITRATE, previous) : VOICE_BITRATE;
        options.set('maxaveragebitrate', 'maxaveragebitrate=' + cap);
        options.set('stereo', 'stereo=0');
        options.set('usedtx', 'usedtx=0');
        // Never claim FEC support if the browser explicitly disabled it.
        if (!options.has('useinbandfec')) options.set('useinbandfec', 'useinbandfec=1');
        const line = prefix + [...options.values()].join(';');
        if (fmtp < 0) lines.splice(map + 1, 0, line);
        else lines[fmtp] = line;
        sections[index] = lines.join('\r\n');
        return { type: description.type, sdp: sections.join('') };
    }
    return description;
}

export async function configureVoiceSender(sender) {
    // Read fresh transaction IDs for each attempt. A browser without priority
    // support should still carry voice and never trigger a connection retry.
    for (const settings of [
        { maxBitrate: VOICE_BITRATE, priority: 'high', networkPriority: 'high' },
        { maxBitrate: VOICE_BITRATE }
    ]) {
        try {
            const parameters = sender.getParameters();
            if (!parameters.encodings?.length) return;
            Object.assign(parameters.encodings[0], settings);
            await sender.setParameters(parameters);
            return;
        } catch { /* Retry with the portable subset, then allow native adaptation. */ }
    }
}
