import {
  AdditiveBlending, DoubleSide, Mesh, MeshBasicMaterial, RingGeometry, type Object3D,
} from 'three';
import qrcode from 'qrcode-generator';

// --- Recent-polyp highlight -----------------------------------------------

/** How long a newly planted polyp stays highlighted on the gallery display. */
export const ARRIVAL_HIGHLIGHT_SEC = 8;
/** Bound the per-frame work if many polyps land at once (e.g. a class visit). */
export const MAX_ACTIVE_HIGHLIGHTS = 12;
const PULSE_PERIOD_SEC = 1.2;
/**
 * Polyps are 5-10 cm wide on a reef ~25 cm across, so a footprint-sized ring
 * would circle half the reef. The ring is a small base marker; the main cue is
 * the polyp's own glow (arrivalBoost).
 */
export const MAX_RING_RADIUS = 0.035;
const MAX_BOOST = 1.2;
const RING_NAME = 'arrival-ring';

/** Ring scale/opacity `sinceArrivalSec` after arrival, or null once it's over. */
export function arrivalGlow(
  sinceArrivalSec: number,
  reducedMotion: boolean,
): { scale: number; opacity: number; boost: number } | null {
  // Negative on the first frame: a frame's timestamp is taken when it starts,
  // which can be just before the polyp arrived.
  const elapsedSec = Math.max(0, sinceArrivalSec);
  if (elapsedSec > ARRIVAL_HIGHLIGHT_SEC) return null;
  const envelope = Math.pow(1 - elapsedSec / ARRIVAL_HIGHLIGHT_SEC, 1.5);
  const scale = reducedMotion
    ? 1
    : 1 + 0.35 * (0.5 - 0.5 * Math.cos((2 * Math.PI * elapsedSec) / PULSE_PERIOD_SEC));
  return { scale, opacity: 0.9 * envelope, boost: MAX_BOOST * envelope };
}

function makeRing(node: Object3D): Mesh {
  const geom = (node as Mesh).geometry;
  let r = 0.025;
  if (geom) {
    if (!geom.boundingBox) geom.computeBoundingBox();
    const b = geom.boundingBox;
    if (b) r = Math.max(Math.abs(b.min.x), b.max.x, Math.abs(b.min.z), b.max.z) * 0.9;
  }
  r = Math.min(MAX_RING_RADIUS, Math.max(0.012, r));
  const ring = new Mesh(
    new RingGeometry(r * 0.8, r, 48),
    new MeshBasicMaterial({
      color: 0xffe58a, transparent: true, opacity: 0.9, side: DoubleSide,
      depthWrite: false, blending: AdditiveBlending,
    }),
  );
  ring.name = RING_NAME;
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.001;
  return ring;
}

/**
 * Pulsing golden ring under polyps that just arrived over the WS feed.
 * Rings are children of the polyp node, so they follow it and are disposed
 * with it if the polyp is removed mid-highlight.
 */
export class ArrivalHighlights {
  private readonly items = new Map<number, { node: Object3D; ring: Mesh; start: number }>();

  constructor(private readonly reducedMotion: boolean) {}

  add(id: number, node: Object3D, nowSec: number): void {
    const existing = this.items.get(id);
    if (existing) {
      this.items.delete(id); // re-insert so it counts as newest
      this.items.set(id, { node: existing.node, ring: existing.ring, start: nowSec });
      return;
    }
    while (this.items.size >= MAX_ACTIVE_HIGHLIGHTS) {
      const oldest = this.items.keys().next().value as number;
      this.forget(oldest);
    }
    const ring = makeRing(node);
    node.add(ring);
    this.items.set(id, { node, ring, start: nowSec });
  }

  update(nowSec: number): void {
    for (const [id, item] of this.items) {
      const g = arrivalGlow(nowSec - item.start, this.reducedMotion);
      if (!g) { this.forget(id); continue; }
      item.ring.scale.setScalar(g.scale);
      (item.ring.material as MeshBasicMaterial).opacity = g.opacity;
      item.node.userData.arrivalBoost = g.boost;
    }
  }

  forget(id: number): void {
    const item = this.items.get(id);
    if (!item) return;
    delete item.node.userData.arrivalBoost;
    item.ring.removeFromParent();
    item.ring.geometry.dispose();
    (item.ring.material as MeshBasicMaterial).dispose();
    this.items.delete(id);
  }

  active(): number { return this.items.size; }
}

// --- Counter overlay ------------------------------------------------------

export interface GalleryStats {
  total: number;
  contributors: number;
  /** Server time the counts were computed at (/api/stats asOf). */
  asOf?: number;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export function counterText(s: GalleryStats): string {
  if (s.total <= 0) return 'No corals yet';
  const corals = plural(s.total, 'coral', 'corals');
  return s.contributors > 0 ? `${corals} planted by ${plural(s.contributors, 'visitor', 'visitors')}` : corals;
}

// --- QR code ----------------------------------------------------------------

const SVG_NS = 'http://www.w3.org/2000/svg';
const QR_MARGIN = 4; // the quiet zone the QR spec requires

/** Scalable SVG QR code built from the encoder's modules (no HTML strings). */
export function qrSvg(text: string, label: string): SVGSVGElement {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const size = n + QR_MARGIN * 2;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  svg.setAttribute('shape-rendering', 'crispEdges');
  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(size));
  bg.setAttribute('height', String(size));
  bg.setAttribute('fill', '#fff');
  const parts: string[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) parts.push(`M${c + QR_MARGIN} ${r + QR_MARGIN}h1v1h-1z`);
    }
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', parts.join(''));
  path.setAttribute('fill', '#02111d');
  svg.append(bg, path);
  return svg;
}

function displayUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === '/' ? '' : u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

// --- Overlay ----------------------------------------------------------------

export interface GalleryDom {
  root: HTMLElement;
  countEl: HTMLElement;
  /** role=status live region for arrival announcements. */
  newsEl: HTMLElement;
  qrEl: HTMLElement;
  qrUrlEl: HTMLElement;
}

export interface GalleryOptions {
  fetchStats(): Promise<GalleryStats>;
  plantUrl: string;
  /** Re-sync the counter with the server this often (WS deltas fill the gaps). */
  refreshMs?: number;
}

export class GalleryOverlay {
  private stats: GalleryStats | null = null;
  // Live changes since the last stats snapshot, keyed by polyp id so a
  // duplicate message counts once and an arrival that's then undone nets out.
  // Arrivals carry the server's createdAt and are dropped once a snapshot
  // with asOf >= createdAt has counted them. Removals carry no server time
  // (the WS message is just an id), so one is dropped only if it was
  // received before the refresh request went out, when the server had
  // certainly applied it.
  private readonly adds = new Map<number, number>();
  private readonly removals = new Map<number, number>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly dom: GalleryDom, private readonly opts: GalleryOptions) {}

  async start(): Promise<void> {
    this.dom.root.hidden = false;
    this.dom.qrEl.replaceChildren(qrSvg(this.opts.plantUrl, `QR code: scan to plant a coral at ${displayUrl(this.opts.plantUrl)}`));
    this.dom.qrUrlEl.textContent = displayUrl(this.opts.plantUrl);
    await this.refresh();
    this.timer = setInterval(() => { void this.refresh(); }, this.opts.refreshMs ?? 60_000);
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  polypAdded(p: { id: number; createdAt: number }): void {
    this.removals.delete(p.id);
    this.adds.set(p.id, p.createdAt);
    this.render();
    const n = this.total();
    this.dom.newsEl.textContent = n === null
      ? 'A new coral was just planted.'
      : `A new coral was just planted. The reef now has ${plural(n, 'coral', 'corals')}.`;
  }

  polypRemoved(id: number): void {
    // An arrival we were still counting locally simply cancels out.
    if (this.adds.delete(id)) { this.render(); return; }
    this.removals.set(id, performance.now());
    this.render();
  }

  /** Re-sync with the server now (also runs on the refresh interval). */
  refreshNow(): Promise<void> {
    return this.refresh();
  }

  private total(): number | null {
    return this.stats ? Math.max(0, this.stats.total + this.adds.size - this.removals.size) : null;
  }

  private async refresh(): Promise<void> {
    const sentAt = performance.now();
    try {
      const stats = await this.opts.fetchStats();
      const asOf = stats.asOf ?? Number.POSITIVE_INFINITY;
      for (const [id, createdAt] of this.adds) if (createdAt <= asOf) this.adds.delete(id);
      for (const [id, receivedAt] of this.removals) if (receivedAt < sentAt) this.removals.delete(id);
      this.stats = stats;
      this.render();
    } catch (e) {
      console.warn('gallery stats refresh failed', e);
    }
  }

  private render(): void {
    const total = this.total();
    if (total === null || !this.stats) return;
    this.dom.countEl.textContent = counterText({ total, contributors: this.stats.contributors });
  }
}
