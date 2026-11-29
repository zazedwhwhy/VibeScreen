import type { Target } from './viewport.ts';

type Point = { x: number; y: number };
type Sample = { frame: number; at: number };

// A data-channel receipt and the corresponding video frame can arrive in either order.
export class ScrollResponse {
  private serial = 0;
  private stroke = 0;
  private lastScroll = -Infinity;
  private nextSample = 0;
  private displayedFrame = 0;
  private pending?: {
    id: number; epoch: number; start: number; point: Point; before?: Uint8ClampedArray; startFrame: number; paced: boolean;
    stroke: number; waitCleared?: boolean; minimum?: number; changes: Sample[];
  };

  constructor(private pixels: (point: Point, target: Target) => Uint8ClampedArray | undefined,
    private report: (milliseconds: number | undefined, sample?: { epoch: number; probe: number }) => void,
    private waiting?: () => void) {}

  reset() {
    this.pending = undefined;
    this.lastScroll = -Infinity;
    this.nextSample = 0;
    this.displayedFrame = 0;
    this.report(undefined);
  }

  startStroke() { this.stroke++; }

  begin(point: Point, target: Target, now: number, paced = false) {
    const idle = now - this.lastScroll > 500;
    this.lastScroll = now;
    if (paced) {
      // A fresh stroke can retry at a document edge or after a rejected packet.
      // Old motion is never queued for transmission when the picture catches up.
      const prior = this.pending;
      if (prior) {
        const newerFrame = this.displayedFrame >= (prior.minimum ?? prior.startFrame + 1);
        if (this.stroke === prior.stroke || now - prior.start <= 2000 || !newerFrame) return;
      }
    } else if (!idle || now < this.nextSample) return;
    this.nextSample = now + 3000;
    this.pending = undefined;
    if (!paced) this.report(undefined);
    const before = this.pixels(point, target);
    if (!before && !paced) return;
    const id = this.serial = this.serial % 0xffffffff + 1;
    if (paced) this.waiting?.();
    this.pending = { id, epoch: target.epoch, start: now, point, before, startFrame: this.displayedFrame, paced, stroke: this.stroke, changes: [] };
    return id;
  }

  receipt(epoch: unknown, probe: unknown, frame: unknown) {
    const p = this.pending;
    if (!p || epoch !== p.epoch || probe !== p.id || typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 1) return;
    p.minimum = frame;
    this.finish();
  }

  presented(frame: number, at: number, target: Target) {
    this.displayedFrame = frame;
    const p = this.pending;
    if (!p) return;
    if (target.epoch !== p.epoch) { this.pending = undefined; return; }
    if (!p.paced && at - p.start > 8000) {
      this.pending = undefined;
      return;
    }
    if (at < p.start || (p.minimum !== undefined && frame < p.minimum)) return;
    if (p.paced && p.minimum !== undefined && at - p.start > 2000 && !p.waitCleared) {
      p.waitCleared = true;
      this.report(undefined);
    }
    if (!p.before) return;
    const pixels = this.pixels(p.point, target);
    if (!pixels || pixels.length !== p.before.length) return;
    let changed = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (Math.abs(pixels[i] - p.before[i]) >= 24 || Math.abs(pixels[i + 1] - p.before[i + 1]) >= 24 ||
          Math.abs(pixels[i + 2] - p.before[i + 2]) >= 24) changed++;
    }
    if (changed < pixels.length / 4 * 0.04) return;
    if (at - p.start > 8000 && p.minimum === undefined) p.changes.length = 0;
    p.changes.push({ frame, at });
    this.finish();
  }

  private finish() {
    const p = this.pending;
    const minimum = p?.minimum;
    if (!p || minimum === undefined) return;
    const visible = p.changes.find(sample => sample.frame >= minimum);
    if (visible) {
      this.pending = undefined;
      const elapsed = visible.at - p.start;
      this.report(elapsed <= 8000 ? Math.round(elapsed) : undefined, { epoch: p.epoch, probe: p.id });
    }
  }
}
