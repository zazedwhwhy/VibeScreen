import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { Viewport } from '../src/viewport.ts';

function markerPixels(epoch, frame) {
  const bits = value => (value >>> 0).toString(2).padStart(32, '0');
  const band = value => '0101' + bits(value) + bits(~value) + '1010';
  return Uint8ClampedArray.from([...(band(epoch).repeat(3) + band(frame).repeat(3))].flatMap(bit =>
    bit === '1' ? [235, 235, 235, 255] : [16, 16, 16, 255]));
}
test('fullscreen fills an iPhone-sized portrait viewport and can show the whole window on demand', () => {
  const originals = [globalThis.document, globalThis.ResizeObserver];
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  globalThis.ResizeObserver = class { observe() {} };
  const surface = Object.assign(new EventTarget(), { clientWidth: 390, clientHeight: 760 });
  const crop = { style: {} };
  const video = { style: {}, requestVideoFrameCallback() { return 1; }, cancelVideoFrameCallback() {} };
  const viewport = new Viewport(surface, crop, video, { style: {} }, () => false, () => {}, () => {}, () => {});
  try {
    viewport.show({ id: 'wide', epoch: 1, width: 1280, height: 720, frameWidth: 1280, frameHeight: 740, markerRows: 20 }, () => {});
    assert.equal(crop.style.width, '390px');
    viewport.setFullscreen(true);
    assert.equal(crop.style.height, '760px');
    assert.ok(parseFloat(crop.style.left) < 0);
    assert.equal(crop.style.top, '0px');
    viewport.toggleFullscreenFit();
    assert.equal(crop.style.width, '390px');
    assert.ok(parseFloat(crop.style.top) > 0);
    viewport.toggleFullscreenFit();
    surface.clientWidth = 844;
    surface.clientHeight = 390;
    viewport.layout();
    assert.equal(crop.style.width, '844px');
    assert.ok(parseFloat(crop.style.top) < 0);
    viewport.setFullscreen(false);
    assert.equal(crop.style.height, '390px');
  } finally {
    viewport.reset();
    [globalThis.document, globalThis.ResizeObserver] = originals;
  }
});

function withPointerViewport(t, requestPicture) {
  let pixels = markerPixels(1, 1);
  const context = { drawImage() {}, getImageData() { return { data: pixels }; } };
  const originals = [globalThis.document, globalThis.window, globalThis.ResizeObserver];
  globalThis.document = { createElement: () => ({ getContext: () => context }) };
  globalThis.window = globalThis;
  globalThis.ResizeObserver = class { observe() {} };
  const surface = Object.assign(new EventTarget(), {
    clientWidth: 200, clientHeight: 180, setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 180, width: 200, height: 180 }),
  });
  const crop = { style: {}, getBoundingClientRect() {
    return { left: parseFloat(this.style.left), top: parseFloat(this.style.top),
      width: parseFloat(this.style.width), height: parseFloat(this.style.height) };
  } };
  let present;
  const video = {
    style: {}, videoWidth: 200, videoHeight: 200,
    requestVideoFrameCallback(callback) { present = callback; return 1; }, cancelVideoFrameCallback() {},
  };
  const commands = [];
  const drags = [];
  const cursor = { style: {} };
  let cancellations = 0;
  const viewport = new Viewport(surface, crop, video, cursor, () => true,
    (action, point, delta) => commands.push([action, point, delta]),
    dragging => drags.push(dragging), () => {}, undefined, () => cancellations++);
  const target = { id: 'test-window', epoch: 1, width: 200, height: 180, frameWidth: 200, frameHeight: 200, markerRows: 20 };
  const pointer = (type, x, y, pointerId = 1) => surface.dispatchEvent(Object.assign(new Event(type), {
    pointerId, pointerType: 'touch', button: 0, clientX: x, clientY: y,
  }));
  viewport.show(target, () => {}, requestPicture);
  present();
  t.after(() => {
    viewport.reset();
    [globalThis.document, globalThis.window, globalThis.ResizeObserver] = originals;
  });
  return {
    viewport, commands, drags, cursor, pointer, target,
    actions: () => commands.map(([action]) => action),
    cancellations: () => cancellations,
    showFrame(nextPixels) { pixels = nextPixels; present(); },
  };
}

test('compression damage on different marker tiles does not interrupt verified video', t => {
  const { viewport, showFrame } = withPointerViewport(t);
  const noisy = markerPixels(1, 2);
  for (let row = 0; row < 6; row++) noisy.fill(128, (row * 72 + row + 5) * 4, (row * 72 + row + 5) * 4 + 3);
  showFrame(noisy);
  assert.equal(viewport.frameFresh, true);
  // A contradictory clear tile must not be voted away when reconstructing damaged rows.
  const bit = (72 + 20) * 4;
  noisy.fill(noisy[bit] < 128 ? 235 : 16, bit, bit + 3);
  showFrame(noisy);
  assert.equal(viewport.frameFresh, false);
  const foreign = markerPixels(9, 3);
  for (let row = 0; row < 6; row++) foreign.fill(128, (row * 72 + row + 8) * 4, (row * 72 + row + 8) * 4 + 3);
  showFrame(foreign);
  assert.equal(viewport.frameFresh, false);
  showFrame(markerPixels(1, 2));
  assert.equal(viewport.frameFresh, false, 'replaying the recovered frame cannot resume input');
  showFrame(markerPixels(1, 3));
  assert.equal(viewport.frameFresh, true);
});

test('a new frame arriving after expiry releases the previous gesture before recovery', t => {
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const { viewport, showFrame, cancellations } = withPointerViewport(t);
  const before = cancellations();
  now += 2100;
  assert.equal(viewport.frameFresh, false);
  showFrame(markerPixels(1, 2));
  assert.equal(cancellations(), before + 1);
  assert.equal(viewport.frameFresh, true);
});

test('a stalled presentation requests a new picture without any incoming video callback', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let requests = 0;
  const { viewport } = withPointerViewport(t, () => requests++);
  t.mock.timers.tick(4000);
  assert.equal(viewport.frameFresh, false);
  assert.equal(requests, 1);
  t.mock.timers.tick(8000);
  assert.ok(requests >= 2 && requests <= 3);
  viewport.stopFrames();
  const stopped = requests;
  t.mock.timers.tick(16000);
  assert.equal(requests, stopped);
});

test('direct touch aims at the release position without clicking, while trackpad taps still click', t => {
  const { viewport, commands, cursor, pointer, actions } = withPointerViewport(t);
  pointer('pointerdown', 40, 45);
  pointer('pointermove', 90, 90);
  assert.deepEqual(commands, []);
  pointer('pointerup', 100, 135);
  assert.deepEqual(commands, [['move', { x: .5, y: .75 }, undefined]]);
  assert.equal(cursor.hidden, false);
  viewport.mode = 'trackpad';
  pointer('pointerdown', 10, 10);
  pointer('pointerup', 10, 10);
  viewport.doubleClick();
  assert.deepEqual(actions(), ['move', 'click', 'double']);
  assert.deepEqual(commands[1][1], { x: .5, y: .75 });
});

test('the wheel follows the flick direction at the aimed position and stays consistent across zoom', t => {
  const { viewport, target, pointer, commands, showFrame } = withPointerViewport(t);
  viewport.show({ ...target, width: 600, height: 540 }, () => {});
  showFrame(markerPixels(1, 1));
  pointer('pointerdown', 80, 45);
  pointer('pointerup', 80, 45);
  viewport.setDrag(true);
  assert.equal(viewport.dragging, true);
  viewport.button('hold');
  for (const fullscreen of [false, true]) {
    if (fullscreen) {
      viewport.setFullscreen(true);
      viewport.setDrag(true);
    }
    const index = commands.length;
    viewport.wheel({ x: 5, y: 0 });
    viewport.wheel({ x: 0, y: -40 });
    viewport.wheel({ x: -5, y: 50 });
    viewport.finishWheel();
    assert.deepEqual(commands.slice(index), [
      ['scroll', { x: .4, y: .25 }, { x: 15, y: 0 }],
      ['scroll', { x: .4, y: .25 }, { x: -15, y: 60 }],
    ]);
  }
  viewport.verticalScrollSpeed = 4;
  const index = commands.length;
  viewport.wheel({ x: 0, y: 500 });
  viewport.finishWheel();
  assert.deepEqual(commands.slice(index).map(([, , delta]) => delta.y), [1200, 1200, 1200, 1200, 1200]);
  viewport.setDrag(false);
  viewport.button('middle');
  viewport.button('right');
  assert.deepEqual(commands.slice(-3).map(command => command.slice(0, 2)), [
    ['up', { x: .4, y: .25 }],
    ['middle', { x: .4, y: .25 }],
    ['right', { x: .4, y: .25 }],
  ]);
  assert.deepEqual(commands.slice(0, 3).map(([action]) => action), ['move', 'down', 'hold']);
});

test('held left resumes from the current cursor across lifted contact and a two-finger gesture', t => {
  const { viewport, commands, drags, pointer, actions } = withPointerViewport(t);
  viewport.setDrag(true);
  pointer('pointerdown', 10, 10);
  pointer('pointermove', 12, 10);
  pointer('pointerdown', 112, 10, 2);
  pointer('pointermove', 212, 10, 2);
  assert.deepEqual(actions(), ['down']);
  assert.equal(viewport.dragging, true);
  pointer('pointerup', 212, 10, 2);
  pointer('pointermove', 150, 100);
  pointer('pointerup', 150, 100);
  assert.deepEqual(actions(), ['down']);
  pointer('pointerdown', 20, 30);
  pointer('pointermove', 70, 30);
  pointer('pointerup', 70, 30);
  pointer('pointerdown', 170, 140);
  pointer('pointermove', 120, 140);
  pointer('pointerup', 120, 140);
  viewport.setDrag(false);
  assert.deepEqual(commands.map(command => command.slice(0, 2)), [
    ['down', { x: .5, y: .5 }],
    ['move', { x: .625, y: .5 }],
    ['move', { x: .5, y: .5 }],
    ['up', { x: .5, y: .5 }],
  ]);
  assert.deepEqual(drags, [true, false]);
});

test('a cancelled pinch drains remaining contacts before allowing a new aim', t => {
  const { pointer, actions } = withPointerViewport(t);
  pointer('pointerdown', 20, 20);
  pointer('pointerdown', 60, 20, 2);
  pointer('pointercancel', 60, 20, 2);
  pointer('pointerdown', 85, 50, 3);
  pointer('pointerup', 85, 50, 3);
  pointer('pointerup', 20, 20);
  assert.deepEqual(actions(), []);
  pointer('pointerdown', 60, 60);
  pointer('pointerup', 60, 60);
  assert.deepEqual(actions(), ['move']);
});

test('interrupting input releases the drag and drops wheel and aim events from old contacts', async t => {
  const { viewport, actions, cancellations, showFrame, pointer } = withPointerViewport(t);
  viewport.setDrag(true);
  viewport.wheel({ x: 0, y: 10 });
  viewport.wheel({ x: 0, y: 15 });
  pointer('pointerdown', 150, 100);
  const before = cancellations();
  showFrame(new Uint8ClampedArray(markerPixels(1, 1).length));
  assert.equal(cancellations(), before + 1);
  assert.equal(viewport.dragging, false);
  showFrame(markerPixels(1, 2));
  pointer('pointermove', 75, 75);
  pointer('pointerup', 75, 75);
  viewport.button('hold');
  await wait(35);
  assert.deepEqual(actions(), ['down', 'scroll', 'up']);
  pointer('pointerdown', 80, 90);
  pointer('pointerup', 80, 90);
  assert.deepEqual(actions(), ['down', 'scroll', 'up', 'move']);
});

test('a transient unavailable video frame cannot stop subsequent presentation callbacks', () => {
  const originals = [globalThis.document, globalThis.window, globalThis.ResizeObserver];
  const confirmations = [];
  let drawFails = false;
  let frame = 2;
  const context = {
    drawImage() { if (drawFails) throw new DOMException('frame unavailable', 'InvalidStateError'); },
    getImageData() { return { data: markerPixels(7, frame) }; },
  };
  globalThis.document = { createElement: () => ({ getContext: () => context }) };
  globalThis.window = globalThis;
  globalThis.ResizeObserver = class { observe() {} };
  let next;
  function present() {
    assert.ok(next, 'the next frame must have a presentation callback');
    const callback = next;
    next = undefined;
    callback();
  }
  const video = {
    style: {}, videoWidth: 200, videoHeight: 200,
    requestVideoFrameCallback(callback) { next = callback; return 1; }, cancelVideoFrameCallback() {},
  };
  const surface = Object.assign(new EventTarget(), { clientWidth: 200, clientHeight: 200 });
  const viewport = new Viewport(surface, { style: {} }, video, { style: {} }, () => false, () => {}, () => {}, () => {});
  try {
    viewport.show({ id: 'w', epoch: 7, width: 200, height: 180, frameWidth: 200, frameHeight: 200, markerRows: 20 },
      value => confirmations.push(value));
    present();
    assert.equal(viewport.frameFresh, true);
    drawFails = true;
    present();
    assert.equal(viewport.frameFresh, false);
    drawFails = false;
    present();
    assert.equal(viewport.frameFresh, false, 'the previously confirmed frame cannot restore input');
    frame++;
    present();
    assert.deepEqual(confirmations, [2, undefined, 3]);
  } finally {
    viewport.reset();
    [globalThis.document, globalThis.window, globalThis.ResizeObserver] = originals;
  }
});
