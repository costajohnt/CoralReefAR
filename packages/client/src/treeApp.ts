import { PerspectiveCamera, Raycaster, Scene, Vector2, WebGLRenderer } from 'three';
import type { PublicTreePolyp } from '@reef/shared';
import { TreeReef } from './tree/reef.js';
import { AttachIndicators } from './tree/indicators.js';
import { TreePlacement } from './tree/placement.js';
import { installUnderwaterLighting } from './tree/scene.js';
import { fetchTree, hideAdminOnlyControls, TreeSocket, defaultTreeWsUrl } from './tree/api.js';
import { RoomError, roomLabel, showRoomBadge } from './net/room.js';
import { TreePicker, TREE_VARIANTS } from './ui/treePicker.js';
import { installSeaLife, type SeaLifeController } from './tree/seaLife.js';
import { installSway } from './scene/currentSway.js';
import { installTreePulse } from './tree/pulse.js';
import {
  addedPolypsInvalidateUndo,
  initialState,
  reduce,
  type TreeAction,
  type TreeState,
} from './tree/state.js';
import { createEffects } from './tree/effects.js';
import { applyAnchorPose } from './tracking/anchor.js';
import { renderWithTracker } from './tracking/engineView.js';
import { readTrackerFromUrl, selectProvider } from './tracking/index.js';
import { EightWallProvider } from './tracking/eightwall.js';
import type { TrackingProvider } from '@reef/shared';
import type { Mesh } from 'three';

export interface TreeAppOptions {
  canvas: HTMLCanvasElement;
  video: HTMLVideoElement;
  pickerRoot: HTMLElement;
  statusEl: HTMLElement;
}

const DEFAULT_SCALE = 5;

/** Read a positive-finite `?scale=N` override from the URL. Falls back
 *  to DEFAULT_SCALE if missing or malformed. Exists so field testing
 *  can tune room-filling size without a rebuild. */
function readScaleFromUrl(): number {
  const raw = new URLSearchParams(globalThis.location?.search ?? '').get('scale');
  if (!raw) return DEFAULT_SCALE;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SCALE;
}

const SWAY_INSTALLED = Symbol('sway-installed');
const PULSE_INSTALLED = Symbol('pulse-installed');

export class TreeApp {
  readonly scene = new Scene();
  readonly camera: PerspectiveCamera;
  readonly renderer: WebGLRenderer;
  private readonly treeReef = new TreeReef();
  private readonly attachIndicators = new AttachIndicators();
  private readonly placement: TreePlacement;
  private readonly picker: TreePicker;
  private readonly swayClock = { value: 0 };
  private tracker!: TrackingProvider;
  private socket!: TreeSocket;
  private effects!: ReturnType<typeof createEffects>;
  private state: TreeState;
  private running = false;
  // True when the 8th Wall engine drives loop() and sets the projection.
  private engineLoop = false;
  // The tree is on a known anchor. Later found events only move it.
  private anchored = false;
  private seaLife?: SeaLifeController;
  private readonly hintEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly anchorScale: number;

  constructor(readonly opts: TreeAppOptions) {
    this.statusEl = opts.statusEl;

    this.anchorScale = readScaleFromUrl();

    this.renderer = new WebGLRenderer({
      canvas: opts.canvas,
      antialias: true,
      alpha: true,
      // The 8th Wall engine shares this context and expects it.
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    this.renderer.setClearColor(0x000000, 0);

    this.camera = new PerspectiveCamera(60, 1, 0.01, 30);
    this.camera.position.set(0, 0, 0);

    // TreePlacement depends on treeReef; initialize here so ghostAnchor is
    // available before we add it to the scene graph below.
    this.placement = new TreePlacement(this.treeReef);

    installUnderwaterLighting(this.scene);
    this.scene.add(this.treeReef.anchor);
    this.treeReef.anchor.add(this.attachIndicators.group);
    this.treeReef.anchor.add(this.placement.ghostAnchor);
    this.treeReef.anchor.visible = false;

    this.picker = new TreePicker(opts.pickerRoot);
    this.hintEl = document.getElementById('hint') ?? opts.statusEl;
    this.state = initialState(this.picker.get());

    this.onResize();
    window.addEventListener('resize', () => this.onResize());
  }

  async start(): Promise<void> {
    // The markerless WebXR path (#116) is phone-reef only; tree keeps the marker path.
    const requested = readTrackerFromUrl();
    const preferred = requested === 'webxr' ? 'auto' : requested;
    if (preferred !== 'noop') this.setStatus('Starting camera…');
    if (preferred === 'auto' || preferred === 'eightwall') {
      await EightWallProvider.waitUntilReady();
    }
    this.tracker = selectProvider(preferred);
    // The engine opens the camera itself; iOS allows one stream at a time.
    // An explicit noop skips the camera, which makes desktop and headless
    // testing viable without real permissions or a real camera device.
    if (this.tracker.onRender) this.opts.video.hidden = true;
    else if (preferred !== 'noop') await this.startCamera();
    await this.tracker.init({
      markerImage: '',
      videoElement: this.opts.video,
      canvasElement: this.opts.canvas,
    });
    this.engineLoop = renderWithTracker(this.tracker, this, (t) => this.loop(t));

    this.effects = createEffects({
      placement: this.placement,
      treeReef: this.treeReef,
      indicators: this.attachIndicators,
      picker: this.picker,
      hintEl: this.hintEl,
      dispatch: (action) => this.dispatch(action),
      addPiecesAndRefresh: (polyps) => this.addPiecesAndRefresh(polyps),
    });

    this.tracker.onAnchorFound(({ pose }) => {
      applyAnchorPose(this.treeReef.anchor, pose.elements, this.anchorScale);
      if (this.anchored) return;
      this.anchored = true;
      this.treeReef.anchor.visible = true;
      this.setStatus('Tap a glowing dot to attach your branch.');
      this.picker.show();
    });

    this.tracker.onAnchorLost(() => {
      this.anchored = false;
      this.treeReef.anchor.visible = false;
      this.picker.hide();
      this.placement.reset();
      this.picker.setCommittable(false);
      this.setStatus('Looking for the marker…');
    });

    this.wirePicker();
    this.wireTap();
    this.wireSocket();

    // Before start(): an engine-driven loop can tick before it resolves.
    this.running = true;
    await this.tracker.start();
    if (!this.anchored) this.setStatus('Looking for the marker…');

    void this.loadInitial();
    if (!this.engineLoop) requestAnimationFrame((t) => this.loop(t));
  }

  stop(): void {
    this.running = false;
    if (this.socket) this.socket.close();
    if (this.tracker) void this.tracker.destroy();
    this.seaLife?.dispose();
  }

  wireToolbar(): void {
    const clearBtn = document.getElementById('clearBtn') as HTMLButtonElement | null;
    const undoBtn = document.getElementById('undoBtn') as HTMLButtonElement | null;
    if (clearBtn) clearBtn.addEventListener('click', () => this.dispatch({ type: 'CLEAR_CLICKED' }));
    if (undoBtn) undoBtn.addEventListener('click', () => this.dispatch({ type: 'UNDO_CLICKED' }));
    // Sea-life panel + spawnable creatures, shared with the desktop tree entry.
    this.seaLife = installSeaLife(this.treeReef.anchor);
  }

  private dispatch(action: TreeAction): void {
    const prev = this.state;
    this.state = reduce(this.state, action);
    if (this.state !== prev) {
      this.effects.apply(prev, this.state, action);
      this.refreshUndoBtn();
    }
  }

  private wirePicker(): void {
    this.picker.onChange((sel) => {
      const current = this.state.picker;
      if (sel.variant !== current.variant) {
        const seed = Math.floor(Math.random() * 0xffffffff);
        this.dispatch({ type: 'VARIANT_CHOSEN', variant: sel.variant, seed });
      }
      if (sel.colorKey !== current.colorKey) {
        this.dispatch({ type: 'COLOR_CHOSEN', colorKey: sel.colorKey });
      }
    });

    this.picker.onReroll(() => {
      if (this.state.kind !== 'placing') return;
      const options = TREE_VARIANTS.filter((v) => v !== this.state.picker.variant);
      const variant = options[Math.floor(Math.random() * options.length)]!;
      const seed = Math.floor(Math.random() * 0xffffffff);
      this.dispatch({ type: 'REROLL_CLICKED', variant, seed });
    });

    this.picker.onCancel(() => this.dispatch({ type: 'CANCEL_CLICKED' }));
    this.picker.onCommit(() => this.dispatch({ type: 'GROW_CLICKED' }));
  }

  private wireTap(): void {
    const canvas = this.opts.canvas;
    const raycaster = new Raycaster();

    const handleTap = (clientX: number, clientY: number): void => {
      const rect = canvas.getBoundingClientRect();
      const ndc = new Vector2(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -(((clientY - rect.top) / rect.height) * 2 - 1),
      );
      raycaster.setFromCamera(ndc, this.camera);
      const intersects = raycaster.intersectObjects(this.attachIndicators.group.children, false);
      if (intersects.length === 0) {
        if (this.state.kind === 'idle') {
          this.hintEl.textContent = 'Tap a glowing dot to attach your branch.';
        }
        return;
      }
      const hit = intersects[0]!;
      const ud = hit.object.userData as { parentId?: number; attachIndex?: number };
      if (ud.parentId === undefined || ud.attachIndex === undefined) return;
      const seed = Math.floor(Math.random() * 0xffffffff);
      this.dispatch({
        type: 'ATTACH_CLICKED',
        parentId: ud.parentId,
        attachIndex: ud.attachIndex,
        seed,
      });
    };

    // One touch tap fires touchend and then a synthesized click.
    let lastTouchEnd = -Infinity;
    canvas.addEventListener('click', (e) => {
      if (e.timeStamp - lastTouchEnd > 500) handleTap(e.clientX, e.clientY);
    });
    canvas.addEventListener('touchend', (e) => {
      lastTouchEnd = e.timeStamp;
      if (e.touches.length > 0) return;
      const t = e.changedTouches[0];
      if (t) handleTap(t.clientX, t.clientY);
    }, { passive: true });
  }

  private wireSocket(): void {
    this.socket = new TreeSocket(defaultTreeWsUrl());
    this.socket.on((msg) => {
      if (msg.type === 'tree_hello') {
        // Initial state fetched via HTTP.
      } else if (msg.type === 'tree_polyp_added') {
        this.treeReef.addPiece(msg.polyp);
        this.installEffectsOnNewPieces();
        this.attachIndicators.refresh(this.treeReef.getAvailableAttachPoints());
        if (addedPolypsInvalidateUndo(this.state, [msg.polyp])) {
          this.dispatch({ type: 'LAST_COMMITTED_INVALIDATED' });
        }
      } else if (msg.type === 'tree_polyp_removed') {
        this.treeReef.removePiece(msg.id);
        this.attachIndicators.refresh(this.treeReef.getAvailableAttachPoints());
        this.dispatch({ type: 'TREE_POLYP_REMOVED_EXTERNAL', id: msg.id });
      } else if (msg.type === 'tree_reset') {
        this.treeReef.clear();
        this.attachIndicators.refresh([]);
        this.dispatch({ type: 'TREE_RESET_EXTERNAL' });
      }
    });
    this.socket.connect();
  }

  private async loadInitial(): Promise<void> {
    try {
      const { polyps, adminGated, room } = await fetchTree();
      const badge = document.getElementById('mode-badge');
      if (room && badge) {
        showRoomBadge(badge, roomLabel(room));
        badge.style.display = 'block'; // hidden for `main`
      }
      hideAdminOnlyControls(adminGated);
      this.addPiecesAndRefresh(polyps);
    } catch (e) {
      console.error('[treeAr] Failed to load tree', e);
      this.hintEl.textContent = e instanceof RoomError ? e.message : 'Failed to load tree. Check the server.';
    }
  }

  private addPiecesAndRefresh(polyps: PublicTreePolyp[]): void {
    const sorted = [...polyps].sort((a, b) => a.createdAt - b.createdAt);
    this.treeReef.addPieces(sorted);
    this.installEffectsOnNewPieces();
    this.attachIndicators.refresh(this.treeReef.getAvailableAttachPoints());
    // A child loaded over HTTP (not just over WS) also invalidates our undo.
    if (addedPolypsInvalidateUndo(this.state, sorted)) {
      this.dispatch({ type: 'LAST_COMMITTED_INVALIDATED' });
    }
  }

  private installEffectsOnNewPieces(): void {
    for (const { polyp, mesh } of this.treeReef.allPieces()) {
      const flags = mesh.userData as Record<PropertyKey, unknown>;
      if (!flags[SWAY_INSTALLED]) {
        installSway(mesh as Mesh, this.swayClock);
        flags[SWAY_INSTALLED] = true;
      }
      if (!flags[PULSE_INSTALLED]) {
        installTreePulse(mesh as Mesh, this.swayClock, polyp.seed);
        flags[PULSE_INSTALLED] = true;
      }
    }
  }

  private refreshUndoBtn(): void {
    const undoBtn = document.getElementById('undoBtn') as HTMLButtonElement | null;
    if (!undoBtn) return;
    undoBtn.disabled = !(this.state.kind === 'idle' && this.state.lastCommittedId !== null);
  }

  private async startCamera(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    this.opts.video.srcObject = stream;
    await this.opts.video.play().catch(() => {});
  }

  private onResize(): void {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // The engine sends a new projection for the new canvas size.
    if (!this.engineLoop) this.camera.updateProjectionMatrix();
  }

  private setStatus(text: string): void {
    this.statusEl.textContent = text;
    this.statusEl.classList.remove('hidden');
  }

  private loop(t: number): void {
    if (!this.running) return;
    const tSec = t / 1000;
    this.swayClock.value = tSec;
    this.seaLife?.update(tSec);
    this.renderer.render(this.scene, this.camera);
    if (!this.engineLoop) requestAnimationFrame((tt) => this.loop(tt));
  }
}
