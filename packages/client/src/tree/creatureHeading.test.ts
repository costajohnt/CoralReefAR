import { describe, expect, test } from 'vitest';
import { Vector3 } from 'three';
import { Clownfish } from './clownfish.js';
import { SeaTurtle } from './seaTurtle.js';
import { Shark } from './shark.js';

// All three models have their head at local -Z.
describe('creatures swim head first (#228)', () => {
  test.each([['clownfish', () => new Clownfish()], ['shark', () => new Shark()], ['turtle', () => new SeaTurtle()]] as const)(
    '%s', (_name, make) => {
      const creature = make();
      for (const t of [0, 3, 11]) {
        creature.update(t + 0.02);
        const next = creature.group.position.clone();
        creature.update(t);
        const travel = next.sub(creature.group.position).setY(0).normalize();
        const head = new Vector3(0, 0, -1).applyQuaternion(creature.group.quaternion);
        expect(head.dot(travel)).toBeGreaterThan(0.95);
      }
    },
  );
});
