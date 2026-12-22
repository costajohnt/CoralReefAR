import { MAIN_ROOM_SLUG, type RoomInfo } from '@reef/shared';

/**
 * Which reef this page shows (#113): `?room=<slug>`, or `main` without one.
 * The slug is passed through unvalidated, so a mistyped room gets the server's
 * 404 ("doesn't exist") instead of quietly opening `main`.
 */
export function roomSlug(search = globalThis.location?.search ?? ''): string {
  return new URLSearchParams(search).get('room') || MAIN_ROOM_SLUG;
}

/** `/api/...` URL for `path` in this page's room. `main` keeps its original paths. */
export function roomApi(path: string, slug = roomSlug()): string {
  return slug === MAIN_ROOM_SLUG ? `/api${path}` : `/api/rooms/${encodeURIComponent(slug)}${path}`;
}

/** `?room=<slug>` for WebSocket URLs and page links; empty for `main`. */
export function roomQuery(slug = roomSlug()): string {
  return slug === MAIN_ROOM_SLUG ? '' : `?room=${encodeURIComponent(slug)}`;
}

/** `-<slug>` for download filenames and storage keys; empty for `main`. */
export function roomSuffix(slug = roomSlug()): string {
  return slug === MAIN_ROOM_SLUG ? '' : `-${slug.replace(/[^\w-]/g, '_')}`;
}

export function roomLabel(room: RoomInfo): string {
  return `${room.title ?? room.slug}${room.archived ? ' (read-only)' : ''}`;
}

/**
 * Shows `text` on the page's mode badge. The badge sits behind the canvas, so
 * it has to be raised; `main` never calls this and looks as it always has.
 */
export function showRoomBadge(badge: HTMLElement, text: string): void {
  badge.textContent = text;
  badge.style.zIndex = '2';
}

/** The room refused the request. `message` is written for the visitor. */
export class RoomError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoomError';
  }
}

const MESSAGES: Record<string, string> = {
  room_not_found: 'This reef doesn’t exist. Check the link.',
  room_archived: 'This reef is archived, so it can’t be changed.',
  room_full: 'This reef is full.',
};

/** Throws RoomError if `r` is one of the room refusals; leaves its body readable otherwise. */
export async function throwIfRoomError(r: Response): Promise<void> {
  if (r.status !== 403 && r.status !== 404 && r.status !== 409) return;
  const body = (await r.clone().json().catch(() => ({}))) as { error?: string };
  const message = MESSAGES[body.error ?? ''];
  if (message) throw new RoomError(message);
}
