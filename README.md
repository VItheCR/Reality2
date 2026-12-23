# VTuber Rooms

A minimal, browser-based service where users register, upload a `.vrm` 3D avatar, track their facial expressions locally via webcam, and host shareable rooms with owner-only voice and real-time text chat.

## Features

- **Email + Password Authentication**: Passwords hashed with `bcrypt`, sessions stored in SQLite via `express-session` using signed HTTP-only cookies.
- **VRM Avatar Uploads**: Upload or replace a `.vrm` file (up to 20 MB) with file extension, MIME type, and GLB binary header validation. Rendered in-browser using Three.js and `@pixiv/three-vrm`.
- **Private Client-Side Face Tracking**: Powered by MediaPipe Face Landmarker (`@mediapipe/tasks-vision`) running completely in the browser. Only lightweight expression and head rotation values are relayed to room viewers—camera video is never uploaded to the server.
- **Single-Owned Rooms**: Any logged-in user can create one active room at a time, accessible via `/room/:id` or the public room list. Closing the room or disconnecting as owner deletes the room and notifies participants.
- **Owner-Only WebRTC Voice**: Peer-to-peer send-only audio from the room owner to viewers inside the same room using Socket.IO strictly as a signaling relay. Viewers receive listen-only audio and never access a microphone.
- **Real-Time Chat & Presence**: Powered by Socket.IO with the latest 100 chat messages per room persisted in SQLite, plus live participant presence and system join/leave/close notices.

## Requirements

- **Node.js 20+** (recommended: Node.js 20 LTS or 22 LTS)
- A modern browser with WebGL and WebRTC support (Chrome, Edge, Firefox, or Safari)

## Local Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. (Optional) Set a persistent session secret:
   ```bash
   # macOS / Linux
   export SESSION_SECRET="replace-with-a-long-random-secret"

   # Windows PowerShell
   $env:SESSION_SECRET="replace-with-a-long-random-secret"
   ```

3. Start the server:
   ```bash
   npm start
   ```

4. Open `http://localhost:3000` in your browser.

> **Note on camera and microphone permissions:** Browsers allow webcam and microphone access on `http://localhost` and any `https://` origin. Accessing via a plain HTTP LAN IP will block `getUserMedia`.

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | Port Express listens on (set automatically by Render). |
| `NODE_ENV` | Recommended in prod | `development` | Set to `production` behind HTTPS proxies (enables `Secure` session cookies). |
| `SESSION_SECRET` | Recommended | Random per boot | Secret used to sign session cookies. |

## Deploying to Render.com (Free Tier)

### Option 1: Deploy with `render.yaml` (Blueprint)

1. Push this repository to GitHub, GitLab, or Bitbucket.
2. In the Render dashboard, click **New +** -> **Blueprint** and select your repository.
3. Render automatically reads `render.yaml`, installs dependencies with `npm install`, starts with `npm start`, sets `NODE_ENV=production`, and generates a secure `SESSION_SECRET`.

### Option 2: Manual Web Service Setup

1. In the Render dashboard, click **New +** -> **Web Service** and connect your repository.
2. Configure the service settings:
   - **Runtime**: `Node`
   - **Plan**: `Free`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
3. Add environment variables:
   - `NODE_ENV` = `production`
   - `SESSION_SECRET` = *(click Generate or enter a long random string)*
4. Click **Create Web Service**.

### Render Free Tier Notes

- **Ephemeral disk**: Render's free tier resets the local filesystem (`database.sqlite` and `uploads/`) on redeploys and restarts. If a previously uploaded VRM file is missing after a restart, VTuber Rooms handles the missing file gracefully with a clear notice rather than crashing.
- **Cold starts**: Free instances sleep after inactivity and wake automatically on the next HTTP request.
- **Voice over strict NATs**: WebRTC uses public STUN servers. Most home and mobile networks connect directly, though restrictive corporate firewalls may require adding a TURN server in `public/js/voice.js`.
