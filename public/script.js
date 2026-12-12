import { setupDiagnostics } from './diagnostics.mjs';
import { Peer } from './peer.js';
import { microphoneConstraints } from './voice.mjs';
import { Telemetry, videoMetrics, voiceMetrics } from './telemetry.mjs';

const byId = id => document.getElementById(id);
const socket = io({ autoConnect: false, reconnectionDelayMax: 5000 });
const peers = new Map();
const diagnostics = setupDiagnostics(socket, peers);
const localVideo = byId('localVideo');
const shareBtn = byId('toggleShareBtn');
const micBtn = byId('toggleMicBtn');
const voiceMode = byId('voiceMode');
const micInput = byId('micInput');
const micStatus = byId('mic-status');
const quality = byId('qualitySelect');
const route = byId('stunSelect');
const retryBtn = byId('retryBtn');
const input = byId('roomIdInput');
const joinBtn = byId('joinBtn');
let room = '';
let joined = false;
let entered = false;
let screen = null;
let mic = null;

function showMessage(id, text = '') {
    const el = byId(id);
    el.textContent = text;
    el.classList.toggle('hidden', !text);
}

const panels = [...document.querySelectorAll('.panel')];
function setPanel(active) {
    for (const panel of panels) {
        panel.hidden = panel !== active;
        const button = byId(panel.id + '-toggle');
        button.setAttribute('aria-expanded', String(!panel.hidden));
    }
    render();
}

for (const panel of panels) {
    const toggle = byId(panel.id + '-toggle');
    toggle.onclick = () => setPanel(panel.hidden ? panel : null);
    panel.querySelector('.close').onclick = () => {
        setPanel(null);
        toggle.focus();
    };
}
document.addEventListener('keydown', event => {
    const open = panels.find(panel => !panel.hidden);
    if (event.key === 'Escape' && open && !document.fullscreenElement) open.querySelector('.close').click();
});
byId('help-button').onclick = () => byId('help').showModal();
byId('help').querySelector('.close').onclick = () => byId('help').close();
byId('random').onclick = () => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const code = Array.from(crypto.getRandomValues(new Uint8Array(10)), n => alphabet[n % alphabet.length]).join('');
    input.value = code.slice(0, 5) + '-' + code.slice(5);
    showMessage('entry-status');
    input.focus();
};
let toastTimer;
async function copyRoom() {
    const toast = byId('toast');
    try {
        await navigator.clipboard.writeText(room);
        toast.textContent = '已复制房间号';
    } catch {
        const selection = window.getSelection();
        selection.selectAllChildren(byId('display-room-id'));
        toast.textContent = '请手动复制已选中的房间号';
    }
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 2400);
}
for (const id of ['room-info', 'invite', 'members-invite']) byId(id).onclick = copyRoom;

function setIcon(button, name) {
    button.querySelector('use').setAttribute('href', '#i-' + name);
}

function updateStage() {
    const count = byId('video-grid').querySelectorAll('.sharing').length;
    byId('waiting').hidden = count > 0;
    byId('video-grid').classList.toggle('multiple', count > 1);
    byId('self-state').textContent = (screen ? '正在共享' : '未共享') + (mic ? ' · 麦克风开启' : '');
}

function peerStatus(peer) {
    if (peer.state === 'connecting') {
        return peer.info.attempt ? `重试 ${peer.info.attempt}/2` : '正在直连';
    }
    if (peer.state === 'recovering') return '网络波动';
    if (peer.state === 'failed') return '直连失败';
    return peer.path || '已直连';
}

function render() {
    const all = [...peers.values()];
    byId('telemetry-empty').hidden = all.length > 0;
    const failed = all.filter(p => p.state === 'failed');
    const connected = all.filter(p => p.state === 'connected').length;
    const pending = all.find(p => p.state === 'connecting' || p.state === 'recovering');
    const progress = pending ? peerStatus(pending) : '';
    const summary = `已直连 ${connected}/${all.length}`;
    byId('room-status').textContent = !joined ? '重新入房中…' :
        !all.length ? '等待成员加入' : !connected && pending ? progress : summary;
    byId('room-status').classList.toggle('pending', !joined || connected < all.length);
    byId('member-count').textContent = all.length + 1;
    const voice = mic || all.some(p => p.info.mic);
    byId('waiting-title').textContent = !joined ? '正在重新连接' : !all.length ? '等待朋友加入' :
        !connected ? '等待建立直连' : voice ? '语音通话中' : '等待共享屏幕';
    byId('waiting-description').textContent = all.length ?
        '可以直接开麦聊天，也可以共享屏幕。' : '复制房间号邀请朋友，开麦或共享屏幕。';
    retryBtn.disabled = !joined || !all.length;
    retryBtn.querySelector('span').textContent = all.length && connected === all.length ? '重新选路' : '重试连接';
    for (const p of all) {
        const { tile, info, state } = p;
        const label = peerStatus(p);
        const ping = p.telemetry.values?.ping;
        p.telemetry.render(label, state === 'connected');
        const suffix = state === 'connected' && ping && ping !== '—' ? ' · Ping ' + ping : '';
        tile.querySelector('.label').textContent = `访客 ${info.id.slice(0, 4)} · ${label}${suffix}`;
        tile.classList.toggle('sharing', info.sharing && state === 'connected');
        p.member.querySelector('small').textContent = (state === 'connected' ?
            (info.sharing ? '正在共享' : '未共享') + (info.mic ? ' · 已开麦' : '') : label) + suffix;
    }
    updateStage();
    if (!joined) showMessage('connection-warning', '房间连接中断，正在自动重连。已开启的共享和麦克风会在入房后恢复。');
    else if (failed.length) {
        const detail = failed.some(p => !p.mapped) ? '未收到 STUN 映射候选，请检查网络或切换 STUN 线路。' : '当前 NAT 或防火墙可能限制了直连。';
        showMessage('connection-warning', `${failed.length} 位成员直连失败。${detail} 可尝试双方启用 IPv6 或一方改用手机热点，再到「设置」中重试。`);
    } else showMessage('connection-warning');
}

function removePeer(id) {
    const peer = peers.get(id);
    if (!peer) return;
    diagnostics.remove(peer);
    peer.close();
    peer.tile.querySelector('video').srcObject = null;
    for (const audio of peer.tile.querySelectorAll('audio')) audio.srcObject = null;
    peer.tile.remove();
    refreshPlaybackNotice();
    peer.member.remove();
    peer.telemetry.card.remove();
    peers.delete(id);
}

function disconnected() {
    joined = false;
    byId('join-time').textContent = '';
    for (const id of peers.keys()) removePeer(id);
    if (entered) render();
    else {
        joinBtn.disabled = false;
        showMessage('entry-status', '无法连接房间服务，正在重试…');
    }
}

function join() {
    if (!room || joined) return;
    const session = socket.id;
    const start = performance.now();
    socket.timeout(7000).emit('join-room', { name: room, sharing: !!screen, mic: !!mic }, (err, result) => {
        if (!socket.connected || socket.id !== session) return;
        if (err) {
            socket.disconnect().connect();
            return;
        }
        if (!result?.ok) {
            socket.disconnect();
            if (screen) stopScreen();
            if (mic) stopMic();
            entered = false;
            byId('setup-container').classList.remove('hidden');
            byId('main-container').classList.add('hidden');
            showMessage('entry-status', result?.error || '加入失败，请刷新后重试');
            joinBtn.disabled = false;
            return;
        }
        joined = entered = true;
        byId('join-time').textContent = '入房响应 ' + Math.round(performance.now() - start) + ' ms';
        byId('display-room-id').textContent = room;
        byId('room-info').title = '复制房间号 ' + room;
        byId('setup-container').classList.add('hidden');
        byId('main-container').classList.remove('hidden');
        render();
    });
}

joinBtn.onclick = () => {
    if (!input.value.trim()) return showMessage('entry-status', '请输入房间号');
    if (!window.RTCPeerConnection) return showMessage('entry-status', '当前浏览器不支持 WebRTC，请使用新版 Chrome、Edge 或 Safari。');
    room = input.value.trim();
    joinBtn.disabled = true;
    showMessage('entry-status', '正在加入房间…');
    socket.connect();
};
input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) joinBtn.click(); };
socket.on('connect', join);
socket.on('disconnect', disconnected);
socket.on('connect_error', disconnected);
byId('leaveBtn').onclick = () => {
    socket.disconnect();
    if (screen) stopScreen();
    if (mic) stopMic();
    location.reload();
};

function refreshPlaybackNotice() {
    byId('enable-audio').hidden = !document.querySelector('audio[data-blocked]');
}

async function playAudio(audio) {
    try {
        await audio.play();
        delete audio.dataset.blocked;
    } catch (error) {
        if (error.name === 'NotAllowedError') audio.dataset.blocked = 'true';
    }
    refreshPlaybackNotice();
}

byId('enable-audio').onclick = () => {
    for (const audio of document.querySelectorAll('audio[data-blocked]')) playAudio(audio);
};

function setupControls(tile, memberMute) {
    const video = tile.querySelector('video');
    const mute = tile.querySelector('.mute-btn');
    function updateMute() {
        for (const button of [mute, memberMute].filter(Boolean)) {
            setIcon(button, video.muted ? 'mute' : 'sound');
            button.title = video.muted ? '解除静音' : '静音';
            button.setAttribute('aria-label', button.title);
        }
    }
    updateMute();
    mute.onclick = () => {
        video.muted = !video.muted;
        updateMute();
        for (const audio of tile.querySelectorAll('audio')) {
            audio.muted = video.muted;
            if (!audio.muted) playAudio(audio);
            else delete audio.dataset.blocked;
        }
        refreshPlaybackNotice();
        if (video.srcObject?.getVideoTracks().length) video.play().catch(() => {});
    };
    if (memberMute) memberMute.onclick = () => mute.click();
    tile.querySelector('.fullscreen-btn').onclick = () => {
        if (video.requestFullscreen) video.requestFullscreen().catch(() => {});
        else video.webkitEnterFullscreen?.();
    };
    return (track, slot) => {
        if (track.kind === 'video') {
            video.play().catch(() => {});
            return;
        }
        // One player per negotiated audio slot. Neither depends on the
        // visibility, autoplay state or presence of the screen video.
        let audio = tile.querySelector('audio[data-slot="' + slot + '"]');
        if (!audio) {
            audio = document.createElement('audio');
            audio.dataset.slot = slot;
            audio.muted = video.muted;
            tile.appendChild(audio);
        }
        if (audio.srcObject?.getAudioTracks()[0] !== track) audio.srcObject = new MediaStream([track]);
        playAudio(audio);
    };
}
setupControls(byId('local-video-container'));

const presets = {
    auto: [1920, 1080, 30, 3],
    '720p30': [1280, 720, 30, 4],
    '1080p60': [1920, 1080, 60, 20],
    '1080p120': [1920, 1080, 120, 30],
    '4k60': [3840, 2160, 60, 40]
};

function constraints() {
    const [width, height, frameRate] = presets[quality.value];
    const target = value => ({ ideal: value, max: value });
    return { width: target(width), height: target(height), frameRate: target(frameRate) };
}

function media() {
    const [, , maxFramerate, mbps] = presets[quality.value];
    return {
        tracks: {
            video: screen?.getVideoTracks()[0],
            screenAudio: screen?.getAudioTracks()[0],
            mic: mic?.getAudioTracks()[0]
        },
        maxFramerate,
        maxBitrate: quality.value === 'auto' ?
            Math.max(600000, Math.floor(mbps * 1e6 / Math.max(1, peers.size))) : mbps * 1e6
    };
}

function refreshTracks() {
    updateStage();
    for (const peer of peers.values()) peer.syncTracks();
}

quality.onchange = async () => {
    showMessage('media-warning');
    try { await screen?.getVideoTracks()[0].applyConstraints(constraints()); }
    catch { showMessage('media-warning', '浏览器无法切换到指定分辨率，将继续使用当前画面。'); }
    refreshTracks();
};

function stopMic() {
    const previous = mic;
    mic = null;
    micStatus.textContent = '麦克风已关闭';
    previous.getTracks().forEach(track => track.stop());
    setIcon(micBtn, 'off');
    micBtn.title = '开启麦克风';
    micBtn.setAttribute('aria-label', micBtn.title);
    micBtn.classList.remove('active');
    micBtn.querySelector('span').textContent = '开麦';
    if (joined) socket.emit('update-mic', false);
    refreshTracks();
}

function stopScreen() {
    const previous = screen;
    screen = null;
    previous.getTracks().forEach(track => track.stop());
    localVideo.srcObject = null;
    byId('local-video-container').classList.remove('sharing');
    setIcon(shareBtn, 'share');
    shareBtn.querySelector('span').textContent = '共享屏幕';
    shareBtn.classList.remove('danger');
    refreshTracks();
    if (joined) socket.emit('update-status', false);
}

function describeVoiceMode() {
    byId('voice-help').textContent = voiceMode.value === 'headset' ?
        '仅适合安静环境下戴耳机使用。关闭降噪、自动增益和回声消除，外放可能产生回声。' :
        '开启回声消除、降噪和自动增益，适合通话和外放。';
}

// Device names and IDs stay in the tab, and are read only after mic access.
async function refreshMicInputs() {
    if (!mic || !navigator.mediaDevices.enumerateDevices) return;
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    if (!mic || !devices.length) return;
    const selected = micInput.value;
    const options = [new Option('系统默认', '')];
    for (const d of devices) {
        if (d.kind !== 'audioinput' || !d.deviceId || d.deviceId === 'default') continue;
        options.push(new Option(d.label || '麦克风 ' + options.length, d.deviceId));
    }
    micInput.replaceChildren(...options);
    micInput.value = options.some(o => o.value === selected) ? selected : '';
}
navigator.mediaDevices?.addEventListener?.('devicechange', refreshMicInputs);

let appliedMode = voiceMode.value;
let appliedDevice = '';
async function openMic() {
    const previous = mic;
    const mode = voiceMode.value;
    const device = micInput.value;
    // Always leave the off button usable while switching input devices.
    micBtn.disabled = !previous;
    micInput.disabled = voiceMode.disabled = true;
    micStatus.textContent = previous ? '正在切换麦克风…' : '正在连接麦克风…';
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(mode, device) });
        if (!entered || mic !== previous) return stream.getTracks().forEach(t => t.stop());
        const track = stream.getAudioTracks()[0];
        if ('contentHint' in track) track.contentHint = 'speech';
        mic = stream;
        appliedMode = mode;
        appliedDevice = device;
        track.onended = () => { if (mic === stream) stopMic(); };
        previous?.getTracks().forEach(t => t.stop());
        setIcon(micBtn, 'mic');
        micBtn.title = '关闭麦克风';
        micBtn.setAttribute('aria-label', micBtn.title);
        micBtn.classList.add('active');
        micBtn.querySelector('span').textContent = '关麦';
        if (joined && !previous) socket.emit('update-mic', true);
        refreshTracks();
        const settings = track.getSettings();
        micStatus.textContent = ['已开麦',
            settings.sampleRate && settings.sampleRate / 1000 + ' kHz',
            settings.channelCount && (settings.channelCount === 1 ? '单声道' : settings.channelCount + ' 声道')
        ].filter(Boolean).join(' · ');
        void refreshMicInputs();
    } catch {
        if (previous && mic === previous) {
            voiceMode.value = appliedMode;
            micInput.value = appliedDevice;
            describeVoiceMode();
            micStatus.textContent = '切换失败，继续使用原麦克风和设置。';
        } else if (!previous) {
            micStatus.textContent = '无法开启麦克风，请检查设备和浏览器权限。';
            showMessage('media-warning', micStatus.textContent);
        }
    } finally {
        micBtn.disabled = micInput.disabled = voiceMode.disabled = false;
    }
}
micBtn.onclick = () => {
    showMessage('media-warning');
    if (mic) stopMic();
    else openMic();
};
voiceMode.onchange = micInput.onchange = () => {
    describeVoiceMode();
    if (mic) openMic();
};

shareBtn.onclick = async () => {
    showMessage('media-warning');
    if (screen) return stopScreen();
    if (!navigator.mediaDevices?.getDisplayMedia) {
        return showMessage('media-warning', '当前环境只能观看。发起共享请用桌面浏览器通过 HTTPS 打开。');
    }
    shareBtn.disabled = true;
    try {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: constraints(), audio: true });
        if (!entered) return stream.getTracks().forEach(t => t.stop());
        const track = stream.getVideoTracks()[0];
        if ('contentHint' in track) track.contentHint = 'motion';
        screen = stream;
        screen.getVideoTracks()[0].onended = () => { if (screen === stream) stopScreen(); };
        localVideo.srcObject = screen;
        byId('local-video-container').classList.add('sharing');
        setIcon(shareBtn, 'stop');
        shareBtn.querySelector('span').textContent = '停止共享';
        shareBtn.classList.add('danger');
        refreshTracks();
        if (joined) socket.emit('update-status', true);
    } catch {
        showMessage('media-warning', '未开始共享。请确认已选择共享内容，并允许浏览器录制屏幕。');
    } finally { shareBtn.disabled = false; }
};

socket.on('peer', info => {
    if (!joined) return;
    const { id, generation } = info;
    const muted = peers.get(id)?.tile.querySelector('video').muted ?? false;
    removePeer(id);
    const tile = byId('local-video-container').cloneNode(true);
    tile.removeAttribute('id');
    tile.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    const video = tile.querySelector('video');
    video.removeAttribute('muted');
    video.muted = muted;
    tile.querySelector('.fps-counter').textContent = '';
    byId('video-grid').appendChild(tile);
    const send = (event, fields) => {
        if (joined && peers.get(id)?.info.generation === generation) {
            socket.emit(event, { to: id, generation, ...fields });
        }
    };
    const member = byId('member-list').firstElementChild.cloneNode(true);
    member.querySelector('small').removeAttribute('id');
    member.querySelector('.avatar').textContent = id.slice(0, 2).toUpperCase();
    member.querySelector('div').firstChild.textContent = '访客 ' + id.slice(0, 4);
    const memberMute = tile.querySelector('.mute-btn').cloneNode(true);
    member.appendChild(memberMute);
    byId('member-list').appendChild(member);
    const peer = new Peer(info, route.value, {
        send: signal => send('signal', { signal }),
        retry: manual => send('retry-peer', { manual }),
        stable: () => send('peer-stable'),
        protectVoice: byId('voiceProtection').checked,
        play: setupControls(tile, memberMute),
        changed: render,
        unsupported: () => showMessage('media-warning', '浏览器未接受画质参数，将自动调整发送质量。'),
        media
    });
    peer.member = member;
    peer.tile = tile;
    peer.telemetry = new Telemetry(id);
    video.srcObject = peer.stream;
    peers.set(id, peer);
    render();
    refreshTracks();
});

socket.on('signal', ({ from, generation, signal }) => {
    const peer = peers.get(from);
    if (peer?.info.generation === generation) peer.receive(signal);
});
socket.on('user-disconnected', id => {
    removePeer(id);
    render();
    refreshTracks();
});
socket.on('user-mic', ({ id, enabled }) => {
    const peer = peers.get(id);
    if (!peer) return;
    peer.info.mic = enabled;
    render();
});
socket.on('user-status-updated', ({ id, sharing }) => {
    const peer = peers.get(id);
    if (peer) {
        peer.info.sharing = sharing;
        render();
    }
});

function retryUnhealthy() {
    for (const peer of peers.values()) if (peer.state !== 'connected') peer.retry(true);
}
retryBtn.onclick = () => {
    // A nominally connected pair may still have a poor route or stalled video.
    const all = [...peers.values()];
    if (all.every(peer => peer.state === 'connected')) {
        for (const peer of all) peer.retry(true);
    } else retryUnhealthy();
};
route.onchange = () => {
    for (const peer of peers.values()) peer.retry(true);
};
window.addEventListener('online', () => {
    if (joined) retryUnhealthy();
    else if (entered) socket.connect();
});

function pathLabel(report, pair) {
    const local = report.get(pair?.localCandidateId);
    const remote = report.get(pair?.remoteCandidateId);
    // Browsers may redact addresses or return mDNS names. Don't infer a
    // network family from the web server, STUN hostname or candidate type.
    const address = [local?.address, remote?.address].find(value =>
        value && (value.includes(':') || /^\d+(?:\.\d+){3}$/.test(value)));
    const family = !address ? '直连' : address.includes(':') ? 'IPv6' : 'IPv4';
    return [family, local?.protocol?.toUpperCase()].filter(Boolean).join(' · ');
}

function playbackFps(video, previous) {
    const preview = video.getVideoPlaybackQuality?.();
    if (!preview) return null;
    const now = performance.now();
    const count = preview.totalVideoFrames - preview.droppedVideoFrames;
    const fps = previous.stream === video.srcObject && count >= previous.count && now > previous.time ?
        Math.round((count - previous.count) * 1000 / (now - previous.time)) : null;
    Object.assign(previous, { stream: video.srcObject, count, time: now });
    return fps;
}

function videoLabel(report, r, fps) {
    const codec = report.get(r.codecId)?.mimeType?.split('/')[1];
    const size = r.frameWidth && r.frameHeight && `${r.frameWidth}×${r.frameHeight}`;
    const limit = { cpu: '编码受限', bandwidth: '带宽受限' }[r.qualityLimitationReason];
    return [size, codec, `${Math.round(fps)} FPS`, limit].filter(Boolean).join(' · ');
}

const lastPreview = {};
async function stats() {
    let up = 0, down = 0;
    const context = { sending: !!screen, mic: !!mic, quality: quality.value };
    for (const peer of peers.values()) {
        if (peer.state !== 'connected') {
            diagnostics.sample(peer, context);
            continue;
        }
        const report = await peer.pc.getStats().catch(() => null);
        if (peer.closed || peer.state !== 'connected') continue;
        if (!report) {
            diagnostics.sample(peer, context);
            peer.path = null;
            peer.telemetry.update(null, {});
            peer.tile.querySelector('.fps-counter').textContent = '';
            continue;
        }
        let pair;
        const metrics = voiceMetrics(report, peer.last, peer.voice?.mid, context.mic, peer.info.mic);
        const lines = [];
        peer.playback ??= {};
        const played = playbackFps(peer.tile.querySelector('video'), peer.playback);
        const next = new Map();
        for (const r of report.values()) {
            if (r.type === 'transport' && r.selectedCandidatePairId) {
                pair = report.get(r.selectedCandidatePairId);
            }
            if (r.type === 'media-source' && r.kind === 'video') next.set(r.id, r);
            if (r.type !== 'inbound-rtp' && r.type !== 'outbound-rtp') continue;
            const prev = peer.last?.get(r.id);
            const rate = key => prev && r.timestamp > prev.timestamp ?
                Math.max(0, (r[key] - prev[key]) / (r.timestamp - prev.timestamp) * 1000) || 0 : 0;
            next.set(r.id, r);
            if (r.type === 'inbound-rtp') {
                down += rate('bytesReceived');
                if (r.kind === 'video' && peer.info.sharing) {
                    Object.assign(metrics, videoMetrics(r, prev));
                    const decoded = rate('framesDecoded');
                    const label = videoLabel(report, r, played ?? decoded);
                    lines.push((played == null ? '解码 ' : '播放 ') + label);
                }
            } else {
                up += rate('bytesSent');
                if (r.kind === 'video' && screen) {
                    Object.assign(metrics, videoMetrics(r, prev, report.get(r.remoteId)));
                    lines.push('发 ' + videoLabel(report, r, rate('framesEncoded')));
                }
            }
        }
        peer.path = pathLabel(report, pair);
        diagnostics.sample(peer, { ...context, network: peer.path.split(' ')[0] }, report, pair, played);
        peer.last = next;
        peer.telemetry.update(pair, metrics);
        peer.tile.querySelector('.fps-counter').textContent = lines.join('\n');
    }
    const previewFps = playbackFps(localVideo, lastPreview);
    byId('local-fps').textContent = screen ? ['预览', localVideo.videoWidth &&
        localVideo.videoWidth + '×' + localVideo.videoHeight, previewFps != null && previewFps + ' FPS'
    ].filter(Boolean).join(' · ') : '';
    byId('upload-speed').textContent = (up / 1024).toFixed(1) + ' KB/s';
    byId('download-speed').textContent = (down / 1024).toFixed(1) + ' KB/s';
    if (entered) render();
}
async function poll() {
    try { if (entered) await stats(); }
    finally { setTimeout(poll, 1000); }
}
poll();
