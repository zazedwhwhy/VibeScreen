type Press = { id: number; epoch: number; at: number; x: number; y: number; simple: boolean };

export class LeftHold {
  private serial = 0;
  current?: Press;
  private previous?: Press;

  begin(epoch: number, x: number, y: number, now: number, latched: boolean) {
    const last = this.previous;
    const gap = last ? Math.round(now - last.at) : 0;
    const repeated = !latched && last && last.epoch === epoch && last.x === x && last.y === y && gap > 0 && gap <= 5000;
    this.previous = undefined;
    this.serial = this.serial % 0xffffffff + 1;
    this.current = { id: this.serial, epoch, at: now, x, y, simple: !latched && !repeated };
    return { holdId: this.serial, repeatAfterMs: repeated ? gap : undefined };
  }

  end(now: number) {
    const press = this.current;
    this.current = undefined;
    this.previous = press?.simple && now - press.at <= 5000 ? press : undefined;
    return press;
  }

  interruptClickSequence() {
    this.previous = undefined;
    if (this.current) this.current.simple = false;
  }
}
