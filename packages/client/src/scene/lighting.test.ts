import { describe, it, expect } from 'vitest';
import { Fog, Scene, type Light } from 'three';
import { installLighting, installLights } from './lighting.js';

const lights = (s: Scene): string[] => s.children.filter((c) => (c as Light).isLight).map((c) => c.type);

describe('scene lighting', () => {
  it('installLighting adds the same lights as installLights, plus fog', () => {
    const full = new Scene();
    installLighting(full);
    const lightsOnly = new Scene();
    installLights(lightsOnly);
    expect(lights(full)).toEqual(['AmbientLight', 'HemisphereLight', 'DirectionalLight']);
    expect(lights(lightsOnly)).toEqual(lights(full));
    expect(full.fog).toBeInstanceOf(Fog);
    expect(lightsOnly.fog).toBeNull();
  });
});
