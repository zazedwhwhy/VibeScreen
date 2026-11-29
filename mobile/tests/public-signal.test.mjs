import assert from 'node:assert/strict';
import test from 'node:test';
import { getPublicSignal, reconnectDelay } from '../src/session.ts';

function useCache(context, open) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open } });
  context.after(() => {
    if (original) Object.defineProperty(globalThis, 'caches', original);
    else delete globalThis.caches;
  });
}

test('a reachable configuration endpoint reports HTTP and invalid data errors', async (context) => {
  context.mock.method(globalThis, 'fetch', async () => new Response('Unavailable', { status: 503 }));
  await assert.rejects(getPublicSignal(), err => {
    assert.match(err.message, /公网信令配置.*HTTP 503/);
    assert.equal(reconnectDelay(err, 0), 1000);
    return true;
  });

  context.mock.restoreAll();
  context.mock.method(globalThis, 'fetch', async () => new Response('Forbidden', { status: 403 }));
  await assert.rejects(getPublicSignal(), err => {
    assert.match(err.message, /HTTP 403/);
    assert.equal(reconnectDelay(err, 0), undefined);
    return true;
  });

  context.mock.restoreAll();
  context.mock.method(globalThis, 'fetch', async () => Response.json({}));
  await assert.rejects(getPublicSignal(), /公网信令配置无效/);
});

test('an online WSS address remains usable when the browser denies cache access', async (context) => {
  const publicSignal = 'wss://signal.example/ws';
  useCache(context, async () => { throw new DOMException('Cache unavailable', 'SecurityError'); });
  context.mock.method(globalThis, 'fetch', async () => Response.json({ publicSignal }));
  assert.equal(await getPublicSignal(), publicSignal);
});

test('the offline backup uses the most recent valid configuration, including explicit disablement', async (context) => {
  let saved;
  useCache(context, async () => ({
    match: async () => saved?.clone(),
    put: async (_path, response) => { saved = response.clone(); },
  }));
  let online = true;
  let publicSignal = 'wss://signal.example/ws';
  context.mock.method(globalThis, 'fetch', async () => {
    if (!online) throw new TypeError('Network unavailable');
    return Response.json({ publicSignal });
  });
  assert.equal(await getPublicSignal(), 'wss://signal.example/ws');
  online = false;
  assert.equal(await getPublicSignal(), 'wss://signal.example/ws');

  online = true;
  publicSignal = '';
  assert.equal(await getPublicSignal(), undefined);
  online = false;
  assert.equal(await getPublicSignal(), undefined);
});
