import { PerspectiveCamera, Scene, Vector2, WebGLRenderer } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { computeOrbitPose } from './playground/autoOrbit.js';
import { readTreeConfig } from './tree/config.js';
import { installDragRotate } from './tree/dragRotate.js';
import {
  createTreePedestal,
  createBloomComposer,
  createUnderwaterBackground,
  createUnderwaterFog,
  installUnderwaterLighting,
} from './tree/scene.js';
import { TreeSession } from './tree/session.js';

// ------------------------------------------------------------------
// Config + canvas
// ------------------------------------------------------------------
const config = readTreeConfig();
const canvas = document.getElementById('gl') as HTMLCanvasElement;
const modeBadge = document.getElementById('mode-badge')!;
modeBadge.textContent = `${config.mode}${config.readonly ? ' · readonly' : ''}`;

// ------------------------------------------------------------------
// Renderer + scene
// ------------------------------------------------------------------
const renderer = new WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));

const scene = new Scene();
scene.background = createUnderwaterBackground();
scene.fog = createUnderwaterFog();
renderer.setClearColor(0x01060d, 1);

installUnderwaterLighting(scene);
scene.add(createTreePedestal());

// ------------------------------------------------------------------
// Camera + controls
// ------------------------------------------------------------------
const camera = new PerspectiveCamera(50, 1, 0.01, 20);
camera.position.set(0.45, 0.2, 0);
camera.lookAt(0, 0, 0);

const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 0, 0);
controls.minDistance = 0.2;
controls.maxDistance = 1.2;
controls.maxPolarAngle = Math.PI / 2 - 0.05;
controls.enableDamping = true;

const bloomSetup = createBloomComposer(renderer, scene, camera);

// ------------------------------------------------------------------
// The tree and its controls
// ------------------------------------------------------------------
const session = new TreeSession({
  pickerRoot: document.getElementById('picker')!,
  hintEl: document.getElementById('hint')!,
  verb: 'Click',
  simple: config.mode !== 'screen' && window.matchMedia('(pointer: coarse)').matches,
});
scene.add(session.reef.anchor);

// ------------------------------------------------------------------
// Pointer-drag: rotate ghost in place instead of orbiting while placing.
// ------------------------------------------------------------------
let suppressNextClick = false;

// Drag-to-rotate only engages when a ghost is actually pending. When placing is
// blocked there's no ghost on-screen, so drags fall through to OrbitControls
// (camera orbit) rather than being captured for a no-op GHOST_ROTATED dispatch.
installDragRotate(canvas, {
  canRotate: () => session.state.kind === 'placing' && !session.state.blocked,
  keepControlsEnabled: config.mode === 'screen',
  setControlsEnabled: (enabled) => {
    controls.enabled = enabled;
  },
  onRotate: (deltaRad) => session.dispatch({ type: 'GHOST_ROTATED', deltaRad }),
  onDragEnd: (moved) => {
    suppressNextClick = moved;
  },
});

// ------------------------------------------------------------------
// Click (attach-orb pick) — interactive mode only
// ------------------------------------------------------------------
if (config.mode === 'interactive') {
  session.picker.show();
  canvas.addEventListener('click', (ev) => {
    if (suppressNextClick) { suppressNextClick = false; return; }
    const rect = canvas.getBoundingClientRect();
    const ndc = new Vector2(
      ((ev.clientX - rect.left) / rect.width) * 2 - 1,
      -(((ev.clientY - rect.top) / rect.height) * 2 - 1),
    );
    session.pick(ndc, camera);
  });
}

// ------------------------------------------------------------------
// Resize
// ------------------------------------------------------------------
function resize(): void {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  bloomSetup.composer.setSize(w, h);
  bloomSetup.bloomPass.resolution.set(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

session.start();

// ------------------------------------------------------------------
// Render loop
// ------------------------------------------------------------------
function loop(t: number): void {
  const tSec = t / 1000;
  session.update(tSec);

  if (config.mode === 'screen') {
    const pose = computeOrbitPose(tSec);
    camera.position.copy(pose.position);
    camera.lookAt(pose.target);
  } else {
    controls.update();
  }
  bloomSetup.render();
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
