import { Quaternion, Vector3, type Object3D } from 'three';
import { PRESENCE_INTERVAL_MS, type ServerMessage } from '@reef/shared';

interface PresenceSocket {
  on(handler: (msg: ServerMessage) => void): void;
  send(data: string): boolean;
}

/**
 * Co-presence (#114): shares our head pose in reef-local coordinates, so every
 * headset can place it against its own anchor, at most every
 * PRESENCE_INTERVAL_MS.
 */
export class PresenceSender {
  // Until the server says it relays presence, no head pose leaves the headset.
  private relayed = false;
  private lastSentAt = -Infinity;
  private readonly p = new Vector3();
  private readonly q = new Quaternion();

  constructor(private readonly socket: PresenceSocket) {
    socket.on((msg) => { if (msg.type === 'hello') this.relayed = msg.presence === true; });
  }

  send(now: number, reef: Object3D, headPosition: Vector3, headQuaternion: Quaternion): void {
    if (!this.relayed || now - this.lastSentAt < PRESENCE_INTERVAL_MS) return;
    reef.updateMatrixWorld();
    const p = reef.worldToLocal(this.p.copy(headPosition));
    const q = reef.getWorldQuaternion(this.q).invert().multiply(headQuaternion);
    this.lastSentAt = now;
    this.socket.send(JSON.stringify({ type: 'presence', p: [p.x, p.y, p.z], q: [q.x, q.y, q.z, q.w] }));
  }
}
