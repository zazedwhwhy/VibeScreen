import { decodeFrameMarker, FrameProgress, frameAckIntervalMs, frameLifetimeMs, markerSampleRows, markerWidth } from './frame.ts';
import type { ScrollResponse } from './scroll-response.ts';

export type Target = { id: string; epoch: number; width: number; height: number; frameWidth: number; frameHeight: number; markerRows: number; pacedScroll?: boolean };
type Point = { x: number; y: number };
type View = { scale: number; x: number; y: number };
type MouseAction = 'right' | 'middle' | 'hold';
type Action = 'click' | 'double' | MouseAction | 'down' | 'up' | 'move' | 'scroll';
type StallReason = 'no-presentation' | 'marker-unreadable' | 'frame-repeated';
type SingleGesture = 'aim' | 'drag' | 'trackpad' | 'pan';
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const center = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const limit = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));
const centered = (): View => ({ scale: 1, x: 0, y: 0 });
const maxWheelPacket = 1200;
// Bound one flush while accommodating a full swipe at 4× speed and fit scale.
const maxWheelBatch = 16 * maxWheelPacket;

export class Viewport {
  #target?: Target;
  #frame?: number;
  #frameState?: (frame: number | undefined) => void;
  #progress = new FrameProgress();
  #frameTimer?: number;
  #recoveryTimer?: number;
  #lastPresentationAt = -Infinity;
  #lastMarkerReadable = false;
  #lastAckAt = 0;
  #ready = false;
  #views = new Map<string, View>();
  #windowView = centered();
  #fullscreenView?: View;
  #fullscreenFit = false;
  get #view(): View { return this.#fullscreenView ?? this.#windowView; }
  #canvas = document.createElement('canvas');
  #context = this.#canvas.getContext('2d', { willReadFrequently: true });
  #pointers = new Map<number, Point>();
  #start?: Point;
  #last?: Point;
  #singleGesture?: SingleGesture;
  #pinch?: { ids: [number, number]; center: Point; distance: number; view: View };
  #held = false;
  #moved = false;
  #twoFingers = false;
  #holdTimer?: number;
  #scrollTimer?: number;
  #lastScrollAt = -Infinity;
  #fitScrollScale = 1;
  #pendingScroll?: Point & { at: number };
  #cursor = { x: .5, y: .5 };
  #drag = false;
  mode: 'direct' | 'trackpad' = 'direct';
  verticalScrollSpeed = 2;
  locked = false;

  constructor(
    private surface: HTMLElement, private crop: HTMLElement, private video: HTMLVideoElement, private cursor: HTMLElement,
    private canInput: () => boolean, private emit: (action: Action, point: Point, delta?: Point, scrollAt?: number) => void,
    private dragChanged: (dragging: boolean) => void,
    private beforeTap: () => void,
    private scrollResponse?: ScrollResponse,
    private onCancel?: (interruptedDrag: boolean) => void,
  ) {
    this.#canvas.width = markerWidth;
    this.#canvas.height = markerSampleRows;
    new ResizeObserver(() => {
      this.cancel(true);
      this.layout();
    }).observe(surface);
    surface.addEventListener('pointerdown', this.#down);
    surface.addEventListener('pointermove', this.#move);
    surface.addEventListener('pointerup', this.#up);
    const cancelPointer = (event: PointerEvent) => {
      if (this.#pointers.delete(event.pointerId)) this.cancel(true);
    };
    surface.addEventListener('pointercancel', cancelPointer);
    surface.addEventListener('lostpointercapture', cancelPointer);
    surface.addEventListener('contextmenu', (event) => event.preventDefault());
    let lastHardwareWheel = -Infinity;
    surface.addEventListener('wheel', (event) => {
      const point = this.#point({ x: event.clientX, y: event.clientY });
      if (!point || !this.#canSend()) return;
      event.preventDefault();
      if (event.timeStamp - lastHardwareWheel > 500) this.startWheel();
      lastHardwareWheel = event.timeStamp;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? this.surface.clientHeight : 1;
      this.emit('scroll', point, { x: limit(event.deltaX * unit, -1200, 1200), y: limit(event.deltaY * unit, -1200, 1200) }, event.timeStamp);
    }, { passive: false });
  }

  show(target: Target, onFrame: (frame: number | undefined) => void, requestPicture?: (reason: StallReason) => void): void {
    this.cancel();
    this.stopFrames();
    if (this.#fullscreenView && this.#target?.id !== target.id) this.#fullscreenView = centered();
    this.#target = target;
    this.#progress = new FrameProgress();
    this.#lastAckAt = 0;
    this.#frameState = onFrame;
    this.#lastPresentationAt = -Infinity;
    if (requestPicture) {
      this.#recoveryTimer = window.setInterval(() => {
        if (this.#ready) return;
        if (performance.now() - this.#lastPresentationAt >= frameLifetimeMs) requestPicture('no-presentation');
        else requestPicture(this.#lastMarkerReadable ? 'frame-repeated' : 'marker-unreadable');
      }, 4000);
    }
    this.#windowView = this.#views.get(target.id) ?? centered();
    this.#views.set(target.id, this.#windowView);
    this.#cursor = { x: .5, y: .5 };
    this.layout();
    this.#watchFrame();
  }

  reset(): void {
    this.cancel();
    this.stopFrames();
    this.#target = undefined;
    this.#views.clear();
    this.#windowView = centered();
    this.#fullscreenView = undefined;
  }

  stopFrames(): void {
    clearInterval(this.#recoveryTimer);
    this.scrollResponse?.reset();
    if (this.#frame !== undefined) this.video.cancelVideoFrameCallback(this.#frame);
    this.#frame = undefined;
    this.#frameState = undefined;
    this.#ready = false;
    this.#progress.invalidate();
    clearTimeout(this.#frameTimer);
  }

  get frameFresh(): boolean { return this.#progress.fresh(performance.now()); }

  #watchFrame(): void {
    this.#frame = this.video.requestVideoFrameCallback((now, metadata) => {
      this.#lastPresentationAt = performance.now();
      this.#lastMarkerReadable = false;
      const target = this.#target;
      const context = this.#context;
      const width = this.video.videoWidth;
      const height = this.video.videoHeight;
      if (target && context && width >= markerWidth && height > 1) {
        const bandHeight = height * target.markerRows / target.frameHeight;
        if (bandHeight >= 2) {
          context.imageSmoothingEnabled = false;
          let frame: number | undefined;
          try {
            context.drawImage(this.video, 0, height - bandHeight, width, bandHeight, 0, 0, markerWidth, markerSampleRows);
            frame = decodeFrameMarker(context.getImageData(0, 0, markerWidth, markerSampleRows).data, target.epoch);
            this.#lastMarkerReadable = frame !== undefined;
          } catch (error) {
            if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw error;
          }
          this.#observeFrame(frame, metadata?.expectedDisplayTime ?? now);
        } else this.#loseFrame();
      } else this.#loseFrame();
      if (this.#frameState) this.#watchFrame();
    });
  }

  #observeFrame(frame: number | undefined, presentedAt: number) {
    if (frame === undefined) { this.#loseFrame(); return; }
    const now = performance.now();
    if (this.#ready && !this.#progress.fresh(now)) this.#loseFrame();
    if (!this.#progress.accept(frame, now)) return;
    if (this.#target) this.scrollResponse?.presented(frame, presentedAt, this.#target);
    clearTimeout(this.#frameTimer);
    this.#frameTimer = window.setTimeout(() => this.#loseFrame(), frameLifetimeMs);
    if (this.#target?.pacedScroll || !this.#ready || now - this.#lastAckAt >= frameAckIntervalMs) {
      this.#ready = true;
      this.#lastAckAt = now;
      this.#frameState?.(frame);
    }
  }

  #loseFrame() {
    if (!this.#ready) return;
    this.scrollResponse?.reset();
    this.#ready = false;
    this.#progress.invalidate();
    clearTimeout(this.#frameTimer);
    this.interruptInput();
    this.#frameState?.(undefined);
  }

  resetZoom(): void {
    this.cancel();
    Object.assign(this.#view, centered());
    this.layout();
  }

  setFullscreen(enabled: boolean): void {
    this.cancel();
    this.#fullscreenView = enabled ? centered() : undefined;
    this.#fullscreenFit = false;
    this.layout();
  }

  toggleFullscreenFit(): boolean {
    this.#fullscreenFit = !this.#fullscreenFit;
    this.resetZoom();
    return this.#fullscreenFit;
  }

  layout(): void {
    const target = this.#target;
    if (!target) return;
    const { clientWidth, clientHeight } = this.surface;
    const visibleRatio = (target.frameHeight - target.markerRows) / target.frameWidth;
    const fitWidth = Math.min(clientWidth, clientHeight / visibleRatio);
    this.#fitScrollScale = fitWidth > 0 ? limit(target.width / fitWidth, 1, 4) : 1;
    const baseWidth = this.#fullscreenView && !this.#fullscreenFit
      ? Math.max(clientWidth, clientHeight / visibleRatio)
      : fitWidth;
    const width = baseWidth * this.#view.scale;
    const height = width * visibleRatio;
    const marginX = Math.max(0, (width - clientWidth) / 2);
    const marginY = Math.max(0, (height - clientHeight) / 2);
    this.#view.x = limit(this.#view.x, -marginX, marginX);
    this.#view.y = limit(this.#view.y, -marginY, marginY);
    this.crop.style.width = `${width}px`;
    this.crop.style.height = `${height}px`;
    this.crop.style.left = `${(clientWidth - width) / 2 + this.#view.x}px`;
    this.crop.style.top = `${(clientHeight - height) / 2 + this.#view.y}px`;
    this.video.style.height = `${width * target.frameHeight / target.frameWidth}px`;
    this.#drawCursor();
  }

  #drawCursor() {
    this.cursor.hidden = this.locked;
    this.cursor.style.left = `${this.#cursor.x * 100}%`;
    this.cursor.style.top = `${this.#cursor.y * 100}%`;
  }

  #canSend() { return !this.locked && this.frameFresh && this.canInput(); }

  #point(touch: Point, bounds = this.crop.getBoundingClientRect()): Point | undefined {
    if (!bounds.width || !bounds.height) return;
    const x = (touch.x - bounds.left) / bounds.width;
    const y = (touch.y - bounds.top) / bounds.height;
    if (x >= 0 && x <= 1 && y >= 0 && y <= 1) return { x, y };
  }

  #down = (event: PointerEvent) => {
    if (this.#twoFingers && !this.#start && this.#pointers.size) {
      this.surface.setPointerCapture(event.pointerId);
      this.#pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      return;
    }
    if (!this.frameFresh) return;
    if (event.button !== 0 && event.button !== 2) return;
    const at = { x: event.clientX, y: event.clientY };
    if (event.button === 2) {
      const point = this.mode === 'trackpad' ? this.#cursor : this.#point(at);
      if (point && this.#canSend()) this.emit('right', point);
      return;
    }
    this.surface.setPointerCapture(event.pointerId);
    this.#pointers.set(event.pointerId, at);
    if (this.#pointers.size === 1) {
      this.#start = this.#last = at;
      this.#moved = this.#held = this.#twoFingers = false;
      this.#singleGesture = this.locked ? 'pan' : this.mode === 'trackpad' ? 'trackpad' : this.#drag ? 'drag' : 'aim';
      if (this.#singleGesture === 'trackpad') {
        this.#holdTimer = window.setTimeout(() => {
          if (this.#canSend() && !this.#drag) {
            this.#held = true;
            this.emit('right', this.#cursor);
          }
        }, 490);
      }
    } else if (this.#pointers.size === 2 && !this.#twoFingers) {
      const [[first, a], [second, b]] = this.#pointers;
      this.#twoFingers = true;
      this.#pinch = { ids: [first, second], center: center(a, b), distance: Math.max(10, distance(a, b)), view: { ...this.#view } };
      if (this.mode === 'trackpad') this.setDrag(false);
      clearTimeout(this.#holdTimer);
    }
  };

  #move = (event: PointerEvent) => {
    if (!this.#pointers.has(event.pointerId) || !this.#start || !this.#last) return;
    const at = { x: event.clientX, y: event.clientY };
    this.#pointers.set(event.pointerId, at);
    const delta = { x: at.x - this.#last.x, y: at.y - this.#last.y };
    if (this.#twoFingers) {
      const initial = this.#pinch;
      if (!initial) return;
      const [first, second] = initial.ids;
      const a = this.#pointers.get(first);
      const b = this.#pointers.get(second);
      if (!a || !b) return;
      const middle = center(a, b);
      const scale = limit(initial.view.scale * distance(a, b) / initial.distance, 1, 5);
      const bounds = this.surface.getBoundingClientRect();
      const offsetX = initial.center.x - bounds.left - bounds.width / 2;
      const offsetY = initial.center.y - bounds.top - bounds.height / 2;
      this.#view.scale = scale;
      this.#view.x = offsetX + (initial.view.x - offsetX) * scale / initial.view.scale + middle.x - initial.center.x;
      this.#view.y = offsetY + (initial.view.y - offsetY) * scale / initial.view.scale + middle.y - initial.center.y;
      this.layout();
      return;
    }
    if (this.#singleGesture === 'aim') {
      this.#last = at;
      return;
    }
    if (this.#held || (!this.#moved && distance(this.#start, at) < 7)) return;
    this.#moved = true;
    clearTimeout(this.#holdTimer);
    this.#last = at;
    if (this.#singleGesture === 'pan') {
      this.#view.x += delta.x;
      this.#view.y += delta.y;
      this.layout();
    } else if (this.#canSend() && (this.#singleGesture === 'trackpad' ||
        (this.#singleGesture === 'drag' && this.#drag))) {
      const bounds = this.crop.getBoundingClientRect();
      if (bounds.width > 0 && bounds.height > 0) this.#moveCursor({
        x: limit(this.#cursor.x + delta.x / bounds.width, 0, 1),
        y: limit(this.#cursor.y + delta.y / bounds.height, 0, 1),
      });
    }
  };

  #moveCursor(point: Point) {
    this.#cursor = point;
    this.#drawCursor();
    this.emit('move', point);
  }

  startWheel(): void { this.scrollResponse?.startStroke(); }

  wheel(movement: Point, at = performance.now()): void {
    if (this.mode !== 'direct' || !this.#canSend() || (!movement.x && !movement.y)) return;
    const pending = this.#pendingScroll ??= { x: 0, y: 0, at };
    pending.x = limit(pending.x + movement.x * this.#fitScrollScale, -maxWheelBatch, maxWheelBatch);
    pending.y = limit(pending.y + movement.y * this.#fitScrollScale * this.verticalScrollSpeed, -maxWheelBatch, maxWheelBatch);
    const delay = 24 - (performance.now() - this.#lastScrollAt);
    if (delay <= 0) this.#flushScroll();
    else if (this.#scrollTimer === undefined) this.#scrollTimer = window.setTimeout(() => this.#flushScroll(), delay);
  }

  #flushScroll() {
    const pending = this.#pendingScroll;
    this.#discardScroll();
    if (!pending || this.mode !== 'direct') return;
    while ((pending.x || pending.y) && this.#canSend()) {
      const x = limit(pending.x, -maxWheelPacket, maxWheelPacket);
      const y = limit(pending.y, -maxWheelPacket, maxWheelPacket);
      this.emit('scroll', this.#cursor, { x, y }, pending.at);
      pending.x -= x;
      pending.y -= y;
      this.#lastScrollAt = performance.now();
    }
  }

  #discardScroll() {
    clearTimeout(this.#scrollTimer);
    this.#scrollTimer = undefined;
    this.#pendingScroll = undefined;
  }

  finishWheel(): void {
    this.#flushScroll();
    this.#lastScrollAt = -Infinity;
  }

  cancelWheel(): void {
    this.#discardScroll();
    this.#lastScrollAt = -Infinity;
  }

  button(action: MouseAction): void {
    if (this.mode === 'direct' && this.#canSend() && (action !== 'hold' || this.#drag)) {
      this.emit(action, this.#cursor);
    }
  }

  #up = (event: PointerEvent) => {
    if (!this.#pointers.has(event.pointerId)) return;
    if (this.#singleGesture === 'drag' && !this.#twoFingers && this.#drag && this.#last &&
        (event.clientX !== this.#last.x || event.clientY !== this.#last.y)) this.#move(event);
    this.#pointers.delete(event.pointerId);
    clearTimeout(this.#holdTimer);
    const at = { x: event.clientX, y: event.clientY };
    if (!this.#twoFingers && this.#canSend()) {
      if (this.#singleGesture === 'aim') {
        const visible = this.surface.getBoundingClientRect();
        if (at.x >= visible.left && at.x <= visible.right && at.y >= visible.top && at.y <= visible.bottom) {
          const point = this.#point(at);
          if (point) this.#moveCursor(point);
        }
      } else if (this.#singleGesture === 'trackpad' && !this.#moved && !this.#held &&
          !this.#drag && this.#start && distance(this.#start, at) < 7) {
        this.beforeTap();
        this.emit('click', this.#cursor);
      }
    }
    if (!this.#pointers.size) this.#pinch = undefined;
  };

  doubleClick(): void {
    if (this.mode === 'trackpad' && !this.#drag && this.#canSend()) {
      this.beforeTap();
      this.emit('double', this.#cursor);
    }
  }

  get dragging(): boolean { return this.#drag; }

  setDrag(dragging: boolean): void {
    if (dragging === this.#drag) return;
    if (dragging && !this.#canSend()) return;
    this.finishWheel();
    if (dragging && this.mode === 'direct') {
      if (!this.#twoFingers && this.#pointers.size === 1 && this.#last) {
        this.#singleGesture = 'drag';
        this.#start = this.#last;
        this.#moved = false;
      }
    }
    this.#drag = dragging;
    if (!dragging || this.#canSend()) this.emit(dragging ? 'down' : 'up', this.#cursor);
    this.dragChanged(dragging);
  }

  interruptInput(): void {
    this.cancel(true);
  }

  cancel(interrupted = false): void {
    const interruptedDrag = interrupted && this.#drag && this.mode === 'direct';
    this.cancelWheel();
    clearTimeout(this.#holdTimer);
    this.#start = this.#last = undefined;
    this.#singleGesture = undefined;
    if (!interrupted || !this.#twoFingers) this.#pointers.clear();
    this.#pinch = undefined;
    this.onCancel?.(interruptedDrag);
    this.setDrag(false);
  }
}
