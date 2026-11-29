export const markerWidth = 72;
export const markerSampleRows = 6;
export const frameLifetimeMs = 2000;
export const frameAckIntervalMs = 300;

function pixelBit(pixels: Uint8ClampedArray, tile: number) {
  const i = tile * 4;
  const sum = pixels[i] + pixels[i + 1] + pixels[i + 2];
  if (sum < 78 * 3) return 0;
  if (sum > 178 * 3) return 1;
  return -1;
}

function readMarker(bitAt: (tile: number) => number): number | undefined {
  let value = 0;
  let inverse = 0;
  for (let tile = 0; tile < markerWidth; tile++) {
    const bit = bitAt(tile);
    if (bit < 0) return;
    if (tile < 4) {
      if (bit !== tile % 2) return;
    } else if (tile < 36) value = (value << 1) | bit;
    else if (tile < 68) inverse = (inverse << 1) | bit;
    else if (bit !== 1 - tile % 2) return;
  }
  if (~value === inverse) return value >>> 0;
}

export function decodeMarker(pixels: Uint8ClampedArray): number | undefined {
  if (pixels.length === markerWidth * 4) return readMarker(tile => pixelBit(pixels, tile));
}

// The encoder repeats each band vertically. Recover an unreadable tile only
// from two clear observations of that same tile in the same displayed frame.
function repeatedBand(pixels: Uint8ClampedArray, row: number) {
  return readMarker(tile => {
    let light = 0, dark = 0;
    for (let offset = 0; offset < 3; offset++) {
      const bit = pixelBit(pixels, (row + offset) * markerWidth + tile);
      if (bit === 1) light++;
      if (bit === 0) dark++;
    }
    if (light >= 2 && dark === 0) return 1;
    if (dark >= 2 && light === 0) return 0;
    return -1;
  });
}

export function decodeFrameMarker(pixels: Uint8ClampedArray, epoch: number): number | undefined {
  const rowLength = markerWidth * 4;
  const pairs = pixels.length / (2 * rowLength);
  if (pairs !== 1 && pairs !== markerSampleRows / 2) return;
  const read = (row: number) => decodeMarker(pixels.subarray(row * rowLength, (row + 1) * rowLength));
  let frame: number | undefined;
  let matched = false;
  for (let i = 0; i < pairs; i++) {
    const windowEpoch = read(i);
    const number = read(i + pairs);
    if (windowEpoch !== undefined && windowEpoch !== epoch) return;
    if (number !== undefined) {
      if (!number || (frame !== undefined && frame !== number)) return;
      frame = number;
      if (windowEpoch === epoch) matched = true;
    }
  }
  if (matched) return frame;
  if (pairs === 3 && repeatedBand(pixels, 0) === epoch) {
    const number = repeatedBand(pixels, pairs);
    if (number && (frame === undefined || frame === number)) return number;
  }
}

export class FrameProgress {
  #newest = 0;
  #expiresAt = 0;

  accept(frame: number, now: number): boolean {
    if (frame <= this.#newest) return false;
    this.#newest = frame;
    this.#expiresAt = now + frameLifetimeMs;
    return true;
  }

  fresh(now: number): boolean { return now < this.#expiresAt; }

  invalidate(): void { this.#expiresAt = 0; }
}
