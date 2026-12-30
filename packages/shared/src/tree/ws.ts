import type { PublicTreePolyp } from './types.js';

export type TreeServerMessage =
  | { type: 'tree_hello'; polypCount: number; serverTime: number; room?: string; version?: string }
  | { type: 'tree_polyp_added'; polyp: PublicTreePolyp }
  | { type: 'tree_polyp_removed'; id: number }
  | { type: 'tree_reset' };
