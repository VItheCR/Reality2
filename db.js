'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, 'database.sqlite');
const UPLOADS_DIR = path.join(__dirname, 'uploads');

// Ensure uploads directory exists on fresh deploys / ephemeral restarts.
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    vrm_path TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    username TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_messages_room_id ON messages(room_id, id);

  CREATE TABLE IF NOT EXISTS sessions (
    sid TEXT PRIMARY KEY,
    sess TEXT NOT NULL,
    expired INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_expired ON sessions(expired);
`);

const stmts = {
  insertUser: db.prepare(
    'INSERT INTO users (email, password_hash) VALUES (?, ?)'
  ),
  getUserByEmail: db.prepare(
    'SELECT id, email, password_hash, vrm_path, created_at FROM users WHERE email = ?'
  ),
  getUserById: db.prepare(
    'SELECT id, email, vrm_path, created_at FROM users WHERE id = ?'
  ),
  updateUserVrmPath: db.prepare(
    'UPDATE users SET vrm_path = ? WHERE id = ?'
  ),

  insertRoom: db.prepare(
    'INSERT INTO rooms (id, owner_id, name) VALUES (?, ?, ?)'
  ),
  getRoomById: db.prepare(`
    SELECT
      r.id,
      r.owner_id,
      r.name,
      r.created_at,
      u.email AS owner_email,
      u.vrm_path AS owner_vrm_path
    FROM rooms r
    JOIN users u ON u.id = r.owner_id
    WHERE r.id = ?
  `),
  getRoomByOwnerId: db.prepare(
    'SELECT id, owner_id, name, created_at FROM rooms WHERE owner_id = ?'
  ),
  listRooms: db.prepare(`
    SELECT
      r.id,
      r.owner_id,
      r.name,
      r.created_at,
      u.email AS owner_email,
      u.vrm_path AS owner_vrm_path
    FROM rooms r
    JOIN users u ON u.id = r.owner_id
    ORDER BY r.created_at DESC
  `),
  deleteRoomById: db.prepare(
    'DELETE FROM rooms WHERE id = ?'
  ),

  insertMessage: db.prepare(
    'INSERT INTO messages (room_id, user_id, username, text) VALUES (?, ?, ?, ?)'
  ),
  getMessageById: db.prepare(
    'SELECT id, room_id, user_id, username, text, created_at FROM messages WHERE id = ?'
  ),
  pruneMessages: db.prepare(`
    DELETE FROM messages
    WHERE room_id = ?
      AND id NOT IN (
        SELECT id FROM messages
        WHERE room_id = ?
        ORDER BY id DESC
        LIMIT 100
      )
  `),
  getRecentMessages: db.prepare(`
    SELECT id, room_id, user_id, username, text, created_at
    FROM messages
    WHERE room_id = ?
    ORDER BY id DESC
    LIMIT ?
  `),

  getSession: db.prepare(
    'SELECT sess, expired FROM sessions WHERE sid = ?'
  ),
  upsertSession: db.prepare(`
    INSERT INTO sessions (sid, sess, expired)
    VALUES (?, ?, ?)
    ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expired = excluded.expired
  `),
  deleteSession: db.prepare(
    'DELETE FROM sessions WHERE sid = ?'
  ),
  pruneExpiredSessions: db.prepare(
    'DELETE FROM sessions WHERE expired <= ?'
  )
};

// Keep only the latest 100 persisted messages per room atomically.
const addMessageTx = db.transaction((roomId, userId, username, text) => {
  const info = stmts.insertMessage.run(roomId, userId, username, text);
  stmts.pruneMessages.run(roomId, roomId);
  return stmts.getMessageById.get(info.lastInsertRowid);
});

let sessionCleanupTimer = null;

function createSessionStore(session) {
  const Store = session.Store;

  class SQLiteSessionStore extends Store {
    constructor(options = {}) {
      super(options);
      this.defaultTtlMs = options.ttlMs || 7 * 24 * 60 * 60 * 1000;

      sessionCleanupTimer = setInterval(() => {
        try {
          stmts.pruneExpiredSessions.run(Date.now());
        } catch (err) {
          console.error('Failed to prune expired sessions:', err.message);
        }
      }, 15 * 60 * 1000);
      sessionCleanupTimer.unref();
    }

    _getExpiry(sess) {
      if (sess && sess.cookie && sess.cookie.expires) {
        const ts = new Date(sess.cookie.expires).getTime();
        if (!Number.isNaN(ts)) return ts;
      }
      if (sess && sess.cookie && typeof sess.cookie.maxAge === 'number') {
        return Date.now() + sess.cookie.maxAge;
      }
      return Date.now() + this.defaultTtlMs;
    }

    get(sid, callback) {
      try {
        const row = stmts.getSession.get(sid);
        if (!row) return callback(null, null);
        if (row.expired <= Date.now()) {
          stmts.deleteSession.run(sid);
          return callback(null, null);
        }
        return callback(null, JSON.parse(row.sess));
      } catch (err) {
        return callback(err);
      }
    }

    set(sid, sess, callback = () => {}) {
      try {
        const expired = this._getExpiry(sess);
        stmts.upsertSession.run(sid, JSON.stringify(sess), expired);
        return callback(null);
      } catch (err) {
        return callback(err);
      }
    }

    destroy(sid, callback = () => {}) {
      try {
        stmts.deleteSession.run(sid);
        return callback(null);
      } catch (err) {
        return callback(err);
      }
    }

    touch(sid, sess, callback = () => {}) {
      try {
        const expired = this._getExpiry(sess);
        stmts.upsertSession.run(sid, JSON.stringify(sess), expired);
        return callback(null);
      } catch (err) {
        return callback(err);
      }
    }
  }

  return new SQLiteSessionStore();
}

function createUser(email, passwordHash) {
  const info = stmts.insertUser.run(email, passwordHash);
  return stmts.getUserById.get(info.lastInsertRowid);
}

function getUserByEmail(email) {
  return stmts.getUserByEmail.get(email) || null;
}

function getUserById(id) {
  return stmts.getUserById.get(id) || null;
}

function updateUserVrmPath(userId, vrmPath) {
  stmts.updateUserVrmPath.run(vrmPath, userId);
  return stmts.getUserById.get(userId) || null;
}

function createRoom(id, ownerId, name) {
  stmts.insertRoom.run(id, ownerId, name);
  return stmts.getRoomById.get(id);
}

function getRoomById(id) {
  return stmts.getRoomById.get(id) || null;
}

function getRoomByOwnerId(ownerId) {
  return stmts.getRoomByOwnerId.get(ownerId) || null;
}

function listRooms() {
  return stmts.listRooms.all();
}

function deleteRoomById(id) {
  return stmts.deleteRoomById.run(id).changes > 0;
}

function addMessage(roomId, userId, username, text) {
  return addMessageTx(roomId, userId, username, text);
}

function getRecentMessages(roomId, limit = 100) {
  return stmts.getRecentMessages.all(roomId, limit).reverse();
}

function closeDb() {
  if (sessionCleanupTimer) {
    clearInterval(sessionCleanupTimer);
    sessionCleanupTimer = null;
  }
  db.close();
}

module.exports = {
  UPLOADS_DIR,
  createSessionStore,
  createUser,
  getUserByEmail,
  getUserById,
  updateUserVrmPath,
  createRoom,
  getRoomById,
  getRoomByOwnerId,
  listRooms,
  deleteRoomById,
  addMessage,
  getRecentMessages,
  closeDb
};
