import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { NUMERIC_SETTINGS, assertNumericSettings } from './numericSettings.js';

// config.ts validates at import time, so each case boots a child process.
function bootWith(env: Record<string, string>): { status: number | null; stderr: string } {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(process.env.CONFIG_PATH)'], {
    env: { ...process.env, ...env, CONFIG_PATH: fileURLToPath(new URL('./config.js', import.meta.url)) },
    encoding: 'utf8',
  });
  return { status: r.status, stderr: r.stderr };
}

test('config: a malformed value for any numeric setting refuses to boot (audit M2, #236)', () => {
  for (const { env } of NUMERIC_SETTINGS) {
    const r = bootWith({ [env]: '1x' });
    assert.notEqual(r.status, 0, `${env}=1x must refuse to boot`);
    assert.match(r.stderr, new RegExp(`${env} must be an integer`));
  }
});

test('config: every numeric setting is held to its range', () => {
  for (const { env, key, min, max } of NUMERIC_SETTINGS) {
    const check = (value: number) => () => assertNumericSettings({ ...config, [key]: value }, {});
    assert.doesNotThrow(check(min), `${env}=${min}`);
    for (const bad of [min - 1, min + 0.5, NaN, Infinity]) assert.throws(check(bad), new RegExp(env), `${env}=${bad}`);
    if (max === undefined) continue;
    assert.doesNotThrow(check(max), `${env}=${max}`);
    assert.throws(check(max + 1), new RegExp(env), `${env}=${max + 1}`);
  }
  // Above 2^31-1 Node would fire the timer every millisecond.
  for (const env of ['SIM_INTERVAL_MS', 'SNAPSHOT_INTERVAL_MS']) {
    assert.equal(NUMERIC_SETTINGS.find((s) => s.env === env)?.max, 2_147_483_647);
  }
});

test('config: every number in config has a row in the table', () => {
  const listed = new Set<string>(NUMERIC_SETTINGS.map((s) => s.key));
  const missing = Object.entries(config).filter(([k, v]) => typeof v === 'number' && !listed.has(k)).map(([k]) => k);
  assert.deepEqual(missing, []);
});

test('config: a malformed TRUSTED_CLIENT_IP_HEADER refuses to boot', () => {
  for (const bad of ['fly client ip', 'fly-client-ip,x-real-ip']) {
    const r = bootWith({ TRUSTED_CLIENT_IP_HEADER: bad });
    assert.notEqual(r.status, 0, bad);
    assert.match(r.stderr, /TRUSTED_CLIENT_IP_HEADER/);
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
