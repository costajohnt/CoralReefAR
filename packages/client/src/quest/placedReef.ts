import type { Object3D } from 'three';
import { LiveReef } from '../scene/liveReef.js';
import type { ReefAnchor } from './anchor/reefAnchor.js';
import { HotspotLayer } from './hotspotLayer.js';
import { PresenceSender } from './presence/presenceSender.js';
import { VisitorFish } from './presence/visitorFish.js';

/**
 * Corals built per XR frame while loading. One branching coral is a few
 * thousand vertices of generated geometry, so a whole reef in one go would
 * freeze the headset's view (#237). Not yet measured on a headset.
 */
const LOAD_BATCH = 2;

/**
 * Everything that exists because the reef stands at one spot in the room: the
 * anchor, the live reef, its hotspots and the other visitors. All of it is
 * created together and released together by dispose().
 */
export class PlacedReef {
  readonly hotspots = new HotspotLayer();
  readonly live: LiveReef;
  /** Null unless co-presence (#114) is on. */
  readonly visitors: VisitorFish | null = null;
  readonly presence: PresenceSender | null = null;

  constructor(private readonly anchor: ReefAnchor, opts: { presence: boolean; nextFrame(): Promise<void> }) {
    this.live = new LiveReef({
      batch: { size: LOAD_BATCH, next: opts.nextFrame },
      onAdded: (polyp) => this.hotspots.addPolyp(polyp, this.live.reef.tips(polyp.id)),
      onRemoved: (id) => this.hotspots.removePolyp(id),
    });
    this.object3d.add(this.live.reef.anchor, this.hotspots.object3d);
    if (opts.presence) {
      const visitors = new VisitorFish();
      this.visitors = visitors;
      this.presence = new PresenceSender(this.live.socket);
      this.object3d.add(visitors.object3d);
      this.live.socket.on((msg) => {
        if (msg.type === 'presence') visitors.ingest(msg.visitors, performance.now());
      });
    }
  }

  /** Follows the anchor; the reef and anything placed on it hang from here. */
  get object3d(): Object3D { return this.anchor.object3d; }

  /** Move to the anchor's pose. False while tracking is lost. */
  track(frame: XRFrame, space: XRReferenceSpace): boolean {
    return this.anchor.update(frame, space);
  }

  dispose(): void {
    // Stop first: a message already queued must not reach a half-cleared reef.
    this.live.stop();
    this.live.reef.clear();
    this.hotspots.clear();
    this.visitors?.clear();
    this.object3d.removeFromParent();
    this.anchor.delete();
  }
}
