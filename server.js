'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const bcrypt = require('bcrypt');
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const { Server } = require('socket.io');

const db = require('./db');

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_VRM_BYTES = 20 * 1024 * 1024; // 20 MB
const OWNER_DISCONNECT_GRACE_MS = 8000;

let sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  sessionSecret = crypto.randomBytes(32).toString('hex');
  console.warn(
    'Warning: SESSION_SECRET is not set. Using an ephemeral random secret for this process.'
  );
}

const ALLOWED_VRM_MIMES = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'model/gltf-binary',
  'application/gltf-binary',
  'model/vrm',
  'application/vrm',
  'application/x-vrm'
]);

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 1e5 // 100 KB cap for signaling / chat payloads
});

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

const sessionMiddleware = session({
  name: 'vtuber_rooms.sid',
  secret: sessionSecret,
  store: db.createSessionStore(session),
  resave: false,
  saveUninitialized: false,
  proxy: IS_PROD,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: IS_PROD,
    maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
  }
});

app.use(sessionMiddleware);

// Share Express session with Socket.IO during the initial handshake only.
io.engine.use((req, res, next) => {
  const isHandshake = req._query && req._query.sid === undefined;
  if (isHandshake) {
    sessionMiddleware(req, res, next);
  } else {
    next();
  }
});

// In-memory state for live room presence, voice status, and latest avatar pose.
const liveRooms = new Map();

function getOrCreateLiveRoom(roomId) {
  let state = liveRooms.get(roomId);
  if (!state) {
    state = {
      participants: new Map(), // socketId -> { socketId, userId, username, isOwner }
      micActive: false,
      cameraActive: false,
      latestPose: null,
      latestCamera: null,
      ownerCleanupTimer: null
    };
    liveRooms.set(roomId, state);
  }
  return state;
}

function emailToUsername(email) {
  if (typeof email !== 'string') return 'User';
  const local = email.split('@')[0].trim();
  return (local || 'User').slice(0, 32);
}

function validateEmail(raw) {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 5 || email.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
  return email;
}

function validatePassword(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length < 6 || raw.length > 128) return null;
  return raw;
}

function validateRoomName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 60) return null;
  return name;
}

function resolveUploadPath(relPath) {
  if (!relPath || typeof relPath !== 'string') return null;
  const uploadsRoot = path.resolve(db.UPLOADS_DIR);
  const fullPath = path.resolve(__dirname, relPath);
  if (!fullPath.startsWith(uploadsRoot + path.sep)) return null;
  return fullPath;
}

function inspectVrm(vrmPath) {
  if (!vrmPath) {
    return {
      hasVrm: false,
      vrmAvailable: false,
      vrmMissing: false,
      vrmUrl: null,
      vrmFilename: null
    };
  }

  const fullPath = resolveUploadPath(vrmPath);
  const filename = path.basename(vrmPath);
  const exists = Boolean(fullPath && fs.existsSync(fullPath));

  return {
    hasVrm: true,
    vrmAvailable: exists,
    vrmMissing: !exists,
    vrmUrl: exists ? `/uploads/${encodeURIComponent(filename)}` : null,
    vrmFilename: filename
  };
}

function safeDeleteUpload(vrmPath) {
  const fullPath = resolveUploadPath(vrmPath);
  if (!fullPath) return;
  try {
    fs.unlinkSync(fullPath);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('Failed to delete old VRM file:', err.message);
    }
  }
}

// All VRM 0.x and VRM 1.0 files are GLB containers starting with ASCII "glTF".
function isValidGlbFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, header, 0, 12, 0);
    if (bytesRead < 12) return false;
    return header.toString('ascii', 0, 4) === 'glTF' && header.readUInt32LE(4) === 2;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function serializeUser(user) {
  const ownedRoom = db.getRoomByOwnerId(user.id);
  const vrm = inspectVrm(user.vrm_path);
  return {
    id: user.id,
    email: user.email,
    username: emailToUsername(user.email),
    createdAt: user.created_at,
    ...vrm,
    ownedRoom: ownedRoom
      ? {
          id: ownedRoom.id,
          name: ownedRoom.name,
          createdAt: ownedRoom.created_at
        }
      : null
  };
}

function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(min, Math.min(max, num));
}

function sanitizePose(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    aa: clamp(raw.aa, 0, 1),
    ih: clamp(raw.ih, 0, 1),
    ou: clamp(raw.ou, 0, 1),
    ee: clamp(raw.ee, 0, 1),
    oh: clamp(raw.oh, 0, 1),
    blink: clamp(raw.blink, 0, 1),
    blinkLeft: clamp(raw.blinkLeft, 0, 1),
    blinkRight: clamp(raw.blinkRight, 0, 1),
    happy: clamp(raw.happy, 0, 1),
    angry: clamp(raw.angry, 0, 1),
    sad: clamp(raw.sad, 0, 1),
    surprised: clamp(raw.surprised, 0, 1),
    browUp: clamp(raw.browUp, 0, 1),
    browDown: clamp(raw.browDown, 0, 1),
    eyeLookX: clamp(raw.eyeLookX, -1, 1),
    eyeLookY: clamp(raw.eyeLookY, -1, 1),
    headPitch: clamp(raw.headPitch, -1.0, 1.0),
    headYaw: clamp(raw.headYaw, -1.2, 1.2),
    headRoll: clamp(raw.headRoll, -0.9, 0.9)
  };
}

function sanitizeCamera(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.pos) || raw.pos.length !== 3) return null;
  if (!Array.isArray(raw.target) || raw.target.length !== 3) return null;

  const pos = raw.pos.map((v) => clamp(v, -25, 25));
  const target = raw.target.map((v) => clamp(v, -25, 25));
  return { pos, target };
}

function buildPresencePayload(roomId) {
  const state = liveRooms.get(roomId);
  if (!state) {
    return { roomId, participants: [], count: 0, micActive: false };
  }

  const byUser = new Map();
  for (const entry of state.participants.values()) {
    let userGroup = byUser.get(entry.userId);
    if (!userGroup) {
      userGroup = {
        userId: entry.userId,
        username: entry.username,
        isOwner: entry.isOwner,
        socketIds: []
      };
      byUser.set(entry.userId, userGroup);
    }
    userGroup.socketIds.push(entry.socketId);
  }

  const participants = Array.from(byUser.values()).sort((a, b) => {
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    return a.username.localeCompare(b.username);
  });

  return {
    roomId,
    participants,
    count: participants.length,
    micActive: state.micActive
  };
}

function countUniqueParticipants(roomId) {
  const state = liveRooms.get(roomId);
  if (!state) return 0;
  const ids = new Set();
  for (const entry of state.participants.values()) {
    ids.add(entry.userId);
  }
  return ids.size;
}

function hasOwnerSocket(state) {
  for (const entry of state.participants.values()) {
    if (entry.isOwner) return true;
  }
  return false;
}

function hasUserSocket(state, userId) {
  for (const entry of state.participants.values()) {
    if (entry.userId === userId) return true;
  }
  return false;
}

function closeRoomAndNotify(roomId, reason) {
  const state = liveRooms.get(roomId);
  if (state && state.ownerCleanupTimer) {
    clearTimeout(state.ownerCleanupTimer);
    state.ownerCleanupTimer = null;
  }

  db.deleteRoomById(roomId);

  const channel = `room:${roomId}`;
  io.to(channel).emit('room_closed', {
    roomId,
    reason: reason || 'This room has been closed.'
  });

  if (state) {
    for (const socketId of state.participants.keys()) {
      const s = io.sockets.sockets.get(socketId);
      if (s) {
        s.leave(channel);
        s.data.roomId = null;
        s.data.isOwner = false;
      }
    }
    liveRooms.delete(roomId);
  }
}

function requireAuth(req, res, next) {
  const userId = req.session && req.session.userId;
  if (!userId) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  const user = db.getUserById(userId);
  if (!user) {
    req.session.destroy(() => {});
    return res.status(401).json({ error: 'Session is no longer valid. Please log in again.' });
  }
  req.user = user;
  return next();
}

function establishSession(req, userId) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.userId = userId;
      req.session.save((saveErr) => {
        if (saveErr) return reject(saveErr);
        resolve();
      });
    });
  });
}

// Configure Multer for .vrm uploads into local uploads/ folder.
const vrmStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdirSync(db.UPLOADS_DIR, { recursive: true });
    cb(null, db.UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const suffix = crypto.randomBytes(6).toString('hex');
    cb(null, `vrm_${req.user.id}_${Date.now()}_${suffix}.vrm`);
  }
});

const uploadVrm = multer({
  storage: vrmStorage,
  limits: {
    fileSize: MAX_VRM_BYTES,
    files: 1
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext !== '.vrm') {
      const err = new Error('Only .vrm files are allowed.');
      err.status = 400;
      return cb(err);
    }

    const mime = (file.mimetype || '').toLowerCase();
    if (!ALLOWED_VRM_MIMES.has(mime)) {
      const err = new Error(`Unsupported MIME type "${mime || 'unknown'}" for a VRM file.`);
      err.status = 400;
      return cb(err);
    }

    return cb(null, true);
  }
}).single('vrm');

// -------------------- REST API --------------------

app.post('/api/register', async (req, res) => {
  try {
    const email = validateEmail(req.body && req.body.email);
    const password = validatePassword(req.body && req.body.password);

    if (!email) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!password) {
      return res
        .status(400)
        .json({ error: 'Password must be between 6 and 128 characters.' });
    }

    if (db.getUserByEmail(email)) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    let user;
    try {
      user = db.createUser(email, passwordHash);
    } catch (err) {
      if (err && err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }
      throw err;
    }

    await establishSession(req, user.id);
    return res.status(201).json({ user: serializeUser(user) });
  } catch (err) {
    console.error('Register error:', err);
    return res.status(500).json({ error: 'Registration failed. Please try again.' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const email = validateEmail(req.body && req.body.email);
    const password = typeof (req.body && req.body.password) === 'string' ? req.body.password : '';

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const user = db.getUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const matches = await bcrypt.compare(password, user.password_hash);
    if (!matches) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    await establishSession(req, user.id);
    return res.json({ user: serializeUser(user) });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Login failed. Please try again.' });
  }
});

app.post('/api/logout', (req, res) => {
  if (!req.session) {
    res.clearCookie('vtuber_rooms.sid');
    return res.json({ ok: true });
  }

  req.session.destroy((err) => {
    res.clearCookie('vtuber_rooms.sid');
    if (err) {
      console.error('Logout error:', err);
      return res.status(500).json({ error: 'Could not log out cleanly.' });
    }
    return res.json({ ok: true });
  });
});

app.get('/api/me', requireAuth, (req, res) => {
  return res.json({ user: serializeUser(req.user) });
});

app.post('/api/upload-vrm', requireAuth, (req, res) => {
  uploadVrm(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ error: 'File is too large. Maximum size is 20 MB.' });
        }
        return res.status(400).json({ error: err.message || 'Invalid file upload.' });
      }
      return res.status(err.status || 400).json({ error: err.message || 'Upload failed.' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'Please select a .vrm file to upload.' });
    }

    if (!isValidGlbFile(req.file.path)) {
      safeDeleteUpload(path.join('uploads', req.file.filename));
      return res.status(400).json({
        error: 'The uploaded file is not a valid VRM (glTF binary) model.'
      });
    }

    const previousVrmPath = req.user.vrm_path;
    const relativePath = path.posix.join('uploads', req.file.filename);
    const updatedUser = db.updateUserVrmPath(req.user.id, relativePath);

    if (previousVrmPath && previousVrmPath !== relativePath) {
      safeDeleteUpload(previousVrmPath);
    }

    return res.json({
      message: 'VRM avatar uploaded successfully.',
      user: serializeUser(updatedUser)
    });
  });
});

// Serve uploaded VRM files safely with graceful handling for Render ephemeral storage resets.
app.get('/uploads/:filename', (req, res) => {
  const filename = req.params.filename;
  if (!/^[a-zA-Z0-9._-]+\.vrm$/.test(filename)) {
    return res.status(400).json({ error: 'Invalid avatar filename.' });
  }

  const fullPath = resolveUploadPath(path.join('uploads', filename));
  if (!fullPath || !fs.existsSync(fullPath)) {
    return res.status(404).json({
      error:
        'Avatar file not found on the server. Ephemeral storage may have been reset; please re-upload the VRM model.'
    });
  }

  res.setHeader('Content-Type', 'model/gltf-binary');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return res.sendFile(fullPath, (err) => {
    if (err && !res.headersSent) {
      res.status(404).json({ error: 'Avatar file could not be read.' });
    }
  });
});

app.get('/api/rooms', (req, res) => {
  const rows = db.listRooms();
  const rooms = rows.map((row) => {
    const vrm = inspectVrm(row.owner_vrm_path);
    return {
      id: row.id,
      name: row.name,
      ownerId: row.owner_id,
      ownerUsername: emailToUsername(row.owner_email),
      participantCount: countUniqueParticipants(row.id),
      vrmAvailable: vrm.vrmAvailable,
      vrmMissing: vrm.vrmMissing,
      createdAt: row.created_at
    };
  });
  return res.json({ rooms });
});

app.post('/api/rooms', requireAuth, (req, res) => {
  const name = validateRoomName(req.body && req.body.name);
  if (!name) {
    return res
      .status(400)
      .json({ error: 'Room name must be between 2 and 60 characters.' });
  }

  const existing = db.getRoomByOwnerId(req.user.id);
  if (existing) {
    return res.status(409).json({
      error: 'You already own an active room. Close it before creating another.',
      existingRoomId: existing.id
    });
  }

  const roomId = crypto.randomBytes(6).toString('hex');
  try {
    const room = db.createRoom(roomId, req.user.id, name);
    getOrCreateLiveRoom(room.id);
    const vrm = inspectVrm(room.owner_vrm_path);
    return res.status(201).json({
      room: {
        id: room.id,
        name: room.name,
        ownerId: room.owner_id,
        ownerUsername: emailToUsername(room.owner_email),
        isOwner: true,
        ...vrm,
        createdAt: room.created_at
      }
    });
  } catch (err) {
    if (err && err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({
        error: 'You already own an active room. Close it before creating another.'
      });
    }
    console.error('Create room error:', err);
    return res.status(500).json({ error: 'Could not create room.' });
  }
});

app.get('/api/rooms/:id', requireAuth, (req, res) => {
  const roomId = req.params.id;
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(roomId)) {
    return res.status(400).json({ error: 'Invalid room ID.' });
  }

  const room = db.getRoomById(roomId);
  if (!room) {
    return res.status(404).json({ error: 'Room not found or has already been closed.' });
  }

  const vrm = inspectVrm(room.owner_vrm_path);
  const presence = buildPresencePayload(room.id);
  const recentMessages = db.getRecentMessages(room.id, 100).map((m) => ({
    id: m.id,
    roomId: m.room_id,
    userId: m.user_id,
    username: m.username,
    isOwner: m.user_id === room.owner_id,
    text: m.text,
    createdAt: m.created_at,
    system: false
  }));

  return res.json({
    room: {
      id: room.id,
      name: room.name,
      ownerId: room.owner_id,
      ownerUsername: emailToUsername(room.owner_email),
      isOwner: room.owner_id === req.user.id,
      ...vrm,
      micActive: presence.micActive,
      participants: presence.participants,
      messages: recentMessages,
      createdAt: room.created_at
    }
  });
});

app.delete('/api/rooms/:id', requireAuth, (req, res) => {
  const roomId = req.params.id;
  const room = db.getRoomById(roomId);
  if (!room) {
    return res.status(404).json({ error: 'Room not found.' });
  }

  // Enforce room ownership strictly on the server.
  if (room.owner_id !== req.user.id) {
    return res.status(403).json({ error: 'Only the room owner can close this room.' });
  }

  closeRoomAndNotify(room.id, 'The room owner closed the room.');
  return res.json({ ok: true });
});

// -------------------- Socket.IO --------------------

io.use((socket, next) => {
  const userId = socket.request.session && socket.request.session.userId;
  if (!userId) {
    return next(new Error('Authentication required'));
  }
  const user = db.getUserById(userId);
  if (!user) {
    return next(new Error('User account not found'));
  }
  socket.user = {
    id: user.id,
    email: user.email,
    username: emailToUsername(user.email)
  };
  socket.data.roomId = null;
  socket.data.isOwner = false;
  socket.data.chatTimestamps = [];
  return next();
});

function handleSocketLeave(socket, explicitLeave) {
  const roomId = socket.data.roomId;
  if (!roomId) return;

  const isOwner = Boolean(socket.data.isOwner);
  const channel = `room:${roomId}`;

  socket.leave(channel);
  socket.data.roomId = null;
  socket.data.isOwner = false;

  const state = liveRooms.get(roomId);
  if (!state) return;

  state.participants.delete(socket.id);

  // If the owner left explicitly or has no remaining tabs open, close the room.
  if (isOwner && !hasOwnerSocket(state)) {
    state.micActive = false;
    state.cameraActive = false;
    state.latestPose = null;
    io.to(channel).emit('mic_status', {
      roomId,
      active: false,
      ownerId: socket.user.id
    });
    io.to(channel).emit('camera_status', {
      roomId,
      active: false
    });

    if (explicitLeave) {
      closeRoomAndNotify(roomId, 'The room owner left and closed the room.');
      return;
    }

    // Brief grace window allows accidental refreshes without destroying the room.
    if (state.ownerCleanupTimer) clearTimeout(state.ownerCleanupTimer);
    state.ownerCleanupTimer = setTimeout(() => {
      const current = liveRooms.get(roomId);
      if (!current || hasOwnerSocket(current)) return;
      if (db.getRoomById(roomId)) {
        closeRoomAndNotify(roomId, 'The room owner disconnected and the room was closed.');
      } else {
        liveRooms.delete(roomId);
      }
    }, OWNER_DISCONNECT_GRACE_MS);
  }

  if (!hasUserSocket(state, socket.user.id)) {
    io.to(channel).emit('chat_message', {
      roomId,
      system: true,
      text: `${socket.user.username} left the room.`,
      createdAt: new Date().toISOString()
    });
  }

  io.to(channel).emit('presence_update', buildPresencePayload(roomId));
}

io.on('connection', (socket) => {
  socket.on('join_room', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const roomId = payload && typeof payload.roomId === 'string' ? payload.roomId.trim() : '';

    const room = db.getRoomById(roomId);
    if (!room) {
      return reply({ ok: false, error: 'Room not found or already closed.' });
    }

    if (socket.data.roomId && socket.data.roomId !== roomId) {
      handleSocketLeave(socket, true);
    }

    const state = getOrCreateLiveRoom(roomId);
    const isOwner = room.owner_id === socket.user.id;
    const alreadyPresent = hasUserSocket(state, socket.user.id);

    if (isOwner && state.ownerCleanupTimer) {
      clearTimeout(state.ownerCleanupTimer);
      state.ownerCleanupTimer = null;
    }

    state.participants.set(socket.id, {
      socketId: socket.id,
      userId: socket.user.id,
      username: socket.user.username,
      isOwner
    });

    socket.data.roomId = roomId;
    socket.data.isOwner = isOwner;
    socket.join(`room:${roomId}`);

    const presence = buildPresencePayload(roomId);
    const recentMessages = db.getRecentMessages(roomId, 100).map((m) => ({
      id: m.id,
      roomId: m.room_id,
      userId: m.user_id,
      username: m.username,
      isOwner: m.user_id === room.owner_id,
      text: m.text,
      createdAt: m.created_at,
      system: false
    }));

    reply({
      ok: true,
      socketId: socket.id,
      isOwner,
      presence,
      messages: recentMessages,
      latestPose: state.latestPose,
      latestCamera: state.latestCamera,
      cameraActive: state.cameraActive
    });

    io.to(`room:${roomId}`).emit('presence_update', presence);

    if (!alreadyPresent) {
      io.to(`room:${roomId}`).emit('chat_message', {
        roomId,
        system: true,
        text: `${socket.user.username} joined the room.`,
        createdAt: new Date().toISOString()
      });
    }
  });

  socket.on('leave_room', () => {
    handleSocketLeave(socket, true);
  });

  socket.on('chat_message', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const roomId = socket.data.roomId;
    if (!roomId) {
      return reply({ ok: false, error: 'You are not in a room.' });
    }

    const room = db.getRoomById(roomId);
    if (!room) {
      return reply({ ok: false, error: 'Room has been closed.' });
    }

    const text = payload && typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!text) {
      return reply({ ok: false, error: 'Message cannot be empty.' });
    }
    if (text.length > 500) {
      return reply({ ok: false, error: 'Message must be 500 characters or fewer.' });
    }

    // Simple per-socket rate limit: max 6 messages per 4 seconds.
    const now = Date.now();
    socket.data.chatTimestamps = socket.data.chatTimestamps.filter((ts) => now - ts < 4000);
    if (socket.data.chatTimestamps.length >= 6) {
      return reply({ ok: false, error: 'You are sending messages too quickly.' });
    }
    socket.data.chatTimestamps.push(now);

    const saved = db.addMessage(roomId, socket.user.id, socket.user.username, text);
    const outgoing = {
      id: saved.id,
      roomId,
      userId: socket.user.id,
      username: socket.user.username,
      isOwner: Boolean(socket.data.isOwner),
      text: saved.text,
      createdAt: saved.created_at,
      system: false
    };

    io.to(`room:${roomId}`).emit('chat_message', outgoing);
    return reply({ ok: true, message: outgoing });
  });

  // Owner-only: relay compact face-tracking parameters (never webcam video).
  socket.on('avatar_pose', (payload) => {
    const roomId = socket.data.roomId;
    if (!roomId || !socket.data.isOwner) return;

    const pose = sanitizePose(payload);
    if (!pose) return;

    const state = liveRooms.get(roomId);
    if (!state) return;
    state.latestPose = pose;
    state.cameraActive = true;

    socket.to(`room:${roomId}`).emit('avatar_pose', pose);
  });

  // Owner-only: sync the 3D scene camera framing so viewers see exactly what the creator shows.
  socket.on('camera_update', (payload) => {
    const roomId = socket.data.roomId;
    if (!roomId || !socket.data.isOwner) return;

    const cam = sanitizeCamera(payload);
    if (!cam) return;

    const state = liveRooms.get(roomId);
    if (!state) return;
    state.latestCamera = cam;

    socket.to(`room:${roomId}`).emit('camera_update', cam);
  });

  // Owner-only: broadcast webcam face-tracking active state.
  socket.on('camera_status', (payload) => {
    const roomId = socket.data.roomId;
    if (!roomId || !socket.data.isOwner) return;

    const state = liveRooms.get(roomId);
    if (!state) return;

    state.cameraActive = Boolean(payload && payload.active);
    if (!state.cameraActive) {
      state.latestPose = null;
    }

    socket.to(`room:${roomId}`).emit('camera_status', {
      roomId,
      active: state.cameraActive
    });
  });

  // Owner-only: broadcast live microphone state.
  socket.on('mic_status', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const roomId = socket.data.roomId;
    if (!roomId || !socket.data.isOwner) {
      return reply({ ok: false, error: 'Only the room owner can use the microphone.' });
    }

    const state = liveRooms.get(roomId);
    if (!state) {
      return reply({ ok: false, error: 'Room is not active.' });
    }

    state.micActive = Boolean(payload && payload.active);
    io.to(`room:${roomId}`).emit('mic_status', {
      roomId,
      active: state.micActive,
      ownerId: socket.user.id
    });
    return reply({ ok: true, active: state.micActive });
  });

  // WebRTC signaling relay: owner -> viewer offers only.
  socket.on('webrtc_offer', (payload) => {
    const roomId = socket.data.roomId;
    if (!roomId || !socket.data.isOwner) return;

    const targetSocketId = payload && payload.targetSocketId;
    const sdp = payload && payload.sdp;
    if (typeof targetSocketId !== 'string' || !sdp) return;

    const state = liveRooms.get(roomId);
    if (!state) return;
    const target = state.participants.get(targetSocketId);
    if (!target || target.isOwner) return;

    io.to(targetSocketId).emit('webrtc_offer', {
      roomId,
      fromSocketId: socket.id,
      sdp
    });
  });

  // WebRTC signaling relay: viewer -> owner answers only.
  socket.on('webrtc_answer', (payload) => {
    const roomId = socket.data.roomId;
    if (!roomId || socket.data.isOwner) return;

    const targetSocketId = payload && payload.targetSocketId;
    const sdp = payload && payload.sdp;
    if (typeof targetSocketId !== 'string' || !sdp) return;

    const state = liveRooms.get(roomId);
    if (!state) return;
    const target = state.participants.get(targetSocketId);
    if (!target || !target.isOwner) return;

    io.to(targetSocketId).emit('webrtc_answer', {
      roomId,
      fromSocketId: socket.id,
      sdp
    });
  });

  // WebRTC ICE relay: strictly between room owner and a viewer in the same room.
  socket.on('webrtc_ice_candidate', (payload) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;

    const targetSocketId = payload && payload.targetSocketId;
    const candidate = payload && payload.candidate;
    if (typeof targetSocketId !== 'string' || !candidate) return;

    const state = liveRooms.get(roomId);
    if (!state) return;
    const sender = state.participants.get(socket.id);
    const target = state.participants.get(targetSocketId);
    if (!sender || !target) return;
    if (sender.isOwner === target.isOwner) return;

    io.to(targetSocketId).emit('webrtc_ice_candidate', {
      roomId,
      fromSocketId: socket.id,
      candidate
    });
  });

  socket.on('disconnect', () => {
    handleSocketLeave(socket, false);
  });
});

// -------------------- Static Pages & Routes --------------------

app.use(express.static(PUBLIC_DIR));

app.get('/login', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

app.get('/register', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'register.html'));
});

app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'dashboard.html'));
});

app.get('/room/:id', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'room.html'));
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api')) {
    return res.status(err.status || 500).json({ error: 'Internal server error.' });
  }
  return res.status(500).send('Internal server error.');
});

server.listen(PORT, () => {
  console.log(`VTuber Rooms listening on http://localhost:${PORT}`);
});

function shutdown() {
  console.log('Shutting down gracefully...');
  io.close(() => {
    server.close(() => {
      db.closeDb();
      process.exit(0);
    });
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
