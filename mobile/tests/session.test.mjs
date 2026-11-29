import assert from 'node:assert/strict';
import test from 'node:test';
import { openSession, pairDevice, reconnectDelay } from '../src/session.ts';
import { createDeviceKey, sign, verify } from '../src/trust.ts';

const primary = 'wss://phone.example/ws';
const alternate = 'wss://signal.example/ws';

async function exercise(plans, endpoint = alternate, operation = 'session') {
  const host = await createDeviceKey();
  const device = await createDeviceKey();
  const attempt = new AbortController();
  const sockets = [];
  const peers = [];
  const opened = [];
  const delivered = [];

  class Wire extends EventTarget {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 1;
    sent = [];
    closed = false;

    constructor(url) {
      super();
      this.url = url;
      this.plan = plans[sockets.length];
      this.nonce = `test-challenge-${sockets.length}`;
      sockets.push(this);
      queueMicrotask(() => this.deliver({ type: 'hello', version: this.plan.version ?? 2, host: host.key, nonce: this.nonce, route: this.plan.route, directFirst: this.plan.directFirst, turnTrial: this.plan.turnTrial, relayOnly: this.plan.relayOnly }));
    }

    async send(json) {
      const message = JSON.parse(json);
      this.sent.push(message);
      if (message.type === 'identify') {
        const challenge = this.plan.staleIdentity ? 'previous-connection' : message.challenge;
        const signature = await sign(host.privateKey, 'identity', challenge, this.nonce, host.key, this.plan.route);
        this.deliver({ type: 'identity', signature });
      }
      if (message.type === 'ice') {
        const config = JSON.stringify(this.plan.servers ?? (this.plan.route === 'public' ? [{ urls: 'turn:relay.example' }] : []));
        const signature = await sign(host.privateKey, 'ice-config', this.nonce, host.key, device.key, config);
        this.deliver({ type: 'ice', config: this.plan.changedConfig ? '[ ]' : config, signature });
      }
      if (message.type === 'pair') {
        const signature = await sign(host.privateKey, 'paired', this.nonce, host.key, message.key, message.invite);
        this.deliver({ type: 'paired', signature: this.plan.noReceipt ? undefined : signature });
      }
      if (message.type === 'offer') {
        if (this.plan.hostError) { this.deliver({ type: 'error', ...this.plan.hostError }); return; }
        const sdp = this.plan.answer ?? `answer-${this.nonce}`;
        const nonce = this.plan.badProof ? 'another-challenge' : this.nonce;
        const signature = await sign(host.privateKey, 'answer', nonce, host.key, device.key, sdp);
        this.deliver({ type: 'answer', sdp, signature });
      }
    }

    deliver(message) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      queueMicrotask(() => this.dispatchEvent(new Event('close')));
    }
  }

  class Peer extends EventTarget {
    iceGatheringState = 'complete';
    connectionState = 'new';
    closed = false;
    sent = [];

    constructor(config) {
      super();
      this.config = config;
      this.wire = sockets.at(-1);
      peers.push(this);
    }

    addTransceiver() {}
    createDataChannel() {
      const channel = Object.assign(new EventTarget(), { readyState: 'open', bufferedAmount: 0 });
      channel.send = (json) => {
        const message = JSON.parse(json);
        this.sent.push(message);
        if (message.type === 'list') queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', { data: '{"type":"windows","windows":[]}' })));
      };
      this.channel = channel;
      return channel;
    }
    async createOffer() { return { type: 'offer', sdp: `offer-${this.wire.nonce}` }; }
    async setLocalDescription(description) { this.localDescription = description; }
    async setRemoteDescription() {
      if (this.wire.plan.iceFails) {
        this.connectionState = 'failed';
        this.dispatchEvent(new Event('connectionstatechange'));
      } else {
        this.channel.dispatchEvent(new Event('open'));
      }
    }
    close() { this.closed = true; }
  }

  const globals = { window: globalThis, location: new URL('https://phone.example/'), WebSocket: Wire, RTCPeerConnection: Peer };
  if (plans.some(plan => plan.turnTrial)) globals.localStorage = {
    getItem: () => JSON.stringify({ next: 'tcp', baseline: 450, until: Date.now() + 60000 }),
    setItem() {},
  };
  const original = Object.fromEntries(Object.keys(globals).map((key) => [key, globalThis[key]]));
  Object.assign(globalThis, globals);
  let error;
  try {
    const identity = { ...device, host: host.key, name: 'Test phone' };
    if (operation === 'pair') {
      await pairDevice(identity, { host: host.key, invite: 'test-invitation' }, attempt.signal, async () => endpoint, () => {});
    } else {
      await openSession(identity, attempt.signal, async () => endpoint, {
        stream() {}, open(_send, route) { opened.push(route); }, message(message) { delivered.push(message); }, close(cause) { error = cause; }, fallback() {},
      });
      if (plans.at(-1).disconnectAfterOpen) peers.at(-1).channel.dispatchEvent(new Event('close'));
    }
  } catch (cause) {
    error = cause;
  } finally {
    attempt.abort();
    Object.assign(globalThis, original);
  }
  for (const wire of sockets) {
    const offer = wire.sent.find(({ type }) => type === 'offer');
    if (offer) {
      const path = offer.turnTransport ? [offer.turnTransport] : [];
      assert.equal(await verify(device.key, offer.signature, 'offer', wire.nonce, host.key, device.key, offer.sdp, ...path), true);
    }
  }
  return { sockets, peers, opened, delivered, error };
}

test('only the paired host can authorize the route and ICE configuration before media starts', async () => {
  for (const plan of [{ staleIdentity: true }, { changedConfig: true }, { version: 1 }]) {
    const result = await exercise([{ route: 'lan', ...plan }]);
    assert.match(result.error.message, /身份|网络配置签名|版本/);
    assert.equal(result.sockets.length, 1);
    assert.equal(result.peers.length, 0);
  }
  const valid = await exercise([{ route: 'lan' }]);
  assert.deepEqual(valid.opened, ['lan']);
});

test('public sessions use TURN from the first offer, even with a legacy direct-first hello', async () => {
  const servers = [{ urls: ['stun:relay.example', 'turn:relay.example'], username: 'phone', credential: 'test' }];
  const plan = { route: 'public', directFirst: true, servers };
  const result = await exercise([plan]);
  assert.equal(result.error, undefined);
  assert.equal(result.sockets.length, 1);
  assert.equal(result.peers[0].config.iceTransportPolicy, 'relay');
  assert.deepEqual(result.peers[0].config.iceServers, [{ ...servers[0], urls: ['turn:relay.example'] }]);
  assert.equal(result.sockets[0].sent.find(m => m.type === 'offer').turnTransport, undefined);
  for (const servers of [[], [{ urls: 'stun:relay.example' }]]) {
    const failed = await exercise([{ ...plan, servers }]);
    assert.match(failed.error.message, /TURN/);
    assert.equal(failed.peers.length, 0);
  }
});

test('a relay-only host can use one allocation and a mixed signed answer is rejected before ICE checks', async () => {
  const relay = 'a=candidate:1 1 udp 1 192.0.2.1 12345 typ relay';
  const plan = { route: 'public', relayOnly: true, answer: relay };
  const single = await exercise([plan]);
  assert.deepEqual(single.opened, ['public']);
  assert.equal(single.peers[0].config.iceTransportPolicy, 'all');
  for (const answer of ['', relay + '\r\na=candidate:2 1 udp 1 192.0.2.2 12346 typ host']) {
    const invalid = await exercise([{ ...plan, answer }]);
    assert.match(invalid.error.message, /仅含 TURN/);
    assert.deepEqual(invalid.opened, []);
  }
});

test('a previous TCP trial cannot discard authenticated UDP candidates on relay reconnect', async () => {
  for (const urls of [['turn:relay.example?transport=udp', 'turn:relay.example?transport=tcp'], ['turn:relay.example?transport=tcp']]) {
    const servers = [{ urls, username: 'phone', credential: 'test' }];
    const result = await exercise([{ route: 'public', directFirst: true, turnTrial: true, servers }], alternate, 'session');
    assert.equal(result.error, undefined);
    assert.deepEqual(result.peers[0].config.iceServers, servers);
    assert.equal(result.peers[0].config.iceTransportPolicy, 'relay');
    assert.equal(result.sockets[0].sent.find(message => message.type === 'offer').turnTransport, undefined);
  }
});

test('pairing completes only with a signed receipt for this invitation and phone', async () => {
  const refused = await exercise([{ route: 'lan', noReceipt: true }], alternate, 'pair');
  assert.match(refused.error.message, /配对确认/);
  assert.equal(refused.sockets.length, 1);
  const accepted = await exercise([{ route: 'lan' }], alternate, 'pair');
  assert.equal(accepted.error, undefined);
  assert.ok(accepted.sockets[0].sent.some(message => message.type === 'pair'));
});

test('a failed LAN ICE negotiation opens a separately signed public session before exposing control', async () => {
  const { sockets, peers, opened, delivered, error } = await exercise([{ route: 'lan', iceFails: true }, { route: 'public' }]);
  assert.deepEqual(sockets.map(({ url }) => url), [primary, alternate]);
  assert.notEqual(sockets[0].nonce, sockets[1].nonce);
  assert.equal(peers[0].closed, true);
  assert.deepEqual(peers[0].sent, []);
  assert.deepEqual(peers[1].sent, [{ type: 'list' }]);
  assert.deepEqual(opened, ['public']);
  assert.deepEqual(delivered, [{ type: 'windows', windows: [] }]);
  assert.equal(error, undefined);
});

test('only a classified host transport error can start a public attempt', async () => {
  for (const message of ['配对已撤销', '另一台手机正在控制']) {
    const refused = await exercise([{ route: 'lan', hostError: { message } }]);
    assert.equal(refused.sockets.length, 1);
    assert.equal(refused.error.message, message);
  }
  const unreachable = await exercise([{ route: 'lan', hostError: { code: 'transport', message: '局域网不可达' } }, { route: 'public' }]);
  assert.deepEqual(unreachable.opened, ['public']);
});

test('an invalid proof stops the session but an outage on both routes allows a later reconnect', async () => {
  const untrusted = await exercise([{ route: 'lan', badProof: true }]);
  assert.equal(untrusted.sockets.length, 1);
  assert.match(untrusted.error.message, /未能证明/);
  assert.equal(reconnectDelay(untrusted.error, 0), undefined);
  const exhausted = await exercise([{ route: 'lan', iceFails: true }, { route: 'public', iceFails: true }]);
  assert.equal(exhausted.sockets.length, 2);
  assert.deepEqual([0, 1, 3, 8, 200].map(n => reconnectDelay(exhausted.error, n)), [1000, 2000, 8000, 30000, 30000]);
});

test('an already public route or a disabled backup is not tried again', async () => {
  for (const [route, backup] of [['public', alternate], ['lan', '']]) {
    const { sockets, opened, error } = await exercise([{ route, iceFails: true }], backup);
    assert.equal(sockets.length, 1);
    assert.deepEqual(opened, []);
    assert.match(error.message, /连接已断开/);
  }
});

test('a backup on the same hostname reports both the first failure and the configuration error', async () => {
  const { sockets, opened, error } = await exercise([{ route: 'lan', iceFails: true }], 'wss://phone.example:8443/ws');
  assert.equal(sockets.length, 1);
  assert.deepEqual(opened, []);
  assert.match(error.message, /连接已断开.*公网信令须使用独立域名/);
});

test('when both routes fail, the phone reports the LAN and public failures', async () => {
  const { opened, error } = await exercise([
    { route: 'lan', hostError: { code: 'transport', message: '局域网不可达。' } },
    { route: 'public', iceFails: true },
  ]);
  assert.deepEqual(opened, []);
  assert.match(error.message, /局域网不可达.*公网.*连接已断开/);
});
