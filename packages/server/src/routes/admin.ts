import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ROOM_SLUG_RE } from '@reef/shared';
import type { ReefDb } from '../db.js';
import type { Hub } from '../hub.js';
import { checkAdminAuth } from '../auth.js';
import { config } from '../config.js';
import { MAIN_ROOM_ID, RESERVED_SLUGS, roomScoped, type Room } from '../rooms.js';
import { cspWithScriptNonce } from '../security.js';
import { TreeDb } from '../tree/db.js';
import { seedRootIfEmpty } from '../tree/seed.js';

const title = z.string().trim().max(80).transform((t) => t || null).nullable();
const writeLimit = z.number().int().min(0).nullable();
const RoomCreateSchema = z.strictObject({
  slug: z.string().regex(ROOM_SLUG_RE),
  title: title.default(null),
  writeLimit: writeLimit.default(null),
});
const RoomPatchSchema = z.strictObject({
  title: title.optional(),
  writeLimit: writeLimit.optional(),
  archived: z.boolean().optional(),
});

// Parse admin auth + :id path param. Returns the id on success, or null after
// writing a 401/400 response — callers should return immediately when null.
function authorizeAndParseId(req: FastifyRequest, reply: FastifyReply): number | null {
  if (!checkAdminAuth(req, reply)) return null;
  const id = Number((req.params as { id?: string }).id);
  if (!Number.isInteger(id) || id <= 0) {
    void reply.status(400).send({ error: 'invalid_id' });
    return null;
  }
  return id;
}

export function registerAdminRoutes(app: FastifyInstance, db: ReefDb, hub: Hub): void {
  const { rooms } = db.storage;
  const trees = new TreeDb(db.storage);

  roomScoped(app, rooms, (r) => {
    r.delete<{ Params: { id: string } }>('/admin/polyp/:id', async (req, reply) => {
      const id = authorizeAndParseId(req, reply);
      if (id === null) return reply;
      const ok = db.forRoom(req.room.id).softDeletePolyp(id);
      if (!ok) return reply.status(404).send({ error: 'not_found' });
      try {
        hub.broadcast({ type: 'polyp_removed', id }, req.room.id);
      } catch (err) {
        req.log.warn({ err, id }, 'hub broadcast failed after delete');
      }
      return { ok: true };
    });

    r.get('/admin/deleted', async (req, reply) => {
      if (!checkAdminAuth(req, reply)) return reply;
      return { polyps: db.forRoom(req.room.id).listDeletedPolyps() };
    });

    r.post<{ Params: { id: string } }>('/admin/polyp/:id/restore', async (req, reply) => {
      const id = authorizeAndParseId(req, reply);
      if (id === null) return reply;
      const result = db.forRoom(req.room.id).restorePolyp(id);
      if (result.status === 'unknown') {
        return reply.status(404).send({ error: 'not_found' });
      }
      if (result.status === 'already_live') {
        // 409 Conflict — restore is a no-op because the polyp is already live.
        // Distinct from 404 so an admin UI can say "already live" instead of
        // the ambiguous "not found".
        return reply.status(409).send({ error: 'already_live' });
      }
      try {
        hub.broadcast({ type: 'polyp_added', polyp: result.polyp }, req.room.id);
      } catch (err) {
        req.log.warn({ err, id }, 'hub broadcast failed after restore');
      }
      return result.polyp;
    });
  });

  // Room management (#113). Rooms are unlisted, so this index is admin-only.
  const describe = (room: Room) => ({
    slug: room.slug,
    title: room.title,
    createdAt: room.createdAt,
    archivedAt: room.archivedAt,
    writeLimit: room.writeLimit,
    ...rooms.counts(room.id),
  });

  app.get('/api/admin/rooms', async (req, reply) => {
    if (!checkAdminAuth(req, reply)) return reply;
    return { rooms: rooms.list().map(describe), contributors: rooms.totalContributors() };
  });

  app.post('/api/admin/rooms', async (req, reply) => {
    if (!checkAdminAuth(req, reply)) return reply;
    const parsed = RoomCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'invalid_input', issues: parsed.error.issues });
    }
    if (RESERVED_SLUGS.has(parsed.data.slug)) return reply.status(400).send({ error: 'reserved_slug' });
    const room = rooms.create(parsed.data, config.maxRooms, (r) => {
      seedRootIfEmpty(trees.forRoom(r.id));
    });
    if (typeof room === 'string') return reply.status(409).send({ error: room });
    return reply.status(201).send(describe(room));
  });

  app.patch<{ Params: { slug: string } }>('/api/admin/rooms/:slug', async (req, reply) => {
    if (!checkAdminAuth(req, reply)) return reply;
    const parsed = RoomPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'invalid_input', issues: parsed.error.issues });
    }
    const room = rooms.get(req.params.slug);
    if (!room) return reply.status(404).send({ error: 'room_not_found' });
    const { archived, ...fields } = parsed.data;
    if (archived && room.id === MAIN_ROOM_ID) return reply.status(409).send({ error: 'main_room' });
    if (fields.title !== undefined) room.title = fields.title;
    if (fields.writeLimit !== undefined) room.writeLimit = fields.writeLimit;
    if (archived !== undefined) room.archivedAt = archived ? (room.archivedAt ?? Date.now()) : null;
    rooms.update(room);
    return describe(room);
  });

  // The admin page itself is a static HTML shell with no secrets; it prompts
  // for a token in memory and uses it only as a Bearer header on API calls.
  // No gating on GET /admin — the delete endpoint is the actual auth boundary.
  app.get('/admin', async (_req, reply) => {
    // The global CSP blocks inline scripts (no 'unsafe-inline'); this page's
    // one inline script is allowed via a per-response nonce instead. Setting
    // the CSP header here pre-empts the global security-headers hook, which
    // only fills headers that aren't already set.
    const nonce = randomBytes(16).toString('base64');
    reply.header('Content-Security-Policy', cspWithScriptNonce(nonce));
    reply.type('text/html');
    return adminHtml(nonce);
  });
}

function adminHtml(nonce: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"/><title>Reef Admin</title>
<style>
body{font:14px system-ui;padding:1.5rem;background:#111;color:#eee}
button{border:0;padding:0.3rem 0.7rem;border-radius:4px;cursor:pointer;color:#fff}
button.danger{background:#c42030}
button.restore{background:#1f7a3a}
table{border-collapse:collapse;width:100%;margin-bottom:1.5rem}
td,th{padding:0.3rem 0.6rem;border-bottom:1px solid #333;text-align:left}
h2{font-size:1rem;margin:1.5rem 0 0.5rem;color:#bcd}
.count{color:#8ab;font-weight:400}
</style>
</head><body><h1>Reef admin</h1>
<p>Paste an admin token and click load. The token never leaves this page.</p>
<input id=tok type=password placeholder="admin token" style="padding:0.3rem;width:20rem"/>
<button id=loadBtn>Load</button>
<h2>Rooms <span class=count id=roomCount></span></h2>
<p>Rooms are unlisted, not private: anyone with the link can view and plant. Archiving makes a room read-only.</p>
<table id=roomTable></table>
<form id=roomForm>
<input id=newSlug placeholder="slug, e.g. demo-1" aria-label="new room slug" minlength=3 maxlength=32 title="lowercase letters, digits and hyphens" required/>
<input id=newTitle placeholder="title (optional)" aria-label="new room title" maxlength=80 />
<button class=restore>Create room</button>
</form>
<p><label>Showing polyps in <select id=room><option>main</option></select></label></p>
<h2>Live <span class=count id=liveCount></span></h2>
<table id=liveTable></table>
<h2>Deleted <span class=count id=delCount></span></h2>
<table id=delTable></table>
<script nonce="${nonce}">
const $ = (id) => document.getElementById(id);
function rowOf(p, actionText, actionClass, onAction) {
  const tr = document.createElement('tr');
  for (const v of [p.id, p.species, p.colorKey, new Date(p.createdAt).toISOString()]) {
    const td = document.createElement('td'); td.textContent = String(v); tr.appendChild(td);
  }
  const tdBtn = document.createElement('td');
  const btn = document.createElement('button');
  btn.textContent = actionText; btn.className = actionClass;
  btn.addEventListener('click', () => onAction(p.id));
  tdBtn.appendChild(btn); tr.appendChild(tdBtn);
  return tr;
}
function paint(table, headers, rows) {
  table.replaceChildren();
  const h = document.createElement('tr');
  for (const label of headers) { const th = document.createElement('th'); th.textContent = label; h.appendChild(th); }
  table.appendChild(h);
  for (const r of rows) table.appendChild(r);
}
async function authFetch(url, init) {
  const tok = $('tok').value;
  if (!tok) { alert('paste token first'); return null; }
  return fetch(url, { ...init, headers: { ...(init?.headers ?? {}), Authorization: 'Bearer ' + tok } });
}
const roomApi = (path) => '/api' + ($('room').value === 'main' ? '' : '/rooms/' + encodeURIComponent($('room').value)) + path;
function button(text, cls, onClick) {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = text; b.className = cls;
  b.addEventListener('click', onClick);
  return b;
}
async function sendRoom(url, method, body) {
  const r = await authFetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r) return false;
  if (!r.ok) { alert('room change failed: ' + ((await r.json().catch(() => ({}))).error || r.status)); return false; }
  await load();
  return true;
}
function roomRow(room) {
  const url = '/api/admin/rooms/' + encodeURIComponent(room.slug);
  const tr = document.createElement('tr');
  for (const v of [room.slug, room.title || '', room.polyps, room.treePolyps, room.archivedAt ? 'archived' : 'live']) {
    const td = document.createElement('td'); td.textContent = String(v); tr.appendChild(td);
  }
  const td = document.createElement('td');
  td.appendChild(button('rename', 'restore', () => {
    const title = prompt('Title for ' + room.slug, room.title || '');
    if (title !== null) sendRoom(url, 'PATCH', { title });
  }));
  if (room.slug !== 'main') {
    td.append(' ', button(room.archivedAt ? 'unarchive' : 'archive', room.archivedAt ? 'restore' : 'danger',
      () => sendRoom(url, 'PATCH', { archived: !room.archivedAt })));
  }
  tr.appendChild(td);
  return tr;
}
function paintRooms(rooms) {
  $('roomCount').textContent = '(' + rooms.length + ')';
  paint($('roomTable'), ['slug','title','corals','tree pieces','state',''], rooms.map(roomRow));
  const current = $('room').value;
  $('room').replaceChildren(...rooms.map((r) => new Option(r.slug, r.slug, false, r.slug === current)));
}
async function load() {
  const tok = $('tok').value;
  if (!tok) { alert('paste token first'); return; }
  const headers = { Authorization: 'Bearer ' + tok };
  const slug = $('room').value;
  const [liveR, delR, roomsR] = await Promise.all([
    fetch(roomApi('/reef')),
    fetch(roomApi('/admin/deleted'), { headers }),
    fetch('/api/admin/rooms', { headers }),
  ]);
  if (!delR.ok || !roomsR.ok) { alert('auth failed: ' + delR.status); return; }
  const rooms = (await roomsR.json()).rooms;
  const live = (await liveR.json()).polyps || [];
  const deleted = (await delR.json()).polyps || [];
  // Another room was picked while this one loaded; its own load() paints it.
  if ($('room').value !== slug) return;
  paintRooms(rooms);
  $('liveCount').textContent = '(' + live.length + ')';
  $('delCount').textContent = '(' + deleted.length + ')';
  paint($('liveTable'), ['id','species','color','when',''], live.map(p => rowOf(p, 'delete', 'danger', del)));
  paint($('delTable'), ['id','species','color','when',''], deleted.map(p => rowOf(p, 'restore', 'restore', restore)));
}
async function del(id) {
  const r = await authFetch(roomApi('/admin/polyp/' + encodeURIComponent(id)), { method: 'DELETE' });
  if (!r || !r.ok) { alert('delete failed: ' + (r ? r.status : 'no token')); return; }
  load();
}
async function restore(id) {
  const r = await authFetch(roomApi('/admin/polyp/' + encodeURIComponent(id) + '/restore'), { method: 'POST' });
  if (!r) { alert('paste token first'); return; }
  if (r.status === 409) { alert('already live'); load(); return; }
  if (!r.ok) { alert('restore failed: ' + r.status); return; }
  load();
}
$('loadBtn').addEventListener('click', load);
$('room').addEventListener('change', load);
$('roomForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (await sendRoom('/api/admin/rooms', 'POST', { slug: $('newSlug').value, title: $('newTitle').value })) e.target.reset();
});
</script></body></html>`;
}
