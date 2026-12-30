import type { config } from './config.js';

type Config = typeof config;
type NumericKey = { [K in keyof Config]: Config[K] extends number | undefined ? K : never }[keyof Config];

export interface NumericSetting {
  env: string;
  key: NumericKey;
  min: number;
  /** Inclusive. Absent = no upper bound. */
  max?: number;
  /** Shown in the error, usually what 0 means. */
  note?: string;
}

// setInterval turns a delay it can't hold (NaN, or above 2^31-1) into 1 ms, so
// a mistyped worker interval would write to the database around the clock.
const TIMER = { min: 1000, max: 2 ** 31 - 1, note: 'milliseconds, at most about 24.8 days' };
const COUNT = { min: 0, note: '0 = off' };

/**
 * Every numeric setting and its allowed range. A typo such as RATE_LIMIT_MAX=1x
 * becomes NaN, which fails every `> 0` check and would silently turn that limit
 * off, so the server refuses to start instead. A new numeric field in config
 * needs a row here; config.test.ts fails without one.
 */
export const NUMERIC_SETTINGS: readonly NumericSetting[] = [
  { env: 'PORT', key: 'port', min: 0, max: 65_535, note: '0 = any free port' },
  { env: 'RATE_LIMIT_WINDOW_MS', key: 'rateLimitWindowMs', min: 1, note: 'milliseconds' },
  { env: 'RATE_LIMIT_MAX', key: 'rateLimitMax', ...COUNT },
  { env: 'RATE_LIMIT_IP_MAX', key: 'rateLimitIpMax', ...COUNT },
  { env: 'QUEST_RATE_LIMIT_MAX', key: 'questRateLimitMax', ...COUNT },
  { env: 'READ_RATE_LIMIT_PER_MIN', key: 'readRateLimitPerMin', ...COUNT },
  { env: 'UNDO_RATE_LIMIT_PER_MIN', key: 'undoRateLimitPerMin', ...COUNT },
  { env: 'READ_CACHE_TTL_MS', key: 'readCacheTtlMs', min: 0, note: 'milliseconds, 0 = off' },
  { env: 'SIM_INTERVAL_MS', key: 'simIntervalMs', ...TIMER },
  { env: 'SNAPSHOT_INTERVAL_MS', key: 'snapshotIntervalMs', ...TIMER },
  { env: 'SIM_RETENTION_MS', key: 'simRetentionMs', min: 0, note: 'milliseconds, 0 = keep all' },
  { env: 'SNAPSHOT_RETENTION_COUNT', key: 'snapshotRetentionCount', min: 0, note: '0 = keep all' },
  // Before the per-room cap, whose default derives from it, so a typo here is
  // reported under its own name.
  { env: 'WS_MAX_CLIENTS', key: 'wsMaxClients', min: 0, note: '0 = unlimited' },
  { env: 'WS_MAX_CLIENTS_PER_ROOM', key: 'wsMaxClientsPerRoom', ...COUNT },
  { env: 'WS_MAX_CLIENTS_PER_IP', key: 'wsMaxClientsPerIp', ...COUNT },
  { env: 'MAX_ROOMS', key: 'maxRooms', min: 1 },
  { env: 'ROOM_MAX_POLYPS', key: 'roomMaxPolyps', ...COUNT },
  { env: 'PRESENCE_MAX_VISITORS', key: 'presenceMaxVisitors', ...COUNT },
  { env: 'TRUST_PROXY_HOPS', key: 'trustProxyHops', min: 0, note: '0 = no proxy' },
  // mulberry32 does `(seed | 0) >>> 0`, so a seed outside [0, 2^32) would be
  // truncated to a different one and the logged seed would no longer reproduce
  // the root. This is also the range the random path draws from.
  { env: 'TREE_ROOT_SEED', key: 'treeRootSeed', min: 0, max: 0xffffffff, note: 'unset = random root' },
];

/** Throws on the first setting that isn't an integer in its range. */
export function assertNumericSettings(
  values: Pick<Config, NumericKey>,
  env: Record<string, string | undefined>,
): void {
  for (const { env: name, key, min, max = Infinity, note } of NUMERIC_SETTINGS) {
    const value = values[key];
    if (value === undefined) continue; // optional and unset
    if (Number.isInteger(value) && value >= min && value <= max) continue;
    const range = max === Infinity ? `of at least ${min}` : `from ${min} to ${max}`;
    throw new Error(
      `${name} must be an integer ${range}${note ? ` (${note})` : ''}, got ${JSON.stringify(env[name])}`,
    );
  }
}
