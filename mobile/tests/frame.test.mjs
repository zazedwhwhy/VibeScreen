import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeFrameMarker, decodeMarker, FrameProgress } from '../src/frame.ts';

test('only an intact marker can authorize the corresponding window epoch', () => {
  const epoch = 0xf0122081;
  const bits = (value) => value.toString(2).padStart(32, '0');
  const marker = '0101' + bits(epoch) + bits(~epoch >>> 0) + '1010';
  const pixels = Uint8ClampedArray.from([...marker].flatMap((bit) => bit === '1' ? [225, 225, 225, 255] : [24, 24, 24, 255]));
  assert.equal(decodeMarker(pixels), epoch);
  pixels.set([24, 24, 24], 4);
  assert.equal(decodeMarker(pixels), undefined);
  pixels.set([225, 225, 225], 4);
  pixels.set([116, 116, 116], 100);
  assert.equal(decodeMarker(pixels), undefined);
});

test('the marker binds both epoch and an increasing frame number to fresh video', () => {
  const marker = (value) => {
    const bits = (part) => part.toString(2).padStart(32, '0');
    return '0101' + bits(value) + bits(~value >>> 0) + '1010';
  };
  const rgba = (bits) => Uint8ClampedArray.from([...bits].flatMap((bit) => bit === '1' ? [225, 225, 225, 255] : [24, 24, 24, 255]));
  assert.equal(decodeFrameMarker(rgba(marker(5) + marker(102)), 5), 102);
  assert.equal(decodeFrameMarker(rgba(marker(5) + marker(102)), 4), undefined);
  assert.equal(decodeFrameMarker(rgba(marker(5) + marker(0)), 5), undefined);
  const lost = '?'.repeat(72);
  const bands = (...rows) => Uint8ClampedArray.from([...rows.join('')].flatMap(bit => {
    const gray = bit === '?' ? 128 : bit === '1' ? 225 : 24;
    return [gray, gray, gray, 255];
  }));
  assert.equal(decodeFrameMarker(bands(marker(5), lost, marker(5), marker(102), lost, marker(102)), 5), 102);
  assert.equal(decodeFrameMarker(bands(marker(5), lost, lost, lost, marker(102), lost), 5), undefined);
  assert.equal(decodeFrameMarker(bands(marker(5), marker(4), marker(5), marker(102), lost, marker(102)), 5), undefined);
  assert.equal(decodeFrameMarker(bands(marker(5), marker(5), marker(5), marker(102), marker(101), marker(102)), 5), undefined);

  const progress = new FrameProgress();
  assert.equal(progress.accept(102, 200), true);
  assert.equal(progress.accept(102, 1800), false);
  assert.equal(progress.accept(101, 1800), false);
  assert.equal(progress.fresh(2199), true);
  assert.equal(progress.fresh(2200), false);
  assert.equal(progress.accept(103, 2300), true);
  progress.invalidate();
  assert.equal(progress.fresh(2301), false);
  assert.equal(progress.accept(103, 2350), false);
  assert.equal(progress.accept(104, 2400), true);
});
