import assert from 'node:assert/strict';
import test from 'node:test';
import { createDeviceKey, fingerprint, sign, verify, decode, encode, parseInvite } from '../src/trust.ts';

test('the identity uses P-256 SPKI and a non-exportable private key', async () => {
  const identity = await createDeviceKey();
  assert.equal(decode(identity.key).length, 91);
  assert.equal(identity.privateKey.extractable, false);
  const fields = ['answer', 'nonce', identity.key, 'device', 'sdp\r\n'];
  const proof = await sign(identity.privateKey, ...fields);
  assert.equal(decode(proof).length, 64);
  assert.equal(await verify(identity.key, proof, ...fields), true);
  assert.equal(await verify(identity.key, proof, ...fields.slice(0, -1), 'sdp'), false);
});

test('invite proof is six hex digits over the exact ordered fields', async () => {
  assert.equal(await fingerprint('host', 'key', 'invite'), '780716');
  const key = (await createDeviceKey()).key;
  assert.deepEqual(parseInvite(`#invite=token&host=${key}`), { invite: 'token', host: key });
  assert.throws(() => parseInvite(`#invite=one&invite=two&host=${key}`), /配对链接/);
  assert.throws(() => decode('Zg=='), /身份数据/);
  assert.equal(encode(decode('Zg')), 'Zg');
});
