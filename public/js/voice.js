const RTC_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ]
};

export class VoiceManager {
  constructor({
    socket,
    roomId,
    isOwner,
    remoteAudioEl,
    onMicChange,
    onError,
    onAutoplayBlocked
  }) {
    this.socket = socket;
    this.roomId = roomId;
    this.isOwner = Boolean(isOwner);
    this.remoteAudioEl = remoteAudioEl;
    this.onMicChange = onMicChange || (() => {});
    this.onError = onError || (() => {});
    this.onAutoplayBlocked = onAutoplayBlocked || (() => {});

    this.localStream = null;
    this.micActive = false;
    this.viewerSocketIds = new Set();

    // peerSocketId -> { pc, pendingCandidates: [] }
    this.peers = new Map();

    this._onOffer = this._onOffer.bind(this);
    this._onAnswer = this._onAnswer.bind(this);
    this._onIceCandidate = this._onIceCandidate.bind(this);

    this.socket.on('webrtc_offer', this._onOffer);
    this.socket.on('webrtc_answer', this._onAnswer);
    this.socket.on('webrtc_ice_candidate', this._onIceCandidate);
  }

  // Owner-only: track active viewer socket IDs and connect/disconnect peers.
  updateParticipants(participants) {
    if (!this.isOwner || !Array.isArray(participants)) return;

    const nextViewers = new Set();
    for (const participant of participants) {
      if (participant.isOwner) continue;
      const sockets = Array.isArray(participant.socketIds) ? participant.socketIds : [];
      for (const sid of sockets) {
        nextViewers.add(sid);
      }
    }

    // Close peer connections for viewers who disconnected.
    for (const existingSid of Array.from(this.peers.keys())) {
      if (!nextViewers.has(existingSid)) {
        this._closePeer(existingSid);
      }
    }

    this.viewerSocketIds = nextViewers;

    // If owner already initialized microphone stream, connect (or reconnect) to active viewers.
    if (this.localStream) {
      for (const sid of this.viewerSocketIds) {
        const existing = this.peers.get(sid);
        const broken =
          existing &&
          (existing.pc.connectionState === 'failed' ||
            existing.pc.connectionState === 'closed' ||
            existing.pc.connectionState === 'disconnected' ||
            existing.pc.iceConnectionState === 'failed' ||
            existing.pc.iceConnectionState === 'closed');
        if (!existing || broken) {
          this._createOwnerOffer(sid);
        }
      }
    }
  }

  // Owner-only: re-establish viewer peer connections after a socket reconnect.
  reofferAll() {
    if (!this.isOwner || !this.localStream) return;
    for (const sid of this.viewerSocketIds) {
      const existing = this.peers.get(sid);
      if (!existing || existing.pc.connectionState !== 'connected') {
        this._createOwnerOffer(sid);
      }
    }
  }

  // Owner-only: acquire microphone once, then toggle mute/unmute instantly.
  async toggleMic() {
    if (!this.isOwner) return false;
    this.onError('');

    if (!this.localStream) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        this.onError(
          'Microphone access is unavailable on this connection. Use HTTPS or localhost.'
        );
        return false;
      }

      try {
        this.localStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          },
          video: false
        });
      } catch (err) {
        const denied = err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError');
        this.onError(
          denied
            ? 'Microphone permission was denied. Allow microphone access in your browser to speak.'
            : 'Could not access your microphone. Check that a microphone is connected.'
        );
        return false;
      }

      this.micActive = true;
      this._setTracksEnabled(true);
      this.socket.emit('mic_status', { roomId: this.roomId, active: true });
      this.onMicChange(true);

      for (const sid of this.viewerSocketIds) {
        if (!this.peers.has(sid)) {
          this._createOwnerOffer(sid);
        }
      }
      return true;
    }

    this.micActive = !this.micActive;
    this._setTracksEnabled(this.micActive);
    this.socket.emit('mic_status', { roomId: this.roomId, active: this.micActive });
    this.onMicChange(this.micActive);
    return this.micActive;
  }

  _setTracksEnabled(enabled) {
    if (!this.localStream) return;
    this.localStream.getAudioTracks().forEach((track) => {
      track.enabled = enabled;
    });
  }

  async _createOwnerOffer(viewerSocketId) {
    if (!this.isOwner || !this.localStream) return;
    this._closePeer(viewerSocketId);

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const entry = { pc, pendingCandidates: [] };
    this.peers.set(viewerSocketId, entry);

    // Send-only transceiver ensures viewers strictly receive audio and cannot inject return audio.
    const audioTrack = this.localStream.getAudioTracks()[0];
    if (audioTrack) {
      pc.addTransceiver(audioTrack, {
        direction: 'sendonly',
        streams: [this.localStream]
      });
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.socket.emit('webrtc_ice_candidate', {
          roomId: this.roomId,
          targetSocketId: viewerSocketId,
          candidate: event.candidate
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (this.peers.get(viewerSocketId) === entry) {
          this._closePeer(viewerSocketId);
        }
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
        if (this.peers.get(viewerSocketId) === entry) {
          this._closePeer(viewerSocketId);
        }
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.socket.emit('webrtc_offer', {
        roomId: this.roomId,
        targetSocketId: viewerSocketId,
        sdp: pc.localDescription
      });
    } catch (err) {
      console.error('Failed to create WebRTC offer:', err);
      this._closePeer(viewerSocketId);
    }
  }

  // Viewer-only: accept listen-only offer from the room owner.
  async _onOffer({ fromSocketId, sdp }) {
    if (this.isOwner || !fromSocketId || !sdp) return;

    // Close any previous owner peer connections so only one audio stream is active.
    for (const sid of Array.from(this.peers.keys())) {
      this._closePeer(sid);
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const entry = { pc, pendingCandidates: [] };
    this.peers.set(fromSocketId, entry);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.socket.emit('webrtc_ice_candidate', {
          roomId: this.roomId,
          targetSocketId: fromSocketId,
          candidate: event.candidate
        });
      }
    };

    pc.ontrack = (event) => {
      const stream = (event.streams && event.streams[0]) || new MediaStream([event.track]);
      if (this.remoteAudioEl) {
        this.remoteAudioEl.srcObject = stream;
        this._attemptPlayback();
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (this.peers.get(fromSocketId) === entry) {
          this._closePeer(fromSocketId);
        }
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
        if (this.peers.get(fromSocketId) === entry) {
          this._closePeer(fromSocketId);
        }
      }
    };

    try {
      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      await this._flushCandidates(entry);

      // Guarantee viewers remain strictly listen-only at the WebRTC transceiver level.
      if (typeof pc.getTransceivers === 'function') {
        pc.getTransceivers().forEach((transceiver) => {
          if (transceiver.direction !== 'inactive') {
            transceiver.direction = 'recvonly';
          }
        });
      }

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      this.socket.emit('webrtc_answer', {
        roomId: this.roomId,
        targetSocketId: fromSocketId,
        sdp: pc.localDescription
      });
    } catch (err) {
      console.error('Failed to handle WebRTC offer:', err);
      this._closePeer(fromSocketId);
    }
  }

  // Owner-only: complete handshake with viewer's answer.
  async _onAnswer({ fromSocketId, sdp }) {
    if (!this.isOwner || !fromSocketId || !sdp) return;
    const entry = this.peers.get(fromSocketId);
    if (!entry) return;

    try {
      await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
      await this._flushCandidates(entry);
    } catch (err) {
      console.error('Failed to apply WebRTC answer:', err);
    }
  }

  async _onIceCandidate({ fromSocketId, candidate }) {
    if (!fromSocketId || !candidate) return;
    const entry = this.peers.get(fromSocketId);
    if (!entry) return;

    if (!entry.pc.remoteDescription) {
      entry.pendingCandidates.push(candidate);
      return;
    }

    try {
      await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (err) {
      console.error('Failed to add ICE candidate:', err);
    }
  }

  async _flushCandidates(entry) {
    while (entry.pendingCandidates.length > 0) {
      const candidate = entry.pendingCandidates.shift();
      try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.error('Failed to add queued ICE candidate:', err);
      }
    }
  }

  async _attemptPlayback() {
    if (!this.remoteAudioEl) return;
    try {
      await this.remoteAudioEl.play();
      this.onAutoplayBlocked(false);
    } catch {
      // Browser autoplay policy requires a user click to start audio playback.
      this.onAutoplayBlocked(true);
    }
  }

  async enablePlayback() {
    if (!this.remoteAudioEl) return;
    this.remoteAudioEl.muted = false;
    await this._attemptPlayback();
  }

  toggleSpeakerMute() {
    if (!this.remoteAudioEl) return false;
    this.remoteAudioEl.muted = !this.remoteAudioEl.muted;
    return this.remoteAudioEl.muted;
  }

  _closePeer(peerSocketId) {
    const entry = this.peers.get(peerSocketId);
    if (!entry) return;
    entry.pc.onicecandidate = null;
    entry.pc.ontrack = null;
    entry.pc.onconnectionstatechange = null;
    entry.pc.oniceconnectionstatechange = null;
    try {
      entry.pc.close();
    } catch {
      // Ignore close errors.
    }
    this.peers.delete(peerSocketId);
  }

  destroy() {
    this.socket.off('webrtc_offer', this._onOffer);
    this.socket.off('webrtc_answer', this._onAnswer);
    this.socket.off('webrtc_ice_candidate', this._onIceCandidate);

    for (const sid of Array.from(this.peers.keys())) {
      this._closePeer(sid);
    }

    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => track.stop());
      this.localStream = null;
    }

    if (this.remoteAudioEl) {
      this.remoteAudioEl.pause();
      this.remoteAudioEl.srcObject = null;
    }

    this.micActive = false;
  }
}
