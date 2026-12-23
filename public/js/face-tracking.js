const MEDIAPIPE_MODULE_URL =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/vision_bundle.mjs';
const MEDIAPIPE_WASM_PATH =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm';
const FACE_LANDMARKER_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function getScore(blendshapeMap, name) {
  return blendshapeMap.get(name) || 0;
}

// Extract pitch/yaw/roll from MediaPipe's 4x4 column-major facial transformation matrix.
function extractHeadRotation(result) {
  const matrices = result.facialTransformationMatrixes;
  if (matrices && matrices.length > 0 && matrices[0].data && matrices[0].data.length >= 16) {
    const m = matrices[0].data;

    // Normalize rotation matrix columns so any uniform scale factor cannot distort Euler angles.
    const sx = Math.hypot(m[0], m[1], m[2]) || 1;
    const sy = Math.hypot(m[4], m[5], m[6]) || 1;
    const sz = Math.hypot(m[8], m[9], m[10]) || 1;

    const r10 = m[1] / sx;
    const r11 = m[5] / sy;
    const r02 = m[8] / sz;
    const r12 = m[9] / sz;
    const r22 = m[10] / sz;

    const rawPitch = Math.asin(clamp(-r12, -1, 1));
    const rawYaw = Math.atan2(r02, r22);
    const rawRoll = Math.atan2(r10, r11);

    // Mirror yaw and roll so the on-screen avatar behaves naturally like a mirror.
    return {
      headPitch: clamp(rawPitch, -0.65, 0.65),
      headYaw: clamp(-rawYaw, -0.85, 0.85),
      headRoll: clamp(-rawRoll, -0.55, 0.55)
    };
  }

  // Fallback using key 3D face landmarks if transformation matrix is unavailable.
  const lm = result.faceLandmarks && result.faceLandmarks[0];
  if (lm && lm.length > 263) {
    const leftEye = lm[33];
    const rightEye = lm[263];
    const nose = lm[1];
    const forehead = lm[10];
    const chin = lm[152];

    const eyeDx = rightEye.x - leftEye.x;
    const eyeDy = rightEye.y - leftEye.y;
    const eyeMidX = (leftEye.x + rightEye.x) * 0.5;
    const eyeMidY = (leftEye.y + rightEye.y) * 0.5;
    const faceHeight = Math.max(0.05, chin.y - forehead.y);

    const roll = Math.atan2(eyeDy, eyeDx);
    const yaw = ((nose.x - eyeMidX) / Math.max(0.05, Math.abs(eyeDx))) * 1.1;
    const pitch = ((nose.y - eyeMidY) / faceHeight - 0.16) * 1.4;

    return {
      headPitch: clamp(pitch, -0.65, 0.65),
      headYaw: clamp(-yaw, -0.85, 0.85),
      headRoll: clamp(-roll, -0.55, 0.55)
    };
  }

  return { headPitch: 0, headYaw: 0, headRoll: 0 };
}

function mapBlendshapesToPose(result) {
  const categories =
    result.faceBlendshapes &&
    result.faceBlendshapes[0] &&
    result.faceBlendshapes[0].categories;
  const hasFaceGeometry =
    (result.facialTransformationMatrixes && result.facialTransformationMatrixes.length > 0) ||
    (result.faceLandmarks && result.faceLandmarks.length > 0);

  if (!categories && !hasFaceGeometry) return null;

  const map = new Map();
  if (categories) {
    for (let i = 0; i < categories.length; i += 1) {
      map.set(categories[i].categoryName, categories[i].score);
    }
  }

  const jawOpen = getScore(map, 'jawOpen');
  const mouthPucker = getScore(map, 'mouthPucker');
  const mouthFunnel = getScore(map, 'mouthFunnel');
  const mouthSmile = (getScore(map, 'mouthSmileLeft') + getScore(map, 'mouthSmileRight')) * 0.5;
  const mouthFrown = (getScore(map, 'mouthFrownLeft') + getScore(map, 'mouthFrownRight')) * 0.5;
  const mouthStretch =
    (getScore(map, 'mouthStretchLeft') + getScore(map, 'mouthStretchRight')) * 0.5;

  // Swap left/right blinks to match the mirrored avatar perspective.
  const blinkLeft = clamp((getScore(map, 'eyeBlinkRight') - 0.08) * 1.35, 0, 1);
  const blinkRight = clamp((getScore(map, 'eyeBlinkLeft') - 0.08) * 1.35, 0, 1);

  const browInnerUp = getScore(map, 'browInnerUp');
  const browOuterUp =
    (getScore(map, 'browOuterUpLeft') + getScore(map, 'browOuterUpRight')) * 0.5;
  const browDown =
    (getScore(map, 'browDownLeft') + getScore(map, 'browDownRight')) * 0.5;
  const eyeWide = (getScore(map, 'eyeWideLeft') + getScore(map, 'eyeWideRight')) * 0.5;

  const eyeLookX = clamp(
    ((getScore(map, 'eyeLookOutLeft') - getScore(map, 'eyeLookInLeft')) +
      (getScore(map, 'eyeLookInRight') - getScore(map, 'eyeLookOutRight'))) *
      0.5,
    -1,
    1
  );
  const eyeLookY = clamp(
    ((getScore(map, 'eyeLookUpLeft') + getScore(map, 'eyeLookUpRight')) -
      (getScore(map, 'eyeLookDownLeft') + getScore(map, 'eyeLookDownRight'))) *
      0.5,
    -1,
    1
  );

  const head = extractHeadRotation(result);

  return {
    aa: clamp(jawOpen * 1.35, 0, 1),
    ih: clamp(mouthStretch * 0.65, 0, 1),
    ou: clamp(Math.max(mouthPucker, mouthFunnel * 0.85), 0, 1),
    ee: clamp(mouthSmile * 0.4 * (1 - jawOpen * 0.45), 0, 1),
    oh: clamp(mouthFunnel * 0.75, 0, 1),
    blink: Math.max(blinkLeft, blinkRight),
    blinkLeft,
    blinkRight,
    happy: clamp((mouthSmile - 0.1) * 1.4, 0, 1),
    angry: clamp((browDown - 0.16) * 1.5, 0, 1),
    sad: clamp((browInnerUp * 0.45 + mouthFrown * 0.65 - 0.18) * 1.4, 0, 1),
    surprised: clamp((browInnerUp * 0.55 + browOuterUp * 0.25 + eyeWide * 0.35 - 0.15) * 1.3, 0, 1),
    browUp: clamp((browInnerUp + browOuterUp) * 0.55, 0, 1),
    browDown: clamp(browDown * 1.15, 0, 1),
    eyeLookX,
    eyeLookY,
    headPitch: head.headPitch,
    headYaw: head.headYaw,
    headRoll: head.headRoll
  };
}

export class FaceTracker {
  constructor({ videoEl, onPose, onStatus }) {
    this.videoEl = videoEl;
    this.onPose = onPose;
    this.onStatus = onStatus || (() => {});
    this.faceLandmarker = null;
    this.stream = null;
    this.running = false;
    this.lastVideoTime = -1;
    this.rafId = null;
    this.timerId = null;
    this._tick = this._tick.bind(this);
    this._onVisibilityChange = this._onVisibilityChange.bind(this);
  }

  async _ensureModel() {
    if (this.faceLandmarker) return this.faceLandmarker;

    this.onStatus({ state: 'loading', message: 'Loading face tracking model...' });
    const vision = await import(MEDIAPIPE_MODULE_URL);
    const { FilesetResolver, FaceLandmarker } = vision;
    const filesetResolver = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_PATH);

    const commonOptions = {
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true
    };

    try {
      this.faceLandmarker = await FaceLandmarker.createFromOptions(filesetResolver, {
        baseOptions: {
          modelAssetPath: FACE_LANDMARKER_MODEL_URL,
          delegate: 'GPU'
        },
        ...commonOptions
      });
    } catch {
      // Fall back to CPU delegate if WebGL/GPU inference fails on the device.
      this.faceLandmarker = await FaceLandmarker.createFromOptions(filesetResolver, {
        baseOptions: {
          modelAssetPath: FACE_LANDMARKER_MODEL_URL,
          delegate: 'CPU'
        },
        ...commonOptions
      });
    }

    return this.faceLandmarker;
  }

  async start() {
    if (this.running) return true;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.onStatus({
        state: 'permission_denied',
        message:
          'Camera permission required. Your browser blocks webcam access on insecure connections (use HTTPS or localhost).'
      });
      return false;
    }

    this.onStatus({ state: 'requesting', message: 'Requesting camera permission...' });

    try {
      // Camera stream stays strictly local in the browser and is never sent to the server.
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          facingMode: 'user'
        },
        audio: false
      });
    } catch (err) {
      let message =
        'Camera permission required for live facial tracking. Allow camera access and click Retry Camera.';
      if (err && (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError')) {
        message =
          'Camera permission required, but no webcam was detected. Connect a camera and click Retry Camera.';
      } else if (err && err.name === 'NotReadableError') {
        message =
          'Camera permission required, but your webcam is currently busy in another app.';
      }
      this.onStatus({ state: 'permission_denied', message });
      return false;
    }

    this.videoEl.srcObject = this.stream;
    try {
      await this.videoEl.play();
    } catch {
      // Ignore autoplay promise quirks on muted video elements.
    }

    try {
      await this._ensureModel();
    } catch (err) {
      this.stop();
      this.onStatus({
        state: 'error',
        message: `Could not load MediaPipe face tracking model: ${(err && err.message) || 'Unknown error'}`
      });
      return false;
    }

    this.running = true;
    this.lastVideoTime = -1;
    document.addEventListener('visibilitychange', this._onVisibilityChange);
    this.onStatus({ state: 'active', message: 'Live tracking active' });
    this._scheduleNext();
    return true;
  }

  _clearScheduled() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.timerId) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  _scheduleNext() {
    if (!this.running) return;
    this._clearScheduled();
    // Use setTimeout while tab is hidden so face tracking continues streaming when switching tabs.
    if (document.hidden) {
      this.timerId = setTimeout(this._tick, 50);
    } else {
      this.rafId = requestAnimationFrame(this._tick);
    }
  }

  _onVisibilityChange() {
    if (this.running) {
      this._scheduleNext();
    }
  }

  _tick() {
    if (!this.running) return;
    this._scheduleNext();

    if (
      !this.faceLandmarker ||
      !this.videoEl ||
      this.videoEl.readyState < 2 ||
      this.videoEl.currentTime === this.lastVideoTime
    ) {
      return;
    }

    this.lastVideoTime = this.videoEl.currentTime;
    try {
      const result = this.faceLandmarker.detectForVideo(this.videoEl, performance.now());
      const pose = mapBlendshapesToPose(result);
      if (pose && typeof this.onPose === 'function') {
        this.onPose(pose);
      }
    } catch (err) {
      console.error('Face tracking frame error:', err);
    }
  }

  stop() {
    this.running = false;
    document.removeEventListener('visibilitychange', this._onVisibilityChange);
    this._clearScheduled();
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.pause();
      this.videoEl.srcObject = null;
    }
    this.onStatus({ state: 'stopped', message: 'Camera paused' });
  }

  destroy() {
    this.stop();
    if (this.faceLandmarker && typeof this.faceLandmarker.close === 'function') {
      try {
        this.faceLandmarker.close();
      } catch {
        // Ignore cleanup errors.
      }
      this.faceLandmarker = null;
    }
  }
}
