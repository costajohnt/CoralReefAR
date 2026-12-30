import type { FastifyError, FastifyInstance } from 'fastify';

/**
 * One handler for everything a route throws. An unexpected error (a full disk,
 * a locked database) is logged in full and answered with a generic body,
 * because its text names internals the visitor shouldn't see. Errors below 500
 * describe the request itself (malformed JSON, body too large), so they go on
 * to Fastify's default handler, which logs them and sends its usual body.
 * Install before registering routes.
 */
export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 400 && status < 500) return reply.send(err);
    req.log.error({ err }, 'request failed');
    return reply.status(status >= 500 ? status : 500).send({ error: 'internal_error' });
  });
}
