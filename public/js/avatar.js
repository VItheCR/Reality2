import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

const NEUTRAL_POSE = {
  aa: 0,
  ih: 0,
  ou: 0,
  ee: 0,
  oh: 0,
  blink: 0,
  blinkLeft: 0,
  blinkRight: 0,
  happy: 0,
  angry: 0,
  sad: 0,
  surprised: 0,
  browUp: 0,
  browDown: 0,
  eyeLookX: 0,
  eyeLookY: 0,
  headPitch: 0,
  headYaw: 0,
  headRoll: 0
};

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

export class AvatarStage {
  constructor(container, { interactive = false, onCameraChange = null } = {}) {
    this.container = container;
    this.interactive = Boolean(interactive);
    this.onCameraChange = typeof onCameraChange === 'function' ? onCameraChange : null;

    this.currentVrm = null;
    this.isVrm0 = false;
    this.targetPose = { ...NEUTRAL_POSE };
    this.smoothPose = { ...NEUTRAL_POSE };
    this.lastLivePoseTime = 0;
    this.disposed = false;

    this.defaultCameraPos = new THREE.Vector3(0, 1.38, 1.5);
    this.defaultTarget = new THREE.Vector3(0, 1.3, 0);

    // Synced camera state driven by the room creator (used when interactive === false).
    this.remoteCamera = null;
    this.remoteCameraPos = this.defaultCameraPos.clone();
    this.remoteCameraTarget = this.defaultTarget.clone();

    const width = Math.max(container.clientWidth, 1);
    const height = Math.max(container.clientHeight, 1);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance'
    });
    this.renderer.setSize(width, height);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();

    this.camera = new THREE.PerspectiveCamera(28, width / height, 0.1, 30);
    this.camera.position.copy(this.defaultCameraPos);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.minDistance = 0.65;
    this.controls.maxDistance = 5.0;
    this.controls.target.copy(this.defaultTarget);

    if (this.interactive) {
      this.renderer.domElement.style.cursor = 'grab';
      this._onControlStart = () => {
        this.renderer.domElement.style.cursor = 'grabbing';
      };
      this._onControlChange = () => {
        this._emitCamera(false);
      };
      this._onControlEnd = () => {
        this.renderer.domElement.style.cursor = 'grab';
        this._emitCamera(true);
      };
      this.controls.addEventListener('start', this._onControlStart);
      this.controls.addEventListener('change', this._onControlChange);
      this.controls.addEventListener('end', this._onControlEnd);
      this.controls.update();
    } else {
      // Viewers cannot rotate, pan, or zoom the camera; they see the creator's exact view.
      this.controls.enabled = false;
      this.controls.enableRotate = false;
      this.controls.enableZoom = false;
      this.controls.enablePan = false;
      this.renderer.domElement.style.pointerEvents = 'none';
      this.camera.lookAt(this.defaultTarget);
    }

    // Soft studio 3-point lighting that flatters both MToon and PBR VRM shaders.
    const hemiLight = new THREE.HemisphereLight(0xdce6ff, 0x262c3f, 1.35);
    this.scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
    keyLight.position.set(1.4, 2.4, 2.4);
    this.scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x8a7dff, 0.9);
    rimLight.position.set(-2.0, 1.8, -1.8);
    this.scene.add(rimLight);

    // Subtle dark floor grid for spatial depth.
    const grid = new THREE.GridHelper(6, 16, 0x2c364d, 0x1a2030);
    grid.position.y = 0;
    this.scene.add(grid);

    this.loader = new GLTFLoader();
    this.loader.crossOrigin = 'anonymous';
    this.loader.register((parser) => new VRMLoaderPlugin(parser));

    this._resizeObserver = new ResizeObserver(() => this._handleResize());
    this._resizeObserver.observe(container);

    this._lastFrameMs = performance.now();
    this._startMs = this._lastFrameMs;
    this._rafId = null;
    this._animate = this._animate.bind(this);
    this._rafId = requestAnimationFrame(this._animate);
  }

  _handleResize() {
    if (this.disposed) return;
    const width = Math.max(this.container.clientWidth, 1);
    const height = Math.max(this.container.clientHeight, 1);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  }

  async loadVrm(url, onProgress) {
    return new Promise((resolve, reject) => {
      this.loader.load(
        url,
        (gltf) => {
          if (this.disposed) return resolve(null);

          const vrm = gltf.userData.vrm;
          if (!vrm) {
            return reject(new Error('Loaded file does not contain valid VRM metadata.'));
          }

          this.unloadVrm();

          VRMUtils.removeUnnecessaryVertices(gltf.scene);
          VRMUtils.combineSkeletons(gltf.scene);
          VRMUtils.combineMorphs(vrm);
          VRMUtils.rotateVRM0(vrm);

          vrm.scene.traverse((obj) => {
            obj.frustumCulled = false;
          });

          this.currentVrm = vrm;
          this.isVrm0 = Boolean(vrm.meta && vrm.meta.metaVersion === '0');
          this.scene.add(vrm.scene);

          this._applyRelaxedArmPose(vrm);
          vrm.update(0);
          vrm.scene.updateMatrixWorld(true);
          this._frameAvatar(vrm);

          resolve(vrm);
        },
        (progress) => {
          if (typeof onProgress === 'function' && progress.total > 0) {
            onProgress(Math.min(100, Math.round((progress.loaded / progress.total) * 100)));
          }
        },
        (err) => {
          reject(err || new Error('Failed to load VRM model.'));
        }
      );
    });
  }

  unloadVrm() {
    if (!this.currentVrm) return;
    this.scene.remove(this.currentVrm.scene);
    VRMUtils.deepDispose(this.currentVrm.scene);
    this.currentVrm = null;
  }

  _applyRelaxedArmPose(vrm) {
    if (!vrm.humanoid) return;
    // VRM 0.x normalized bone local X/Z axes point opposite to VRM 1.0 after rotateVRM0.
    const dirSign = this.isVrm0 ? -1 : 1;

    const leftUpperArm = vrm.humanoid.getNormalizedBoneNode('leftUpperArm');
    const rightUpperArm = vrm.humanoid.getNormalizedBoneNode('rightUpperArm');
    const leftLowerArm = vrm.humanoid.getNormalizedBoneNode('leftLowerArm');
    const rightLowerArm = vrm.humanoid.getNormalizedBoneNode('rightLowerArm');

    if (leftUpperArm) {
      leftUpperArm.rotation.set(0.06 * dirSign, 0, -1.18 * dirSign);
    }
    if (rightUpperArm) {
      rightUpperArm.rotation.set(0.06 * dirSign, 0, 1.18 * dirSign);
    }
    if (leftLowerArm) {
      leftLowerArm.rotation.set(0, 0.14, -0.08 * dirSign);
    }
    if (rightLowerArm) {
      rightLowerArm.rotation.set(0, -0.14, 0.08 * dirSign);
    }
  }

  _frameAvatar(vrm) {
    const headPos = new THREE.Vector3();
    const headNode = vrm.humanoid && vrm.humanoid.getNormalizedBoneNode('head');

    if (headNode) {
      headNode.getWorldPosition(headPos);
    } else {
      const box = new THREE.Box3().setFromObject(vrm.scene);
      headPos.set(0, box.max.y * 0.85, 0);
    }

    const focusY = Math.max(0.4, headPos.y - 0.08);
    this.defaultTarget.set(0, focusY, 0);
    this.defaultCameraPos.set(0, focusY + 0.04, 1.45);

    if (this.interactive) {
      this.resetCamera();
    } else if (!this.remoteCamera) {
      this.camera.position.copy(this.defaultCameraPos);
      this.controls.target.copy(this.defaultTarget);
      this.camera.lookAt(this.controls.target);
    }
  }

  getCameraState() {
    const r = (n) => Math.round(n * 10000) / 10000;
    return {
      pos: [r(this.camera.position.x), r(this.camera.position.y), r(this.camera.position.z)],
      target: [r(this.controls.target.x), r(this.controls.target.y), r(this.controls.target.z)]
    };
  }

  _emitCamera(isFinal) {
    if (!this.interactive || !this.onCameraChange) return;
    this.onCameraChange(this.getCameraState(), Boolean(isFinal));
  }

  setRemoteCamera(cam, immediate = false) {
    if (this.interactive || !cam) return;
    if (!Array.isArray(cam.pos) || cam.pos.length !== 3) return;
    if (!Array.isArray(cam.target) || cam.target.length !== 3) return;

    const firstSync = !this.remoteCamera;
    this.remoteCamera = cam;
    this.remoteCameraPos.set(cam.pos[0], cam.pos[1], cam.pos[2]);
    this.remoteCameraTarget.set(cam.target[0], cam.target[1], cam.target[2]);

    if (immediate || firstSync) {
      this.camera.position.copy(this.remoteCameraPos);
      this.controls.target.copy(this.remoteCameraTarget);
      this.camera.lookAt(this.controls.target);
    }
  }

  resetCamera() {
    if (!this.interactive) return;
    this.camera.position.copy(this.defaultCameraPos);
    this.controls.target.copy(this.defaultTarget);
    this.controls.update();
    this._emitCamera(true);
  }

  setPose(pose) {
    if (!pose || typeof pose !== 'object') return;
    for (const key of Object.keys(NEUTRAL_POSE)) {
      if (typeof pose[key] === 'number' && Number.isFinite(pose[key])) {
        this.targetPose[key] = pose[key];
      }
    }
    this.lastLivePoseTime = performance.now();
  }

  clearLivePose() {
    this.lastLivePoseTime = 0;
  }

  _setExpression(manager, name, value) {
    if (!manager || !manager.getExpression(name)) return;
    manager.setValue(name, clamp(value, 0, 1));
  }

  _applyRigAndExpressions(vrm, delta, elapsed) {
    const isLive = performance.now() - this.lastLivePoseTime < 6000;
    const smoothFactor = 1 - Math.exp(-16 * delta);

    // Fall back to a gentle idle pose when live tracking is inactive or camera is denied.
    const desired = isLive ? this.targetPose : NEUTRAL_POSE;
    for (const key of Object.keys(NEUTRAL_POSE)) {
      this.smoothPose[key] = lerp(this.smoothPose[key], desired[key], smoothFactor);
    }

    const p = this.smoothPose;
    const dirSign = this.isVrm0 ? -1 : 1;

    // Gentle idle breathing and occasional blink when no live face tracking is active.
    const breath = Math.sin(elapsed * 1.55) * 0.015;
    let idleBlink = 0;
    if (!isLive) {
      const blinkPhase = elapsed % 4.4;
      if (blinkPhase > 4.22) {
        idleBlink = Math.sin(((blinkPhase - 4.22) / 0.18) * Math.PI);
      }
    }

    // Apply expressions.
    const expr = vrm.expressionManager;
    if (expr) {
      this._setExpression(expr, 'aa', p.aa);
      this._setExpression(expr, 'ih', p.ih);
      this._setExpression(expr, 'ou', p.ou);
      this._setExpression(expr, 'ee', p.ee);
      this._setExpression(expr, 'oh', p.oh);

      const bLeft = isLive ? p.blinkLeft : idleBlink;
      const bRight = isLive ? p.blinkRight : idleBlink;
      const hasSplitBlink =
        Boolean(expr.getExpression('blinkLeft')) && Boolean(expr.getExpression('blinkRight'));

      if (hasSplitBlink) {
        this._setExpression(expr, 'blinkLeft', bLeft);
        this._setExpression(expr, 'blinkRight', bRight);
      } else {
        this._setExpression(expr, 'blink', Math.max(bLeft, bRight, p.blink));
      }

      this._setExpression(expr, 'happy', p.happy);
      this._setExpression(expr, 'angry', Math.max(p.angry, p.browDown * 0.7));
      this._setExpression(expr, 'sad', p.sad);
      this._setExpression(expr, 'surprised', Math.max(p.surprised, p.browUp * 0.65));

      // Support optional custom ARKit brow expressions if present on the uploaded VRM.
      this._setExpression(expr, 'browInnerUp', p.browUp);
      this._setExpression(expr, 'browDownLeft', p.browDown);
      this._setExpression(expr, 'browDownRight', p.browDown);
    }

    // Drive eye gaze through VRM's native lookAt applier (handles both bone and expression eyes).
    if (vrm.lookAt) {
      vrm.lookAt.yaw = clamp(p.eyeLookX * 22, -25, 25);
      vrm.lookAt.pitch = clamp(p.eyeLookY * 16, -20, 20);
    } else if (expr) {
      this._setExpression(expr, 'lookRight', Math.max(0, p.eyeLookX));
      this._setExpression(expr, 'lookLeft', Math.max(0, -p.eyeLookX));
      this._setExpression(expr, 'lookUp', Math.max(0, p.eyeLookY));
      this._setExpression(expr, 'lookDown', Math.max(0, -p.eyeLookY));
    }

    // Apply head, neck, and spine rotations.
    if (vrm.humanoid) {
      const idleYaw = isLive ? 0 : Math.sin(elapsed * 0.65) * 0.04;
      const idlePitch = isLive ? 0 : Math.sin(elapsed * 0.9) * 0.02;

      const pitch = (p.headPitch + idlePitch) * dirSign;
      const yaw = p.headYaw + idleYaw;
      const roll = p.headRoll * dirSign;

      const head = vrm.humanoid.getNormalizedBoneNode('head');
      const neck = vrm.humanoid.getNormalizedBoneNode('neck');
      const spine = vrm.humanoid.getNormalizedBoneNode('spine');

      // Split head rotation across head and neck when a neck bone exists; otherwise apply full rotation to head.
      const headWeight = neck ? 0.68 : 1.0;
      const neckWeight = neck ? 0.32 : 0;

      if (head) {
        head.rotation.order = 'YXZ';
        head.rotation.set(pitch * headWeight, yaw * headWeight, roll * headWeight);
      }
      if (neck) {
        neck.rotation.order = 'YXZ';
        neck.rotation.set(pitch * neckWeight, yaw * neckWeight, roll * neckWeight);
      }
      if (spine) {
        spine.rotation.order = 'YXZ';
        spine.rotation.set(
          (breath + p.headPitch * 0.1) * dirSign,
          yaw * 0.12,
          roll * 0.08
        );
      }

      if (!vrm.lookAt) {
        const leftEye = vrm.humanoid.getNormalizedBoneNode('leftEye');
        const rightEye = vrm.humanoid.getNormalizedBoneNode('rightEye');
        if (leftEye && rightEye) {
          const eyeX = clamp(-p.eyeLookY * 0.16, -0.2, 0.2) * dirSign;
          const eyeY = clamp(p.eyeLookX * 0.22, -0.25, 0.25);
          leftEye.rotation.set(eyeX, eyeY, 0);
          rightEye.rotation.set(eyeX, eyeY, 0);
        }
      }
    }
  }

  _animate(nowMs) {
    if (this.disposed) return;
    this._rafId = requestAnimationFrame(this._animate);

    const delta = Math.min((nowMs - this._lastFrameMs) / 1000, 0.1);
    this._lastFrameMs = nowMs;
    const elapsed = (nowMs - this._startMs) / 1000;

    if (this.currentVrm) {
      this._applyRigAndExpressions(this.currentVrm, delta, elapsed);
      this.currentVrm.update(delta);
    }

    if (this.interactive) {
      this.controls.update();
    } else if (this.remoteCamera) {
      const camSmooth = 1 - Math.exp(-14 * delta);
      this.camera.position.lerp(this.remoteCameraPos, camSmooth);
      this.controls.target.lerp(this.remoteCameraTarget, camSmooth);
      this.camera.lookAt(this.controls.target);
    }

    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.disposed = true;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    if (this._resizeObserver) this._resizeObserver.disconnect();
    if (this.interactive && this.controls) {
      if (this._onControlStart) this.controls.removeEventListener('start', this._onControlStart);
      if (this._onControlChange) this.controls.removeEventListener('change', this._onControlChange);
      if (this._onControlEnd) this.controls.removeEventListener('end', this._onControlEnd);
    }
    this.unloadVrm();
    this.controls.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement && this.renderer.domElement.parentNode) {
      this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
    }
  }
}
