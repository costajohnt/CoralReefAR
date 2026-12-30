import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// config.ts validates at import time, so each case boots a child process.
function bootWith(env: Record<string, string>): { status: number | null; stderr: string } {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(process.env.CONFIG_PATH)'], {
    env: { ...process.env, ...env, CONFIG_PATH: fileURLToPath(new URL('./config.js', import.meta.url)) },
    encoding: 'utf8',
  });
  return { status: r.status, stderr: r.stderr };
}

test('config: malformed rate-limit knobs fail loud instead of disabling the limit (audit M2)', () => {
  for (const [name, bad] of [
    ['RATE_LIMIT_MAX', '1x'],
    ['RATE_LIMIT_IP_MAX', '-1'],
    ['QUEST_RATE_LIMIT_MAX', '2.5'],
    ['READ_RATE_LIMIT_PER_MIN', '6o'],
    ['PRESENCE_MAX_VISITORS', 'abc'],
    ['WS_MAX_CLIENTS_PER_IP', '5o'],
    ['TRUSTED_CLIENT_IP_HEADER', 'fly client ip'],
    ['TRUSTED_CLIENT_IP_HEADER', 'fly-client-ip,x-real-ip'],
    ['SIM_INTERVAL_MS', '1h'],
    ['SNAPSHOT_INTERVAL_MS', '8640000000'], // over 2^31-1, which Node turns into 1 ms
    ['RATE_LIMIT_WINDOW_MS', '0'],
    ['RATE_LIMIT_WINDOW_MS', 'abc'],
  ] as const) {
    const r = bootWith({ [name]: bad });
    assert.notEqual(r.status, 0, `${name}=${JSON.stringify(bad)} must refuse to boot`);
    assert.match(r.stderr, new RegExp(name));
  }
});

test('config: a bad WS_MAX_CLIENTS is named, not the per-room cap derived from it', () => {
  assert.match(bootWith({ WS_MAX_CLIENTS: 'abc' }).stderr, /WS_MAX_CLIENTS must be/);
});

test('config: valid rate-limit knobs boot', () => {
  const r = bootWith({ RATE_LIMIT_MAX: '1', RATE_LIMIT_IP_MAX: '50', QUEST_RATE_LIMIT_MAX: '0', READ_RATE_LIMIT_PER_MIN: '300', RATE_LIMIT_WINDOW_MS: '3600000', WS_MAX_CLIENTS_PER_IP: '0', TRUSTED_CLIENT_IP_HEADER: 'Fly-Client-IP' });
  assert.equal(r.status, 0, r.stderr);
});

const repoFile = (name: string) => readFileSync(resolve(process.cwd(), '../..', name), 'utf8');

test('config: production refuses an empty, placeholder or short admin token (#234)', () => {
  const production = { NODE_ENV: 'production', CORS_ORIGINS: 'https://reef.example' };
  const placeholder = /^ADMIN_TOKEN=(.+)$/m.exec(repoFile('.env.example'))![1]!;
  for (const bad of ['', placeholder, 'x'.repeat(31), ' '.repeat(40)]) {
    const r = bootWith({ ...production, ADMIN_TOKEN: bad });
    assert.notEqual(r.status, 0, `ADMIN_TOKEN=${JSON.stringify(bad)} must refuse to boot`);
    assert.match(r.stderr, /ADMIN_TOKEN/);
    if (bad.trim()) assert.ok(!r.stderr.includes(bad), 'the token itself is not logged');
  }
  const ok = bootWith({ ...production, ADMIN_TOKEN: 'x'.repeat(32) });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(bootWith({ ADMIN_TOKEN: '' }).status, 0, 'development still runs without one');
});

test('config: per-room metrics need METRICS_TOKEN, since they list unlisted rooms (#234)', () => {
  const open = bootWith({ METRICS_PER_ROOM: '1', METRICS_TOKEN: '' });
  assert.notEqual(open.status, 0);
  assert.match(open.stderr, /METRICS_TOKEN/);
  assert.equal(bootWith({ METRICS_PER_ROOM: '1', METRICS_TOKEN: 'scrape' }).status, 0);
  assert.equal(bootWith({ METRICS_PER_ROOM: '', METRICS_TOKEN: '' }).status, 0);
});

test('docker-compose.yml turns on the same limits as fly.toml (#234)', () => {
  const limits = [...repoFile('fly.toml').matchAll(/^\s+((?:QUEST_|READ_)?(?:RATE|CACHE)_\w+) = "(\d+)"/gm)];
  assert.ok(limits.length >= 6, `found only ${limits.map((m) => m[1]).join(', ')}`);
  const compose = repoFile('docker-compose.yml');
  for (const [, name, value] of limits) {
    assert.ok(compose.includes(`\n      - ${name}=\${${name}:-${value}}\n`), `${name} should default to ${value}`);
  }
});
