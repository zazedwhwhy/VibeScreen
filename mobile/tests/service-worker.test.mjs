import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const worker = readFileSync(new URL('../src/service-worker.js', import.meta.url), 'utf8')
  .replace('/* APP_FILES */ []', '["/", "/assets/app.js"]');
const origin = 'https://remote.example';
const offlineCache = async () => ({ match: async () => new Response('offline shell') });

function request(fetch, { path = '/', mode = 'navigate', openCache = offlineCache } = {}) {
  const listeners = new Map();
  runInNewContext(worker, {
    self: { location: { origin }, addEventListener: (type, listener) => listeners.set(type, listener) },
    caches: { open: openCache },
    fetch, URL, AbortSignal, Response,
  });
  return new Promise((resolve) => {
    listeners.get('fetch')({
      request: { method: 'GET', url: `${origin}${path}`, mode },
      respondWith: resolve,
    });
  });
}

test('navigation shows the server response when the mobile entry rejects a request', async () => {
  const response = await request(async () => new Response('Access denied', { status: 403 }));
  assert.equal(response.status, 403);
});

test('navigation serves the cached shell when the mobile entry is unreachable', async () => {
  const response = await request(async () => { throw new TypeError('Network unavailable'); });
  assert.equal(await response.text(), 'offline shell');
});

test('an online script still loads when the cached asset is inaccessible', async () => {
  const response = await request(async () => new Response('export const ready = true;'), {
    path: '/assets/app.js', mode: 'cors',
    openCache: async () => { throw new Error('Cache unavailable'); },
  });
  assert.equal(await response.text(), 'export const ready = true;');
});

test('an update only takes over after the replacement shell is cached', async () => {
  const events = [];
  let install;
  let startCaching;
  let finishCaching;
  const started = new Promise((resolve) => { startCaching = resolve; });
  const caching = new Promise((resolve) => { finishCaching = resolve; });
  runInNewContext(worker, {
    self: {
      addEventListener(type, listener) { if (type === 'install') install = listener; },
      skipWaiting() { events.push('skip waiting'); },
    },
    caches: { open: async () => ({ addAll: async () => {
      events.push('caching');
      startCaching();
      await caching;
      events.push('cached');
    } }) },
    Request: class { },
  });
  const completed = new Promise((resolve) => install({ waitUntil: resolve }));
  await started;
  assert.deepEqual(events, ['caching']);
  finishCaching();
  await completed;
  assert.deepEqual(events, ['caching', 'cached', 'skip waiting']);
});
