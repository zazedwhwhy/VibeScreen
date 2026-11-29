import test from 'node:test';
import assert from 'node:assert/strict';
import { LeftHold } from '../src/left-hold.ts';

test('only a completed momentary click is eligible for clipboard delivery on release', () => {
  const mouse = new LeftHold();
  mouse.begin(3, .3, .5, 0, false);
  assert.equal(mouse.end(80).simple, true);
  mouse.begin(3, .4, .5, 100, false);
  mouse.interruptClickSequence();
  assert.equal(mouse.end(160).simple, false);
  mouse.begin(3, .4, .5, 200, true);
  assert.equal(mouse.end(400).simple, false);
});

test('two short left presses carry phone timing once; a drag or latch breaks the pair', () => {
  const mouse = new LeftHold();
  assert.deepEqual(mouse.begin(8, .4, .5, 100, false), { holdId: 1, repeatAfterMs: undefined });
  assert.equal(mouse.end(150).id, 1);
  assert.deepEqual(mouse.begin(8, .4, .5, 360, false), { holdId: 2, repeatAfterMs: 260 });
  mouse.end(400);
  assert.equal(mouse.begin(8, .4, .5, 500, false).repeatAfterMs, undefined);
  mouse.interruptClickSequence();
  mouse.end(520);
  assert.equal(mouse.begin(8, .4, .5, 600, false).repeatAfterMs, undefined);
  mouse.end(630);
  assert.equal(mouse.begin(8, .4, .5, 700, true).repeatAfterMs, undefined);
  mouse.end(720);
  assert.equal(mouse.begin(8, .4, .5, 820, false).repeatAfterMs, undefined);
});
