import type { FastifyInstance } from 'fastify';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);
const MIN_BYTES = 1024;

/** A `gzip` entry decides; `*` only counts without one. `q=0` means no. */
function acceptsGzip(header = ''): boolean {
  const weights = new Map(header.toLowerCase().split(',').map((entry) => {
    const [name = '', ...params] = entry.split(';').map((s) => s.trim());
    const q = params.find((p) => p.startsWith('q='));
    return [name, q ? Number(q.slice(2)) : 1];
  }));
  return (weights.get('gzip') ?? weights.get('*') ?? 0) > 0;
}

/**
 * Gzip larger JSON answers: a full reef is a few hundred kilobytes and shrinks
 * several times. The client bundle is compressed at build time instead.
 */
export function installJsonCompression(app: FastifyInstance): void {
  app.addHook('onSend', async (req, reply, payload) => {
    if (typeof payload !== 'string' || payload.length < MIN_BYTES) return payload;
    if (!String(reply.getHeader('content-type')).startsWith('application/json')) return payload;
    const vary = reply.getHeader('vary');
    reply.header('vary', vary ? `${String(vary)}, Accept-Encoding` : 'Accept-Encoding');
    if (!acceptsGzip(req.headers['accept-encoding'])) return payload;
    reply.header('content-encoding', 'gzip').removeHeader('content-length');
    return gzipAsync(payload);
  });
}
