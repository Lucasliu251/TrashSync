// One ordered set of transceivers per peer. Only the initial offerer creates
// them; the answerer adopts the transceivers created from that offer.
(() => {
    const slots = { video: 'video', screenAudio: 'audio', mic: 'audio' };

    function iceFragments(description) {
        return new Set(Array.from(description.sdp.matchAll(/^a=ice-ufrag:([^\s]+)/gm), match => match[1]));
    }

    function candidateFragment(candidate) {
        return candidate.usernameFragment || /\bufrag (\S+)/.exec(candidate.candidate)?.[1];
    }

    function bundledFragment(description) {
        return description && iceFragments(description).values().next().value;
    }

    class TrashPeer {
        constructor({ polite, iceServers, sendSignal, onTrack, onState, onError, onVideoSender }) {
            this.polite = polite;
            this.sendSignal = sendSignal;
            this.onError = onError;
            this.onVideoSender = onVideoSender;
            this.pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
            this.transceivers = {};
            this.tracks = {};
            this.operations = Promise.resolve();
            this.pendingCandidates = [];
            this.remoteFragments = new Set();
            this.ignoredFragments = new Set();
            this.retiredFragments = new Set();
            this.ignoringOffer = false;
            this.restarting = false;
            this.requestedRestartFor = null;
            this.closed = false;

            this.pc.onicecandidate = ({ candidate }) => {
                if (!candidate || this.closed) return;
                const signal = candidate.toJSON();
                if (!candidateFragment(signal) && this.pc.localDescription) {
                    const fragments = iceFragments(this.pc.localDescription);
                    if (fragments.size === 1) signal.usernameFragment = [...fragments][0];
                }
                this.sendSignal(signal);
            };
            this.pc.ontrack = onTrack;
            this.pc.onconnectionstatechange = onState;
            this.pc.onicegatheringstatechange = onState;
            this.pc.oniceconnectionstatechange = () => {
                const state = this.pc.iceConnectionState;
                if (state === 'connected' || state === 'completed') this.restarting = false;
                if (state === 'failed' && !this.restarting && !this.closed) {
                    this.restarting = true;
                    this.pc.restartIce();
                }
                onState();
            };
            this.pc.onnegotiationneeded = () => this.enqueue(async () => {
                if (this.pc.signalingState !== 'stable') return;
                if (!this.polite) {
                    await this.sendLocalDescription();
                    return;
                }
                // The media slots are permanent. The answerer's remaining local
                // negotiation requests are ICE restarts. Let the initial offerer
                // restart so two failing transports cannot cause crossed offers.
                const ufrag = bundledFragment(this.pc.currentRemoteDescription);
                if (ufrag && this.requestedRestartFor !== ufrag) {
                    this.requestedRestartFor = ufrag;
                    this.sendSignal({ type: 'restart-ice', ufrag });
                }
            });

            if (!polite) {
                for (const [name, kind] of Object.entries(slots)) {
                    this.transceivers[name] = this.pc.addTransceiver(kind, { direction: 'sendrecv' });
                }
            }
        }

        // Serialize descriptions and track updates. An incoming offer can never
        // observe the gap between creating an offer and setting it locally.
        enqueue(operation) {
            this.operations = this.operations.then(() => {
                if (!this.closed) return operation();
            }).catch(error => {
                if (!this.closed) this.onError(error);
            });
            return this.operations;
        }

        async sendLocalDescription() {
            await this.pc.setLocalDescription();
            if (!this.closed) this.sendSignal(this.pc.localDescription.toJSON());
        }

        setTracks(tracks) {
            this.tracks = { ...tracks };
            return this.enqueue(() => this.applyTracks());
        }

        async applyTracks(tuneVideo = true) {
            for (const [name, transceiver] of Object.entries(this.transceivers)) {
                const sender = transceiver.sender;
                const track = this.tracks[name] || null;
                if (sender.track === track) continue;
                try {
                    await sender.replaceTrack(track);
                } catch (error) {
                    // Allow the remaining slots and the SDP answer to proceed.
                    if (!this.closed) this.onError(error);
                }
            }
            const sender = this.transceivers.video?.sender;
            if (tuneVideo && sender?.track && !this.closed) {
                try {
                    await this.onVideoSender(sender);
                } catch (error) {
                    if (!this.closed) this.onError(error);
                }
            }
        }

        adoptTransceivers() {
            const available = this.pc.getTransceivers().filter(transceiver => transceiver.mid !== null);
            for (const [name, kind] of Object.entries(slots)) {
                const index = available.findIndex(transceiver => transceiver.receiver.track.kind === kind);
                if (index === -1) continue;
                const [transceiver] = available.splice(index, 1);
                transceiver.direction = 'sendrecv';
                this.transceivers[name] = transceiver;
            }
        }

        receive(signal) {
            return this.enqueue(async () => {
                if (signal.type === 'restart-ice') {
                    const generation = bundledFragment(this.pc.currentLocalDescription);
                    // A request for the previous generation may arrive after we
                    // already offered (or completed) our own simultaneous restart.
                    if (!this.polite && generation && signal.ufrag === generation &&
                        bundledFragment(this.pc.localDescription) === generation &&
                        this.requestedRestartFor !== generation) {
                        this.requestedRestartFor = generation;
                        this.pc.restartIce();
                    }
                    return;
                }
                if ('candidate' in signal) {
                    await this.receiveCandidate(signal);
                    return;
                }
                const offer = signal.type === 'offer';
                if (!offer && signal.type !== 'answer') return;
                const fragments = iceFragments(signal);
                const collision = offer && this.pc.signalingState === 'have-local-offer';
                if (collision && !this.polite) {
                    this.ignoringOffer = true;
                    for (const fragment of fragments) this.ignoredFragments.add(fragment);
                    return;
                }

                // A polite peer implicitly rolls back an outstanding offer here.
                await this.pc.setRemoteDescription(signal);
                if (this.closed) return;
                this.ignoringOffer = false;
                for (const fragment of [...this.remoteFragments, ...this.ignoredFragments]) {
                    if (!fragments.has(fragment)) this.retiredFragments.add(fragment);
                }
                this.remoteFragments = fragments;
                this.ignoredFragments.clear();
                await this.flushCandidates();
                if (offer) {
                    this.adoptTransceivers();
                    await this.applyTracks(false);
                    await this.sendLocalDescription();
                    // Chromium can retain sender.track through rollback while its
                    // video encoder stops. Rebind the active track after answering.
                    const sender = this.transceivers.video?.sender;
                    if (collision && sender?.track) await sender.replaceTrack(null);
                }
                // Reapply encoding limits once the negotiated sender is ready.
                await this.applyTracks();
            });
        }

        async receiveCandidate(candidate) {
            if (this.closed) return;
            const fragment = candidateFragment(candidate);
            if (this.ignoringOffer && !fragment) return;
            if (this.pc.remoteDescription && (!fragment || this.remoteFragments.has(fragment))) {
                try {
                    await this.pc.addIceCandidate(candidate);
                } catch (error) {
                    if (!this.closed) this.onError(error);
                }
            } else if (!this.retiredFragments.has(fragment)) {
                // This may be a trickled candidate for a not-yet-applied ICE restart.
                this.pendingCandidates.push(candidate);
            }
        }

        async flushCandidates() {
            const pending = this.pendingCandidates;
            this.pendingCandidates = [];
            for (const candidate of pending) await this.receiveCandidate(candidate);
        }

        close() {
            this.closed = true;
            this.pendingCandidates = [];
            this.pc.ontrack = this.pc.onnegotiationneeded = this.pc.onicecandidate = null;
            this.pc.onconnectionstatechange = this.pc.oniceconnectionstatechange = null;
            this.pc.onicegatheringstatechange = null;
            this.pc.close();
        }
    }

    globalThis.TrashPeer = TrashPeer;
})();
