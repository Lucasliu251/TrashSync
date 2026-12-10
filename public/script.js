const socket = io();
const byId = id => document.getElementById(id);
const peers = new Map();
const qualitySelect = byId('qualitySelect');
const shareButton = byId('toggleShareBtn');
const micButton = byId('toggleMicBtn');
const roomStatus = byId('room-status');
const localVideo = byId('localVideo');
const presets = {
    '720p30': [1280, 720, 30, 3_000_000],
    '1080p60': [1920, 1080, 60, 8_000_000],
    '1080p120': [1920, 1080, 120, 12_000_000],
    '4k60': [3840, 2160, 60, 16_000_000]
};
let roomId = '';
let joined = false;
let iceServers = [];
let screenStream = null;
let micStream = null;

function message(id, value) {
    const element = byId(id);
    element.textContent = value;
    element.classList.toggle('hidden', !value);
}

function reportMediaError(error) {
    console.warn('媒体操作失败', error);
    message('media-warning', '媒体操作失败：' + error.message);
}

function tracks() {
    return {
        video: screenStream?.getVideoTracks()[0] || null,
        screenAudio: screenStream?.getAudioTracks()[0] || null,
        mic: micStream?.getAudioTracks()[0] || null
    };
}

function syncSenders() {
    const current = tracks();
    return Promise.all([...peers.values()].map(peer => peer.link.setTracks(current)));
}

function captureConstraints() {
    const [width, height, frameRate] = presets[qualitySelect.value];
    return { width: { ideal: width, max: width }, height: { ideal: height, max: height },
        frameRate: { ideal: frameRate, max: frameRate } };
}

async function tuneSender(sender) {
    const params = sender.getParameters();
    if (!params.encodings?.length) return;
    const [, , fps, budget] = presets[qualitySelect.value];
    const limit = Math.floor(budget / Math.max(1, peers.size));
    const encoding = params.encodings[0];
    if (params.degradationPreference === 'balanced' &&
        encoding.maxBitrate === limit && encoding.maxFramerate === fps) return;
    params.degradationPreference = 'balanced';
    encoding.maxBitrate = limit;
    encoding.maxFramerate = fps;
    await sender.setParameters(params);
}

qualitySelect.onchange = async () => {
    try {
        const video = tracks().video;
        if (video) await video.applyConstraints(captureConstraints());
    } catch (error) { reportMediaError(error); }
    await syncSenders();
};

function publishStatus() {
    if (joined) socket.emit('update-status', { roomId, isSharing: Boolean(screenStream) });
}

function stopScreen() {
    if (!screenStream) return;
    screenStream.getTracks().forEach(track => track.stop());
    screenStream = null;
    localVideo.srcObject = null;
    byId('local-video-container').classList.remove('sharing');
    shareButton.textContent = '开始共享屏幕';
    shareButton.classList.remove('danger');
    publishStatus();
    syncSenders();
}

shareButton.onclick = async () => {
    if (screenStream) { stopScreen(); return; }
    shareButton.disabled = true;
    message('media-warning', '');
    try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
            video: captureConstraints(), audio: true
        });
        screenStream = stream;
        stream.getVideoTracks()[0].onended = () => {
            if (screenStream === stream) stopScreen();
        };
        localVideo.srcObject = stream;
        byId('local-video-container').classList.add('sharing');
        shareButton.textContent = '停止共享屏幕';
        shareButton.classList.add('danger');
        publishStatus();
        await syncSenders();
    } catch (error) { reportMediaError(error); }
    finally { shareButton.disabled = false; }
};

function stopMic() {
    micStream?.getTracks().forEach(track => track.stop());
    micStream = null;
    micButton.textContent = '开启麦克风';
    micButton.classList.remove('active');
    syncSenders();
}

micButton.onclick = async () => {
    if (micStream) { stopMic(); return; }
    micButton.disabled = true;
    message('media-warning', '');
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        micStream = stream;
        stream.getAudioTracks()[0].onended = () => {
            if (micStream === stream) stopMic();
        };
        micButton.textContent = '关闭麦克风';
        micButton.classList.add('active');
        await syncSenders();
    } catch (error) { reportMediaError(error); }
    finally { micButton.disabled = false; }
};

function bindPlayer(tile, audioPlayers) {
    const video = tile.querySelector('video');
    const mute = tile.querySelector('.mute-btn');
    const play = tile.querySelector('.play-btn');
    const blocked = new Set();
    let muted = true;
    const tryPlay = () => {
        for (const player of blocked) {
            if (!player.isConnected || !player.srcObject) blocked.delete(player);
        }
        for (const player of [video, ...(audioPlayers?.values() || [])]) {
            if (!player.srcObject) continue;
            if (player !== video) player.muted = muted;
            player.play().then(() => {
                blocked.delete(player);
                play?.classList.toggle('hidden', !blocked.size);
            }).catch(error => {
                if (error.name === 'AbortError' || !player.isConnected) return;
                blocked.add(player);
                play?.classList.remove('hidden');
                if (error.name !== 'NotAllowedError') reportMediaError(error);
            });
        }
    };
    if (play) play.onclick = tryPlay;
    mute.onclick = () => {
        muted = !muted;
        if (!audioPlayers) video.muted = muted;
        mute.textContent = muted ? '🔇' : '🔊';
        mute.title = muted ? '打开声音' : '静音';
        mute.setAttribute('aria-label', mute.title);
        tryPlay();
    };
    tile.querySelector('.fullscreen-btn').onclick = () => {
        if (video.requestFullscreen) video.requestFullscreen().catch(reportMediaError);
        else video.webkitRequestFullscreen?.();
    };
    return tryPlay;
}
bindPlayer(byId('local-video-container'));

function renderPeer(peer) {
    const pc = peer.link.pc;
    const failed = pc.iceConnectionState === 'failed' || pc.connectionState === 'failed';
    const connected = ['connected', 'completed'].includes(pc.iceConnectionState);
    const path = failed ? '直连失败，可换支持 IPv6 的网络或重试' :
        pc.iceConnectionState === 'disconnected' ? '直连中断' :
        connected ? (peer.route || 'P2P 已连接') : '正在检查直连路径';
    let reception = '对方未共享';
    if (peer.isSharing) {
        reception = !peer.receiving ? '等待新画面' : peer.playing ? '正在收帧' : '已解码，等待播放';
    }
    peer.tile.querySelector('summary').textContent = path + ' · ' + reception;
    peer.tile.querySelector('.retry-btn').classList.toggle('hidden', !failed && pc.iceConnectionState !== 'disconnected');
    peer.tile.querySelector('.candidates').textContent =
        '本端候选：' + ([...peer.localKinds].join('、') || '尚未观察到') +
        '\n对端候选：' + ([...peer.remoteKinds].join('、') || '尚未观察到');
    peer.tile.classList.toggle('sharing', peer.isSharing);
}

function attachTrack(peer, event) {
    const track = event.track;
    // An idle video receiver can keep a combined audio/video element from
    // starting. Play each audio receiver independently, including mic-only calls.
    if (track.kind === 'audio') {
        if (peer.audioPlayers.has(track.id)) return;
        const player = document.createElement('audio');
        player.muted = true;
        player.srcObject = new MediaStream([track]);
        peer.tile.append(player);
        peer.audioPlayers.set(track.id, player);
        track.onended = () => {
            player.srcObject = null;
            player.remove();
            peer.audioPlayers.delete(track.id);
        };
    } else if (peer.videoTrack !== track) {
        peer.videoTrack = track;
        track.onended = () => {
            if (peer.videoTrack === track) {
                peer.videoTrack = null;
                peer.video.srcObject = null;
            }
        };
        peer.video.srcObject = new MediaStream([track]);
    }
    track.onunmute = peer.tryPlay;
    peer.tryPlay();
}

function ensurePeer(id) {
    if (peers.has(id)) return peers.get(id);
    const tile = byId('remote-tile').content.firstElementChild.cloneNode(true);
    tile.id = 'container-' + id;
    const video = tile.querySelector('video');
    video.id = 'video-' + id;
    video.muted = true;
    tile.querySelector('.label').textContent = '访客 ' + id.slice(0, 4);
    tile.querySelector('.fps-counter').id = 'fps-' + id;
    byId('video-grid').append(tile);
    const audioPlayers = new Map();
    const peer = { tile, video, audioPlayers, tryPlay: bindPlayer(tile, audioPlayers),
        localKinds: new Set(), remoteKinds: new Set(), samples: new Map(), isSharing: false };
    peer.link = new TrashPeer({
        polite: socket.id > id, iceServers,
        sendSignal: signal => {
            if (socket.connected && peers.get(id) === peer) socket.emit('signal', { to: id, signal });
        },
        onTrack: event => attachTrack(peer, event),
        onState: () => renderPeer(peer),
        onError: error => {
            console.warn('对端协商或媒体设置失败', error);
            peer.tile.querySelector('.label').textContent = '访客 ' + id.slice(0, 4) + ' · ' + error.message;
        },
        onVideoSender: tuneSender
    });
    peer.link.pc.addEventListener('icecandidate', ({ candidate }) => {
        if (candidate?.type) peer.localKinds.add(describeCandidate(candidate));
        renderPeer(peer);
    });
    tile.querySelector('.retry-btn').onclick = () => peer.link.pc.restartIce();
    peers.set(id, peer);
    syncSenders();
    renderPeer(peer);
    return peer;
}

function removePeer(id) {
    const peer = peers.get(id);
    if (!peer) return;
    peers.delete(id);
    peer.link.close();
    peer.video.srcObject = null;
    for (const player of peer.audioPlayers.values()) player.srcObject = null;
    peer.tile.remove();
}

async function enterRoom() {
    if (!roomId || !socket.connected) return;
    const connectionId = socket.id;
    let iceWarning = '';
    roomStatus.textContent = '正在进房';
    try {
        const response = await fetch('/api/ice', { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const config = await response.json();
        if (connectionId !== socket.id) return;
        iceServers = config.iceServers;
    } catch (error) {
        if (connectionId !== socket.id) return;
        iceServers = [];
        iceWarning = 'STUN 配置暂不可用，仅尝试本机可见的直连地址。';
    }
    message('connection-warning', iceWarning);
    socket.timeout(5000).emit('join-room', roomId, (error, result) => {
        if (connectionId !== socket.id) return;
        if (error) {
            roomStatus.textContent = '正在重试进房';
            setTimeout(() => { if (connectionId === socket.id && !joined) enterRoom(); }, 1000);
            return;
        }
        if (!Array.isArray(result?.peers)) {
            roomStatus.textContent = '进房失败';
            message('connection-warning', '无法加入房间，请离开后重新输入房间号。');
            return;
        }
        joined = true;
        for (const member of result.peers) {
            const peer = ensurePeer(member.id);
            peer.isSharing = member.isSharing;
            renderPeer(peer);
        }
        roomStatus.textContent = '已进房 · 仅 P2P';
        publishStatus();
    });
}

byId('joinBtn').onclick = () => {
    roomId = byId('roomIdInput').value.trim();
    if (!roomId) { byId('roomIdInput').focus(); return; }
    byId('display-room-id').textContent = roomId;
    byId('setup-container').classList.add('hidden');
    byId('main-container').classList.remove('hidden');
    enterRoom();
};
byId('leaveBtn').onclick = () => location.reload();
socket.on('connect', enterRoom);
socket.on('disconnect', () => {
    joined = false;
    for (const id of peers.keys()) removePeer(id);
    roomStatus.textContent = '信令断开，正在重新进房';
});
socket.on('connect_error', () => { roomStatus.textContent = '信令暂不可用，正在重连'; });
socket.on('user-connected', id => ensurePeer(id));
socket.on('user-disconnected', id => { removePeer(id); syncSenders(); });
socket.on('user-status-updated', ({ userId, isSharing }) => {
    const peer = ensurePeer(userId);
    peer.isSharing = isSharing;
    renderPeer(peer);
});
socket.on('signal', ({ from, signal }) => {
    const peer = ensurePeer(from);
    if (typeof signal.candidate === 'string' && signal.candidate) {
        try {
            const candidate = new RTCIceCandidate(signal);
            if (candidate.type) peer.remoteKinds.add(describeCandidate(candidate));
        } catch (error) { console.warn('无法解析候选类型', error); }
    }
    peer.link.receive(signal);
});

let previousLocalFrames;
async function updateStats() {
    let upload = 0, download = 0;
    await Promise.all([...peers].map(async ([id, peer]) => {
        try {
            const report = await peer.link.pc.getStats();
            if (peers.get(id) !== peer) return;
            const sample = summarizeConnection(report, peer.samples);
            for (const kind of sample.localKinds) peer.localKinds.add(kind);
            for (const kind of sample.remoteKinds) peer.remoteKinds.add(kind);
            peer.samples = sample.samples;
            peer.receiving = sample.receiving;
            const position = peer.video.currentTime;
            peer.playing = !peer.video.paused && position > (peer.lastPlaybackTime || 0);
            peer.lastPlaybackTime = position;
            peer.route = sample.route;
            upload += sample.upload;
            download += sample.download;
            peer.tile.querySelector('.fps-counter').textContent =
                (peer.isSharing ? Math.round(sample.receivedFps) : 0) + ' FPS';
            renderPeer(peer);
        } catch (error) { if (peers.has(id)) console.warn('无法读取连接统计', error); }
    }));
    byId('upload-speed').textContent = (upload / 1024).toFixed(1) + ' KiB/s';
    byId('download-speed').textContent = (download / 1024).toFixed(1) + ' KiB/s';
    const frames = localVideo.getVideoPlaybackQuality?.().totalVideoFrames;
    const now = performance.now();
    const fps = previousLocalFrames?.stream === screenStream && screenStream && frames >= previousLocalFrames.frames
        ? (frames - previousLocalFrames.frames) * 1000 / (now - previousLocalFrames.time) : 0;
    byId('local-fps').textContent = Math.round(fps) + ' FPS';
    previousLocalFrames = { stream: screenStream, frames, time: now };
    setTimeout(updateStats, 1000);
}
updateStats();
