import assert from 'node:assert/strict';
import test from 'node:test';
import { ScrollResponse } from '../src/scroll-response.ts';

test('scroll timing requires changed content and an accepted post-input frame, in either arrival order', () => {
  for (const receiptFirst of [true, false]) {
    let color = 0;
    const reports = [];
    const probe = new ScrollResponse(() => new Uint8ClampedArray(16).fill(color), ms => reports.push(ms));
    const target = { epoch: 3 }, id = probe.begin({ x: .5, y: .5 }, target, 100);
    color = 70;
    probe.presented(8, 109, target);
    if (receiptFirst) probe.receipt(3, id, 9);
    color = 1;
    probe.presented(9, 120, target);
    assert.deepEqual(reports, [undefined]);
    color = 90;
    probe.presented(10, 147, target);
    if (!receiptFirst) probe.receipt(3, id, 9);
    assert.deepEqual(reports, [undefined, 47]);
    probe.reset();
    probe.receipt(3, id, 9);
    assert.deepEqual(reports, [undefined, 47, undefined]);
  }
});

test('a slow visible response carries the matching probe and epoch for the host log', () => {
  let color = 0;
  const samples = [];
  const response = new ScrollResponse(() => new Uint8ClampedArray(16).fill(color),
    (ms, sample) => { if (ms !== undefined) samples.push([ms, sample]); });
  const target = { epoch: 7 };
  const id = response.begin({ x: .4, y: .6 }, target, 100);
  color = 200;
  response.receipt(7, id, 12);
  response.presented(12, 2530, target);
  assert.deepEqual(samples, [[2430, { epoch: 7, probe: id }]]);
});

test('relay wheel drops motion while the visible content has not caught up, even after a receipt', () => {
  let color = 0;
  const response = new ScrollResponse(() => new Uint8ClampedArray(16).fill(color), () => {});
  const target = { epoch: 7 }, at = { x: .5, y: .5 };
  response.presented(1, 80, target);
  const id = response.begin(at, target, 100, true);
  assert.ok(id);
  for (let t = 120; t <= 3000; t += 20) {
    response.receipt(7, id, 2);
    response.presented(2, t, target);
    assert.equal(response.begin(at, target, t, true), undefined);
  }
  color = 200;
  response.presented(3, 3020, target);
  assert.ok(response.begin(at, target, 3040, true));
});

test('a new wheel contact at the document edge retries only after its receipt frame is visible', () => {
  const response = new ScrollResponse(() => new Uint8ClampedArray(16), () => {});
  const target = { epoch: 7 }, at = { x: .5, y: .5 };
  response.presented(1, 80, target);
  response.startStroke();
  const first = response.begin(at, target, 100, true);
  response.receipt(7, first, 5);
  response.presented(2, 2090, target);
  response.startStroke();
  assert.equal(response.begin(at, target, 2200, true), undefined);
  response.presented(5, 2250, target);
  response.startStroke();
  assert.ok(response.begin(at, target, 2260, true));
});
