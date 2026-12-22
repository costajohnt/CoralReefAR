/** The default room: every URL without a room means this one (#113). */
export const MAIN_ROOM_SLUG = 'main';

/** 3 to 32 of [a-z0-9-], no leading or trailing hyphen. */
export const ROOM_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

/** WebSocket close code for a `?room=` that doesn't exist. Clients must not reconnect. */
export const WS_ROOM_NOT_FOUND = 4404;

/** What a room-scoped read says about its room. Omitted for `main`. */
export interface RoomInfo {
  slug: string;
  title: string | null;
  /** Archived rooms can be viewed but not planted in. */
  archived: boolean;
}
