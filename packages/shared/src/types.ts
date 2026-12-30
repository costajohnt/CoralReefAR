export const SPECIES = ['branching', 'bulbous', 'fan', 'tube', 'encrusting'] as const;
export type Species = (typeof SPECIES)[number];

export type Vec3 = readonly [number, number, number];
export type Quat = readonly [number, number, number, number];

export interface Polyp {
  id: number;
  species: Species;
  seed: number;
  colorKey: string;
  position: Vec3;
  orientation: Quat;
  scale: number;
  createdAt: number;
  deviceHash: string;
  deleted: boolean;
}

/** Server-authoritative polyp with PII (device_hash) stripped. */
export type PublicPolyp = Omit<Polyp, 'deviceHash' | 'deleted'>;

export type PolypInput = Omit<Polyp, 'id' | 'createdAt' | 'deviceHash' | 'deleted'>;

export type SimKind = 'algae' | 'barnacle' | 'weather';

/**
 * Decorations kept per coral. Without a cap an old coral gathers a new one
 * every few days for as long as it lives, until every old coral is the same
 * green and the decorations outweigh the reef (#226).
 */
export const SIM_MAX_PER_KIND: Readonly<Record<SimKind, number>> = { barnacle: 6, algae: 3, weather: 2 };

export interface SimDelta {
  polypId: number;
  kind: SimKind;
  params: Record<string, number | string>;
  createdAt: number;
}

export interface ReefState {
  polyps: PublicPolyp[];
  sim: SimDelta[];
  serverTime: number;
  /**
   * Changes with every write on the server. A hello carrying the same version
   * means nothing was missed. Absent from older servers.
   */
  version?: string;
  /** Reef-wide ecosystem state (#117). Absent from older servers. */
  ecosystem?: import('./ecosystem.js').EcosystemState;
  /** Set for every room except `main` (#113). */
  room?: import('./rooms.js').RoomInfo;
}
