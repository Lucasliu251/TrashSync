function addressFamily(address) {
    if (/^::ffff:(?:\d+\.){3}\d+$/i.test(address)) return 'IPv4';
    if (address?.includes(':')) return 'IPv6';
    if (/^\d+\.\d+\.\d+\.\d+$/.test(address)) return 'IPv4';
    if (/\.local\.?$/i.test(address)) return 'mDNS';
    return '地址隐藏';
}

function describeCandidate(candidate) {
    return [candidate.candidateType || candidate.type, addressFamily(candidate.address)].join(' ');
}

function summarizeConnection(report, previous) {
    let selected;
    let browserSelected;
    const localKinds = new Set();
    const remoteKinds = new Set();
    let receivedFps = 0;
    let upload = 0;
    let download = 0;
    let receiving = false;
    const samples = new Map();
    for (const entry of report.values()) {
        if (entry.type === 'transport' && entry.selectedCandidatePairId) {
            selected = report.get(entry.selectedCandidatePairId);
        }
        if (entry.type === 'candidate-pair' && entry.selected) browserSelected = entry;
        if (entry.type === 'local-candidate') localKinds.add(describeCandidate(entry));
        if (entry.type === 'remote-candidate') remoteKinds.add(describeCandidate(entry));
        const outbound = entry.type === 'outbound-rtp';
        if ((!outbound && entry.type !== 'inbound-rtp') || entry.kind !== 'video') continue;
        const bytes = outbound ? entry.bytesSent : entry.bytesReceived;
        const frames = entry.framesDecoded;
        samples.set(entry.id, { bytes, frames, time: entry.timestamp });
        const last = previous.get(entry.id);
        if (!last || entry.timestamp <= last.time || bytes < last.bytes) continue;
        const seconds = (entry.timestamp - last.time) / 1000;
        const bytesPerSecond = (bytes - last.bytes) / seconds;
        if (outbound) upload += bytesPerSecond;
        else {
            download += bytesPerSecond;
            const fps = frames != null && last.frames != null
                ? Math.max(0, frames - last.frames) / seconds : (entry.framesPerSecond || 0);
            receiving ||= fps > 0;
            receivedFps += fps;
        }
    }

    let route = '';
    selected ??= browserSelected;
    if (selected) {
        const local = report.get(selected.localCandidateId);
        const remote = report.get(selected.remoteCandidateId);
        const families = [local, remote].map(c => addressFamily(c?.address));
        const numeric = [...new Set(families.filter(f => f === 'IPv4' || f === 'IPv6'))];
        route = local?.candidateType === 'relay' || remote?.candidateType === 'relay'
            ? '检测到中继候选' : 'P2P · ' + (numeric.length === 1 ? numeric[0] : '地址族未知');
    }
    return { route, receiving, receivedFps, samples, upload, download, localKinds, remoteKinds };
}
