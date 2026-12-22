import type { FastifyInstance } from 'fastify';
import type { ReefDb } from '../db.js';
import { roomScoped } from '../rooms.js';

export function registerSnapshotRoutes(app: FastifyInstance, db: ReefDb): void {
  roomScoped(app, db.storage.rooms, (r) => {
    r.get('/snapshots', async (req) => db.forRoom(req.room.id).listSnapshots());

    r.get<{ Params: { id: string } }>('/snapshots/:id', async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) return reply.status(400).send({ error: 'invalid_id' });
      const snap = db.forRoom(req.room.id).getSnapshot(id);
      if (!snap) return reply.status(404).send({ error: 'not_found' });
      return snap;
    });
  });
}
