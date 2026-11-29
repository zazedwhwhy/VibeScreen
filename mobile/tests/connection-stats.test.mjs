import assert from 'node:assert/strict';
import test from 'node:test';
import { connectionStats } from '../src/connection-stats.ts';

test('uses the active transport pair and converts the latest RTT from seconds to milliseconds', () => {
  const report = new Map([
    ['old', { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: .9 }],
    ['transport', { type: 'transport', selectedCandidatePairId: 'current' }],
    ['current', { type: 'candidate-pair', state: 'succeeded', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: .0476 }],
    ['l', { candidateType: 'host' }], ['r', { candidateType: 'relay' }],
  ]);
  assert.deepEqual(connectionStats(report), { route: 'TURN 中继', rttMs: 48 });
  report.set('l', { candidateType: 'relay', protocol: 'udp', relayProtocol: 'tcp' });
  assert.equal(connectionStats(report).phoneRelayProtocol, 'TCP');
  report.delete('current');
  assert.equal(connectionStats(report).rttMs, undefined);
});

test('a unique nominated pair is usable when the browser omits transport selection, missing RTT stays unknown', () => {
  const pair = { type: 'candidate-pair', nominated: true, state: 'succeeded' };
  const report = new Map([['p', pair]]);
  assert.equal(connectionStats(report).rttMs, undefined);
  pair.currentRoundTripTime = 0;
  assert.equal(connectionStats(report).rttMs, 0);
  report.set('q', { ...pair, currentRoundTripTime: .5 });
  assert.equal(connectionStats(report).rttMs, undefined);
});
