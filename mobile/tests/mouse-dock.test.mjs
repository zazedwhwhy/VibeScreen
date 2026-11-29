import assert from 'node:assert/strict';
import test from 'node:test';
import { MouseDock } from '../src/mouse-dock.ts';

function setup() {
  const log = [];
  const rollTimes = [];
  const keys = Object.fromEntries(['lock', 'left', 'right', 'wheel'].map(key => [key,
    Object.assign(new EventTarget(), { setPointerCapture() {}, setAttribute() {} })]));
  const viewport = {
    dragging: false,
    setDrag(on) { if (on !== this.dragging) log.push(on ? 'down' : 'up'); this.dragging = on; },
    button(action) { log.push(action); }, wheel(delta, at) { log.push(delta); rollTimes.push(at); },
    startWheel() {}, finishWheel() {}, cancelWheel() {},
  };
  const dock = new MouseDock(keys, viewport);
  const touch = (key, kind, id, x = 0, y = 0) => {
    const event = Object.assign(new Event(kind), { pointerId: id, button: 0, clientX: x, clientY: y });
    keys[key].dispatchEvent(event);
    return event.timeStamp;
  };
  return { touch, log, dock, rollTimes };
}

test('holding left and rolling use separate contacts, with release outside the button', () => {
  const { touch, log } = setup();
  touch('left', 'pointerdown', 1);
  touch('wheel', 'pointerdown', 2);
  touch('wheel', 'pointermove', 2, 2, 20);
  touch('wheel', 'pointerup', 2, 3, 30);
  touch('left', 'pointerup', 1, 500);
  assert.deepEqual(log, ['down', { x: 0, y: 20 }, { x: 0, y: 10 }, 'up']);
});

test('lock survives lifting, horizontal scroll and a middle click; cancellation forgets old fingers', () => {
  const { touch, log, dock } = setup();
  touch('lock', 'pointerdown', 1); touch('lock', 'pointerup', 1);
  touch('wheel', 'pointerdown', 2); touch('wheel', 'pointerup', 2, -19, 1);
  touch('wheel', 'pointerdown', 3); touch('wheel', 'pointerup', 3);
  touch('lock', 'pointerdown', 4); touch('lock', 'pointerup', 4);
  touch('wheel', 'pointerdown', 5); dock.resetContacts(); touch('wheel', 'pointerup', 5);
  assert.deepEqual(log, ['down', { x: -19, y: 0 }, 'middle', 'up']);
});

test('a sideways start does not discard the main wheel stroke in either direction', () => {
  for (const axis of ['x', 'y']) {
    const { touch, log } = setup();
    const move = (kind, main, cross) => touch('wheel', kind, 1, axis === 'x' ? main : cross, axis === 'x' ? cross : main);
    move('pointerdown', 0, 0);
    move('pointermove', 1, 6);
    for (let n = 2; n <= 80; n++) move('pointermove', n, 6);
    move('pointerup', 80, 6);
    assert.equal(log.reduce((sum, d) => sum + d[axis], 0), 80);
    assert.ok(!log.includes('middle'));
  }
});

test('scroll timing includes motion before the direction threshold', () => {
  const { touch, rollTimes } = setup();
  touch('wheel', 'pointerdown', 1);
  const firstMotion = touch('wheel', 'pointermove', 1, 0, 2);
  touch('wheel', 'pointermove', 1, 0, 10);
  assert.deepEqual(rollTimes, [firstMotion]);
});
