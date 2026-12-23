(() => {
  'use strict';

  const MAX_VRM_BYTES = 20 * 1024 * 1024;
  let currentUser = null;

  const userEmailEl = document.getElementById('user-email');
  const logoutBtn = document.getElementById('logout-btn');

  const vrmBadge = document.getElementById('vrm-status-badge');
  const vrmText = document.getElementById('vrm-status-text');
  const vrmAlert = document.getElementById('vrm-alert');
  const vrmForm = document.getElementById('vrm-upload-form');
  const vrmFileInput = document.getElementById('vrm-file');
  const vrmUploadBtn = document.getElementById('vrm-upload-btn');

  const roomAlert = document.getElementById('room-alert');
  const ownedRoomBox = document.getElementById('owned-room-box');
  const ownedRoomName = document.getElementById('owned-room-name');
  const enterOwnedRoomLink = document.getElementById('enter-owned-room-link');
  const copyOwnedRoomBtn = document.getElementById('copy-owned-room-btn');
  const closeOwnedRoomBtn = document.getElementById('close-owned-room-btn');

  const createRoomForm = document.getElementById('create-room-form');
  const roomNameInput = document.getElementById('room-name');
  const createRoomBtn = document.getElementById('create-room-btn');
  const createRoomHint = document.getElementById('create-room-hint');

  const roomsCountEl = document.getElementById('rooms-count');
  const refreshRoomsBtn = document.getElementById('refresh-rooms-btn');
  const roomsListEl = document.getElementById('rooms-list');

  function setAlert(el, type, message) {
    if (!message) {
      el.textContent = '';
      el.className = 'alert hidden';
      return;
    }
    el.textContent = message;
    el.className = `alert alert-${type}`;
  }

  function renderUser(user) {
    currentUser = user;
    userEmailEl.textContent = user.email;

    if (user.vrmAvailable) {
      vrmBadge.textContent = 'Ready';
      vrmBadge.className = 'badge badge-success';
      vrmText.textContent = `Uploaded model: ${user.vrmFilename}. You can replace it anytime.`;
      vrmUploadBtn.textContent = 'Replace VRM Model';
    } else if (user.vrmMissing) {
      vrmBadge.textContent = 'Missing';
      vrmBadge.className = 'badge badge-warning';
      vrmText.textContent =
        'Your previous VRM file is no longer on the server (ephemeral storage may have reset). Please upload your .vrm file again.';
      vrmUploadBtn.textContent = 'Re-upload VRM Model';
    } else {
      vrmBadge.textContent = 'Not Uploaded';
      vrmBadge.className = 'badge badge-muted';
      vrmText.textContent =
        'Upload a .vrm 3D avatar (up to 20 MB) so viewers see your avatar when you host a room.';
      vrmUploadBtn.textContent = 'Upload VRM Model';
    }

    if (user.ownedRoom) {
      ownedRoomBox.classList.remove('hidden');
      ownedRoomName.textContent = user.ownedRoom.name;
      enterOwnedRoomLink.href = `/room/${encodeURIComponent(user.ownedRoom.id)}`;

      roomNameInput.disabled = true;
      createRoomBtn.disabled = true;
      createRoomHint.classList.remove('hidden');
    } else {
      ownedRoomBox.classList.add('hidden');
      roomNameInput.disabled = false;
      createRoomBtn.disabled = false;
      createRoomHint.classList.add('hidden');
    }
  }

  async function fetchCurrentUser() {
    const res = await fetch('/api/me');
    if (res.status === 401) {
      window.location.replace('/login.html?next=/dashboard.html');
      return null;
    }
    if (!res.ok) {
      throw new Error('Could not load account information.');
    }
    const data = await res.json();
    renderUser(data.user);
    return data.user;
  }

  async function fetchRooms() {
    try {
      const res = await fetch('/api/rooms');
      if (!res.ok) throw new Error('Failed to load rooms');
      const { rooms } = await res.json();

      roomsCountEl.textContent = `${rooms.length} open`;
      roomsListEl.textContent = '';

      if (rooms.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = 'No open rooms yet. Create one on the left to start streaming.';
        roomsListEl.appendChild(empty);
        return;
      }

      rooms.forEach((room) => {
        const item = document.createElement('div');
        item.className = 'room-item';

        const info = document.createElement('div');
        info.className = 'room-item-info';

        const title = document.createElement('div');
        title.className = 'room-item-title';
        title.textContent = room.name;

        const meta = document.createElement('div');
        meta.className = 'room-item-meta';

        const hostSpan = document.createElement('span');
        hostSpan.textContent = `Host: ${room.ownerUsername}`;
        meta.appendChild(hostSpan);

        const countSpan = document.createElement('span');
        countSpan.textContent = `${room.participantCount} online`;
        meta.appendChild(countSpan);

        if (currentUser && room.ownerId === currentUser.id) {
          const ownBadge = document.createElement('span');
          ownBadge.className = 'badge badge-accent';
          ownBadge.textContent = 'Your room';
          meta.appendChild(ownBadge);
        }

        if (room.vrmAvailable) {
          const vrmStatus = document.createElement('span');
          vrmStatus.className = 'badge badge-success';
          vrmStatus.textContent = 'VRM Ready';
          meta.appendChild(vrmStatus);
        } else {
          const vrmStatus = document.createElement('span');
          vrmStatus.className = 'badge badge-warning';
          vrmStatus.textContent = 'No VRM';
          meta.appendChild(vrmStatus);
        }

        info.appendChild(title);
        info.appendChild(meta);

        const joinLink = document.createElement('a');
        joinLink.className = 'btn btn-primary btn-sm';
        joinLink.href = `/room/${encodeURIComponent(room.id)}`;
        joinLink.textContent =
          currentUser && room.ownerId === currentUser.id ? 'Enter Room' : 'Join Room';

        item.appendChild(info);
        item.appendChild(joinLink);
        roomsListEl.appendChild(item);
      });
    } catch {
      roomsListEl.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'Could not load open rooms. Please click Refresh to retry.';
      roomsListEl.appendChild(empty);
    }
  }

  vrmForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    setAlert(vrmAlert, '', '');

    const file = vrmFileInput.files && vrmFileInput.files[0];
    if (!file) {
      setAlert(vrmAlert, 'error', 'Please select a .vrm file first.');
      return;
    }
    if (!file.name.toLowerCase().endsWith('.vrm')) {
      setAlert(vrmAlert, 'error', 'Only .vrm files are supported.');
      return;
    }
    if (file.size > MAX_VRM_BYTES) {
      setAlert(vrmAlert, 'error', 'File exceeds the 20 MB maximum size limit.');
      return;
    }

    const formData = new FormData();
    formData.append('vrm', file);

    vrmUploadBtn.disabled = true;
    vrmUploadBtn.textContent = 'Uploading...';

    try {
      const res = await fetch('/api/upload-vrm', {
        method: 'POST',
        body: formData
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        setAlert(vrmAlert, 'error', data.error || 'Failed to upload VRM file.');
        renderUser(currentUser);
      } else {
        vrmFileInput.value = '';
        renderUser(data.user);
        setAlert(vrmAlert, 'success', data.message || 'VRM avatar uploaded successfully.');
        fetchRooms();
      }
    } catch {
      setAlert(vrmAlert, 'error', 'Network error while uploading VRM file.');
      renderUser(currentUser);
    } finally {
      vrmUploadBtn.disabled = false;
    }
  });

  createRoomForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    setAlert(roomAlert, '', '');

    const name = roomNameInput.value.trim();
    if (name.length < 2 || name.length > 60) {
      setAlert(roomAlert, 'error', 'Room name must be between 2 and 60 characters.');
      return;
    }

    createRoomBtn.disabled = true;
    createRoomBtn.textContent = 'Creating...';

    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        setAlert(roomAlert, 'error', data.error || 'Could not create room.');
        await fetchCurrentUser();
        createRoomBtn.textContent = 'Create Room';
        return;
      }

      window.location.href = `/room/${encodeURIComponent(data.room.id)}`;
    } catch {
      setAlert(roomAlert, 'error', 'Network error while creating room.');
      createRoomBtn.disabled = false;
      createRoomBtn.textContent = 'Create Room';
    }
  });

  copyOwnedRoomBtn.addEventListener('click', async () => {
    if (!currentUser || !currentUser.ownedRoom) return;
    const url = `${window.location.origin}/room/${encodeURIComponent(currentUser.ownedRoom.id)}`;
    try {
      await navigator.clipboard.writeText(url);
      copyOwnedRoomBtn.textContent = 'Copied!';
      setTimeout(() => {
        copyOwnedRoomBtn.textContent = 'Copy Link';
      }, 1500);
    } catch {
      setAlert(roomAlert, 'warning', `Shareable link: ${url}`);
    }
  });

  closeOwnedRoomBtn.addEventListener('click', async () => {
    if (!currentUser || !currentUser.ownedRoom) return;
    if (!window.confirm('Close your active room and disconnect all participants?')) {
      return;
    }

    setAlert(roomAlert, '', '');
    closeOwnedRoomBtn.disabled = true;

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(currentUser.ownedRoom.id)}`, {
        method: 'DELETE'
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAlert(roomAlert, 'error', data.error || 'Failed to close room.');
      } else {
        setAlert(roomAlert, 'success', 'Room closed.');
        await fetchCurrentUser();
        await fetchRooms();
      }
    } catch {
      setAlert(roomAlert, 'error', 'Network error while closing room.');
    } finally {
      closeOwnedRoomBtn.disabled = false;
    }
  });

  logoutBtn.addEventListener('click', async () => {
    logoutBtn.disabled = true;
    try {
      await fetch('/api/logout', { method: 'POST' });
    } finally {
      window.location.replace('/login.html');
    }
  });

  refreshRoomsBtn.addEventListener('click', fetchRooms);

  async function init() {
    try {
      const user = await fetchCurrentUser();
      if (!user) return;
      await fetchRooms();
      // Keep the room list fresh periodically.
      setInterval(() => {
        fetchRooms();
      }, 10000);
    } catch (err) {
      setAlert(roomAlert, 'error', err.message || 'Failed to initialize dashboard.');
    }
  }

  init();
})();
