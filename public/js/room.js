import { AvatarStage } from './avatar.js';
import { FaceTracker } from './face-tracking.js';
import { VoiceManager } from './voice.js';

const POSE_EMIT_INTERVAL_MS = 50; // 20 FPS reliable pose relay to viewers
const CAMERA_EMIT_INTERVAL_MS = 50; // 20 FPS camera sync while creator orbits/zooms

function getRoomIdFromPath() {
  const match = window.location.pathname.match(/^\/room\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1]) : '';
}

function formatTime(isoString) {
  if (!isoString) return '';
  const normalized = isoString.includes('T') ? isoString : `${isoString.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const roomId = getRoomIdFromPath();

const roomNameEl = document.getElementById('room-name');
const roomOwnerLabelEl = document.getElementById('room-owner-label');
const connectionDot = document.getElementById('connection-dot');
const connectionText = document.getElementById('connection-text');
const copyLinkBtn = document.getElementById('copy-link-btn');

const ownerControls = document.getElementById('owner-controls');
const toggleCameraBtn = document.getElementById('toggle-camera-btn');
const micBtn = document.getElementById('mic-btn');
const closeRoomBtn = document.getElementById('close-room-btn');

const viewerControls = document.getElementById('viewer-controls');
const ownerMicBadge = document.getElementById('owner-mic-badge');
const enableAudioBtn = document.getElementById('enable-audio-btn');
const toggleSpeakerBtn = document.getElementById('toggle-speaker-btn');
const leaveRoomBtn = document.getElementById('leave-room-btn');

const avatarContainer = document.getElementById('avatar-container');
const cameraPermissionBanner = document.getElementById('camera-permission-banner');
const cameraPermissionMsg = document.getElementById('camera-permission-msg');
const retryCameraBtn = document.getElementById('retry-camera-btn');
const voiceStatusBanner = document.getElementById('voice-status-banner');
const voiceStatusMsg = document.getElementById('voice-status-msg');

const vrmNoticeOverlay = document.getElementById('vrm-notice-overlay');
const vrmNoticeTitle = document.getElementById('vrm-notice-title');
const vrmNoticeBody = document.getElementById('vrm-notice-body');

const resetViewBtn = document.getElementById('reset-view-btn');
const togglePipBtn = document.getElementById('toggle-pip-btn');
const viewerCameraLockBadge = document.getElementById('viewer-camera-lock-badge');
const webcamPip = document.getElementById('webcam-pip');
const webcamVideo = document.getElementById('webcam-video');
const remoteAudioEl = document.getElementById('remote-audio');

const participantCountEl = document.getElementById('participant-count');
const participantListEl = document.getElementById('participant-list');

const chatMessagesEl = document.getElementById('chat-messages');
const chatErrorEl = document.getElementById('chat-error');
const chatForm = document.getElementById('chat-form');
const chatInput = document.getElementById('chat-input');
const chatSendBtn = document.getElementById('chat-send-btn');

const roomClosedModal = document.getElementById('room-closed-modal');
const roomClosedReason = document.getElementById('room-closed-reason');

let avatarStage = null;
let faceTracker = null;
let voiceManager = null;
let socket = null;

let isOwner = false;
let roomClosed = false;
let pipHiddenByUser = false;
let lastParticipants = [];
let currentMicActive = false;
let lastPoseEmitMs = 0;
let lastCameraEmitMs = 0;
let lastSentPose = null;
let autoplayUnlockAttached = false;

function showVrmNotice(title, body) {
  vrmNoticeTitle.textContent = title;
  vrmNoticeBody.textContent = body;
  vrmNoticeOverlay.classList.remove('hidden');
}

function hideVrmNotice() {
  vrmNoticeOverlay.classList.add('hidden');
}

function showVoiceError(message) {
  if (!message) {
    voiceStatusMsg.textContent = '';
    voiceStatusBanner.classList.add('hidden');
    return;
  }
  voiceStatusMsg.textContent = message;
  voiceStatusBanner.classList.remove('hidden');
}

function showChatError(message) {
  if (!message) {
    chatErrorEl.textContent = '';
    chatErrorEl.classList.add('hidden');
    return;
  }
  chatErrorEl.textContent = message;
  chatErrorEl.classList.remove('hidden');
}

function setConnectionStatus(state, label) {
  connectionText.textContent = label;
  connectionDot.className = 'status-dot';
  if (state === 'connected') connectionDot.classList.add('connected');
  if (state === 'live') connectionDot.classList.add('live');
}

function emitOwnerCamera(cameraState, force = false) {
  if (!isOwner || !socket || !socket.connected || !cameraState) return;
  const now = performance.now();
  if (!force && now - lastCameraEmitMs < CAMERA_EMIT_INTERVAL_MS) return;
  lastCameraEmitMs = now;
  socket.emit('camera_update', cameraState);
}

function attachAutoplayUnlock() {
  if (isOwner || autoplayUnlockAttached) return;
  autoplayUnlockAttached = true;

  const unlock = () => {
    autoplayUnlockAttached = false;
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
    if (voiceManager) {
      voiceManager.enablePlayback();
    }
  };

  window.addEventListener('pointerdown', unlock, { once: true });
  window.addEventListener('keydown', unlock, { once: true });
}

function updateMicUi(active) {
  currentMicActive = Boolean(active);

  if (isOwner) {
    micBtn.textContent = currentMicActive ? 'Mic: Live (Mute)' : 'Mic: Muted (Unmute)';
    micBtn.className = currentMicActive ? 'btn btn-live btn-sm' : 'btn btn-secondary btn-sm';
  } else {
    ownerMicBadge.textContent = currentMicActive ? 'Host Mic: Live' : 'Host Mic: Off';
    ownerMicBadge.className = currentMicActive ? 'badge badge-success' : 'badge badge-muted';
  }

  renderParticipants(lastParticipants);
}

function renderParticipants(participants) {
  lastParticipants = Array.isArray(participants) ? participants : [];
  participantCountEl.textContent = String(lastParticipants.length);
  participantListEl.textContent = '';

  lastParticipants.forEach((p) => {
    const li = document.createElement('li');
    li.className = 'participant-item';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'participant-name';
    nameSpan.textContent = p.username;

    const badges = document.createElement('span');
    badges.style.display = 'inline-flex';
    badges.style.gap = '4px';

    if (p.isOwner) {
      const hostBadge = document.createElement('span');
      hostBadge.className = 'badge badge-accent';
      hostBadge.textContent = 'Host';
      badges.appendChild(hostBadge);

      if (currentMicActive) {
        const micBadge = document.createElement('span');
        micBadge.className = 'badge badge-success';
        micBadge.textContent = 'Mic';
        badges.appendChild(micBadge);
      }
    }

    li.appendChild(nameSpan);
    li.appendChild(badges);
    participantListEl.appendChild(li);
  });
}

function appendChatMessage(msg, forceScroll = false) {
  const isNearBottom =
    chatMessagesEl.scrollHeight - chatMessagesEl.scrollTop - chatMessagesEl.clientHeight < 80;

  if (msg.system) {
    const sysEl = document.createElement('div');
    sysEl.className = 'chat-system';
    sysEl.textContent = msg.text;
    chatMessagesEl.appendChild(sysEl);
  } else {
    const wrapper = document.createElement('div');
    wrapper.className = 'chat-msg';

    const header = document.createElement('div');
    header.className = 'chat-msg-header';

    const author = document.createElement('span');
    author.className = msg.isOwner ? 'chat-author owner' : 'chat-author';
    author.textContent = msg.isOwner ? `${msg.username} (Host)` : msg.username;

    const time = document.createElement('span');
    time.className = 'chat-time';
    time.textContent = formatTime(msg.createdAt);

    header.appendChild(author);
    if (time.textContent) header.appendChild(time);

    const body = document.createElement('div');
    body.className = 'chat-text';
    body.textContent = msg.text;

    wrapper.appendChild(header);
    wrapper.appendChild(body);
    chatMessagesEl.appendChild(wrapper);
  }

  // Keep DOM bounded in long-running rooms.
  while (chatMessagesEl.children.length > 200) {
    chatMessagesEl.removeChild(chatMessagesEl.firstChild);
  }

  if (forceScroll || isNearBottom) {
    chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  }
}

function handleRoomClosed(reason) {
  if (roomClosed) return;
  roomClosed = true;

  appendChatMessage(
    {
      system: true,
      text: `Room closed: ${reason || 'This room has ended.'}`
    },
    true
  );

  chatInput.disabled = true;
  chatSendBtn.disabled = true;
  if (micBtn) micBtn.disabled = true;
  if (toggleCameraBtn) toggleCameraBtn.disabled = true;
  if (closeRoomBtn) closeRoomBtn.disabled = true;
  if (resetViewBtn) resetViewBtn.disabled = true;

  if (faceTracker) {
    faceTracker.destroy();
    faceTracker = null;
  }
  if (voiceManager) {
    voiceManager.destroy();
    voiceManager = null;
  }
  if (socket) {
    socket.disconnect();
  }

  setConnectionStatus('disconnected', 'Closed');
  roomClosedReason.textContent = reason || 'This room is no longer active.';
  roomClosedModal.classList.remove('hidden');
}

function initFaceTracking() {
  if (!isOwner || faceTracker) return;

  faceTracker = new FaceTracker({
    videoEl: webcamVideo,
    onPose: (pose) => {
      lastSentPose = pose;
      if (avatarStage) {
        avatarStage.setPose(pose);
      }

      const now = performance.now();
      if (socket && socket.connected && now - lastPoseEmitMs >= POSE_EMIT_INTERVAL_MS) {
        lastPoseEmitMs = now;
        socket.emit('avatar_pose', pose);
      }
    },
    onStatus: ({ state, message }) => {
      if (state === 'active') {
        cameraPermissionBanner.classList.add('hidden');
        toggleCameraBtn.textContent = 'Camera: Live';
        toggleCameraBtn.className = 'btn btn-live btn-sm';
        if (!pipHiddenByUser) {
          webcamPip.classList.remove('hidden');
        }
        if (socket && socket.connected) {
          socket.emit('camera_status', { active: true });
        }
      } else if (state === 'permission_denied' || state === 'error') {
        cameraPermissionMsg.textContent = message;
        cameraPermissionBanner.classList.remove('hidden');
        webcamPip.classList.add('hidden');
        toggleCameraBtn.textContent = 'Camera: Off';
        toggleCameraBtn.className = 'btn btn-secondary btn-sm';
        lastSentPose = null;
        if (avatarStage) avatarStage.clearLivePose();
        if (socket && socket.connected) {
          socket.emit('camera_status', { active: false });
        }
      } else if (state === 'loading' || state === 'requesting') {
        toggleCameraBtn.textContent = 'Camera: Starting...';
        toggleCameraBtn.className = 'btn btn-secondary btn-sm';
      } else {
        webcamPip.classList.add('hidden');
        toggleCameraBtn.textContent = 'Camera: Off';
        toggleCameraBtn.className = 'btn btn-secondary btn-sm';
        lastSentPose = null;
        if (avatarStage) avatarStage.clearLivePose();
        if (socket && socket.connected) {
          socket.emit('camera_status', { active: false });
        }
      }
    }
  });

  faceTracker.start();
}

async function loadRoomAvatar(room) {
  if (room.vrmAvailable && room.vrmUrl) {
    showVrmNotice('Loading VRM Avatar', 'Downloading 3D model...');
    try {
      await avatarStage.loadVrm(room.vrmUrl, (percent) => {
        vrmNoticeBody.textContent = `Downloading 3D model... ${percent}%`;
      });
      hideVrmNotice();
      if (isOwner) {
        emitOwnerCamera(avatarStage.getCameraState(), true);
      }
    } catch (err) {
      console.error('Failed to load VRM:', err);
      showVrmNotice(
        'Could Not Load VRM Model',
        'The uploaded avatar file could not be loaded. It may be invalid or removed after a server restart.'
      );
    }
  } else if (room.vrmMissing) {
    showVrmNotice(
      'Avatar File Unavailable',
      room.isOwner
        ? 'Your previously uploaded VRM file was cleared after a server restart. Re-upload it on your dashboard to display your avatar.'
        : "The host's VRM file is currently unavailable on the server. Chat and audio remain active."
    );
  } else {
    showVrmNotice(
      'No VRM Avatar Uploaded',
      room.isOwner
        ? 'Upload a .vrm avatar on your dashboard so participants can see your 3D avatar here.'
        : 'The room host has not uploaded a VRM avatar yet.'
    );
  }
}

function connectSocket(room) {
  socket = window.io();

  voiceManager = new VoiceManager({
    socket,
    roomId: room.id,
    isOwner: room.isOwner,
    remoteAudioEl,
    onMicChange: (active) => {
      updateMicUi(active);
    },
    onError: (msg) => {
      showVoiceError(msg);
    },
    onAutoplayBlocked: (blocked) => {
      if (blocked) {
        enableAudioBtn.classList.remove('hidden');
        attachAutoplayUnlock();
      } else {
        enableAudioBtn.classList.add('hidden');
      }
    }
  });

  socket.on('connect', () => {
    if (roomClosed) return;
    setConnectionStatus('connected', 'Connected');

    socket.emit('join_room', { roomId: room.id }, (res) => {
      if (!res || !res.ok) {
        handleRoomClosed((res && res.error) || 'Could not join room.');
        return;
      }

      // Render authoritative chat history from server.
      chatMessagesEl.textContent = '';
      if (Array.isArray(res.messages)) {
        res.messages.forEach((m) => appendChatMessage(m, false));
        chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
      }

      if (res.presence) {
        updateMicUi(res.presence.micActive);
        renderParticipants(res.presence.participants);
        voiceManager.updateParticipants(res.presence.participants);
      }

      if (!isOwner && avatarStage) {
        if (res.latestCamera) {
          avatarStage.setRemoteCamera(res.latestCamera, true);
        }
        if (res.latestPose) {
          avatarStage.setPose(res.latestPose);
        }
      }

      // Re-sync live creator state if owner connected or reconnected mid-session.
      if (isOwner) {
        if (avatarStage) {
          emitOwnerCamera(avatarStage.getCameraState(), true);
        }
        if (voiceManager && voiceManager.localStream) {
          socket.emit('mic_status', { roomId: room.id, active: voiceManager.micActive });
          voiceManager.reofferAll();
        }
        initFaceTracking();
      }
    });
  });

  socket.on('connect_error', (err) => {
    if (err && /Authentication/i.test(err.message)) {
      const next = encodeURIComponent(window.location.pathname);
      window.location.replace(`/login.html?next=${next}`);
      return;
    }
    setConnectionStatus('disconnected', 'Connection issue');
  });

  socket.on('disconnect', () => {
    if (!roomClosed) {
      setConnectionStatus('disconnected', 'Reconnecting...');
    }
  });

  socket.on('presence_update', (data) => {
    if (!data) return;
    currentMicActive = Boolean(data.micActive);
    updateMicUi(currentMicActive);
    renderParticipants(data.participants || []);

    if (voiceManager) {
      voiceManager.updateParticipants(data.participants || []);
    }

    // Re-sync current camera angle and latest pose whenever room membership changes.
    if (isOwner && socket && socket.connected) {
      if (avatarStage) {
        emitOwnerCamera(avatarStage.getCameraState(), true);
      }
      if (lastSentPose && faceTracker && faceTracker.running) {
        socket.emit('avatar_pose', lastSentPose);
      }
    }
  });

  socket.on('chat_message', (msg) => {
    if (!msg) return;
    appendChatMessage(msg, false);
  });

  socket.on('avatar_pose', (pose) => {
    if (isOwner || !avatarStage) return;
    avatarStage.setPose(pose);
  });

  socket.on('camera_update', (cam) => {
    if (isOwner || !avatarStage) return;
    avatarStage.setRemoteCamera(cam, false);
  });

  socket.on('camera_status', (data) => {
    if (isOwner || !avatarStage || !data) return;
    if (!data.active) {
      avatarStage.clearLivePose();
    }
  });

  socket.on('mic_status', (data) => {
    if (!data) return;
    updateMicUi(Boolean(data.active));
  });

  socket.on('room_closed', (data) => {
    handleRoomClosed((data && data.reason) || 'The room was closed.');
  });
}

// -------------------- Event Bindings --------------------

copyLinkBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(window.location.href);
    copyLinkBtn.textContent = 'Copied!';
    setTimeout(() => {
      copyLinkBtn.textContent = 'Copy Link';
    }, 1500);
  } catch {
    window.prompt('Copy this shareable room link:', window.location.href);
  }
});

resetViewBtn.addEventListener('click', () => {
  if (!isOwner || !avatarStage) return;
  avatarStage.resetCamera();
});

togglePipBtn.addEventListener('click', () => {
  if (!isOwner) return;
  pipHiddenByUser = !pipHiddenByUser;
  if (pipHiddenByUser) {
    webcamPip.classList.add('hidden');
    togglePipBtn.textContent = 'Show Camera Preview';
  } else {
    if (faceTracker && faceTracker.running) {
      webcamPip.classList.remove('hidden');
    }
    togglePipBtn.textContent = 'Hide Camera Preview';
  }
});

toggleCameraBtn.addEventListener('click', () => {
  if (!isOwner || !faceTracker) return;
  if (faceTracker.running) {
    faceTracker.stop();
  } else {
    faceTracker.start();
  }
});

retryCameraBtn.addEventListener('click', () => {
  if (!isOwner || !faceTracker) return;
  faceTracker.start();
});

micBtn.addEventListener('click', async () => {
  if (!isOwner || !voiceManager) return;
  micBtn.disabled = true;
  try {
    await voiceManager.toggleMic();
  } finally {
    micBtn.disabled = false;
  }
});

closeRoomBtn.addEventListener('click', async () => {
  if (!isOwner || roomClosed) return;
  if (!window.confirm('Close this room and disconnect all participants?')) {
    return;
  }
  closeRoomBtn.disabled = true;
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: 'DELETE'
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showVoiceError(data.error || 'Could not close the room.');
      closeRoomBtn.disabled = false;
      return;
    }
    handleRoomClosed('You closed the room.');
  } catch {
    showVoiceError('Network error while closing the room.');
    closeRoomBtn.disabled = false;
  }
});

enableAudioBtn.addEventListener('click', () => {
  if (voiceManager) voiceManager.enablePlayback();
});

toggleSpeakerBtn.addEventListener('click', () => {
  if (!voiceManager) return;
  const muted = voiceManager.toggleSpeakerMute();
  toggleSpeakerBtn.textContent = muted ? 'Speaker: Muted' : 'Speaker: On';
});

leaveRoomBtn.addEventListener('click', () => {
  if (socket && socket.connected) {
    socket.emit('leave_room');
  }
  if (voiceManager) voiceManager.destroy();
  window.location.href = '/dashboard.html';
});

chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  showChatError('');
  if (roomClosed || !socket || !socket.connected) return;

  const text = chatInput.value.trim();
  if (!text) return;

  chatInput.value = '';
  socket.emit('chat_message', { roomId, text }, (res) => {
    if (res && !res.ok) {
      showChatError(res.error || 'Could not send message.');
    }
  });
});

window.addEventListener('beforeunload', () => {
  if (faceTracker) faceTracker.destroy();
  if (voiceManager) voiceManager.destroy();
  if (avatarStage) avatarStage.dispose();
});

// -------------------- Bootstrap --------------------

async function initRoom() {
  if (!roomId) {
    handleRoomClosed('Invalid room link.');
    return;
  }

  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`);
    if (res.status === 401) {
      const next = encodeURIComponent(window.location.pathname);
      window.location.replace(`/login.html?next=${next}`);
      return;
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.room) {
      handleRoomClosed(data.error || 'Room not found or has already been closed.');
      return;
    }

    const room = data.room;
    isOwner = Boolean(room.isOwner);

    document.title = `${room.name} — VTuber Rooms`;
    roomNameEl.textContent = room.name;
    roomOwnerLabelEl.textContent = isOwner
      ? `Host: ${room.ownerUsername} (You)`
      : `Host: ${room.ownerUsername}`;

    if (isOwner) {
      ownerControls.classList.remove('hidden');
      resetViewBtn.classList.remove('hidden');
      togglePipBtn.classList.remove('hidden');
      viewerControls.classList.add('hidden');
      viewerCameraLockBadge.classList.add('hidden');
    } else {
      // Strictly disable creator controls when inside someone else's room.
      toggleCameraBtn.disabled = true;
      micBtn.disabled = true;
      closeRoomBtn.disabled = true;
      resetViewBtn.disabled = true;
      togglePipBtn.disabled = true;

      ownerControls.classList.add('hidden');
      resetViewBtn.classList.add('hidden');
      togglePipBtn.classList.add('hidden');
      viewerControls.classList.remove('hidden');
      viewerCameraLockBadge.classList.remove('hidden');
    }

    // Create the 3D stage BEFORE connecting Socket.IO so initial camera & pose updates are never missed.
    avatarStage = new AvatarStage(avatarContainer, {
      interactive: isOwner,
      onCameraChange: isOwner
        ? (camState, isFinal) => emitOwnerCamera(camState, isFinal)
        : null
    });

    connectSocket(room);
    await loadRoomAvatar(room);
  } catch (err) {
    console.error('Room initialization error:', err);
    handleRoomClosed('Failed to connect to the room.');
  }
}

initRoom();
