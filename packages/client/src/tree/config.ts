export type TreeMode = 'interactive' | 'screen';

export interface TreeConfig {
  mode: TreeMode;
  readonly: boolean;
}

export function readTreeConfig(): TreeConfig {
  const params = new URLSearchParams(globalThis.location?.search ?? '');
  const rawMode = params.get('mode');
  const mode: TreeMode = rawMode === 'screen' ? 'screen' : 'interactive';
  const readonly = params.get('readonly') === '1';
  return { mode, readonly };
}
