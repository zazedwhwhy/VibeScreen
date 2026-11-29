import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { pairDevice } from '../../src/session.ts';
import { createDeviceKey } from '../../src/trust.ts';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { origin, admin, host, invite } = JSON.parse(input);
globalThis.window = globalThis;
globalThis.location = new URL(origin);
const NativeSocket = globalThis.WebSocket;
globalThis.WebSocket = class extends NativeSocket {
  constructor(url) { super(url, { headers: { Origin: origin } }); }
};

const consoleURL = new URL(admin);
const headers = { Authorization: 'Bearer ' + consoleURL.hash.slice(1), Origin: consoleURL.origin, 'Content-Type': 'application/json' };
const signal = AbortSignal.timeout(10000);
const device = { ...await createDeviceKey(), host, name: 'Loopback test phone' };
let shownCode;
await assert.rejects(pairDevice(device, { host, invite: 'invalid-invitation' }, signal, async () => undefined,
  () => { assert.fail('A rejected invitation exposed a pair code'); }), { name: 'NewInvitationRequired' });
await Promise.all([
  pairDevice(device, { host, invite }, signal, async () => undefined, (code, queued) => {
    assert.equal(queued, true);
    shownCode = code;
  }),
  (async () => {
    for (;;) {
      const state = await fetch(new URL('/api/state', admin), { headers, signal });
      assert.equal(state.status, 200);
      const [request] = (await state.json()).requests;
      if (request && shownCode) {
        assert.equal(request.code, shownCode);
        const decision = await fetch(new URL('/api/decision', admin), {
          method: 'POST', headers, signal, body: JSON.stringify({ id: request.id, allow: true }),
        });
        assert.equal(decision.status, 200);
        return;
      }
      await delay(15, undefined, { signal });
    }
  })(),
]);
