import type { Viewport } from './viewport.ts';

type Key = 'lock' | 'left' | 'right' | 'wheel';
type Contact = { id: number; x: number; y: number; startX: number; startY: number; settled?: boolean; firstMotion?: number; axis?: 'x' | 'y' };
type Mouse = Pick<Viewport, 'dragging' | 'setDrag' | 'button' | 'wheel' | 'startWheel' | 'finishWheel' | 'cancelWheel' | 'interruptInput'>;

export class MouseDock {
  private contacts = new Map<Key, Contact>();
  private latched = false;
  get locked() { return this.latched; }

  constructor(private keys: Record<Key, HTMLButtonElement>, private mouse: Mouse) {
    for (const key of Object.keys(keys) as Key[]) {
      const button = keys[key];
      button.addEventListener('contextmenu', event => event.preventDefault());
      button.addEventListener('pointerdown', event => {
        if (button.disabled || event.button !== 0 || this.contacts.has(key)) return;
        event.preventDefault();
        button.setPointerCapture(event.pointerId);
        this.contacts.set(key, { id: event.pointerId, x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY });
        if (key === 'wheel') this.mouse.startWheel();
        if (key === 'left') this.syncLeft();
      });
      button.addEventListener('pointermove', event => {
        if (key === 'wheel') this.roll(event);
      });
      button.addEventListener('pointerup', event => {
        const contact = this.contacts.get(key);
        if (contact?.id !== event.pointerId) return;
        if (key === 'wheel') this.roll(event);
        this.contacts.delete(key);
        if (key === 'left') this.syncLeft();
        else if (key === 'wheel' && contact.axis) this.mouse.finishWheel();
        else this.activate(key);
      });
      const cancel = (event: PointerEvent) => {
        if (this.contacts.get(key)?.id !== event.pointerId) return;
        this.contacts.delete(key);
        if (key === 'wheel') this.mouse.cancelWheel();
        if (key === 'left' && !this.latched) this.mouse.interruptInput();
      };
      button.addEventListener('pointercancel', cancel);
      button.addEventListener('lostpointercapture', cancel);
      button.addEventListener('click', event => {
        if (event.detail === 0 && !button.disabled) this.activate(key);
      });
    }
  }

  private roll(event: PointerEvent) {
    const finger = this.contacts.get('wheel');
    if (!finger || finger.id !== event.pointerId) return;
    if (finger.firstMotion === undefined && (event.clientX !== finger.startX || event.clientY !== finger.startY)) finger.firstMotion = event.timeStamp;
    if (!finger.settled) {
      const x = Math.abs(event.clientX - finger.startX);
      const y = Math.abs(event.clientY - finger.startY);
      if (!finger.axis && Math.max(x, y) < 5) return;
      if (!finger.axis) finger.axis = x > y ? 'x' : 'y';
      else if (x > y * 1.5) finger.axis = 'x';
      else if (y > x * 1.5) finger.axis = 'y';
      finger.settled = Math.max(x, y) >= 24;
    }
    const dx = finger.axis === 'x' ? event.clientX - finger.x : 0;
    const dy = finger.axis === 'y' ? event.clientY - finger.y : 0;
    finger.x += dx;
    finger.y += dy;
    if (dx || dy) {
      this.mouse.wheel({ x: dx, y: dy }, finger.firstMotion ?? event.timeStamp);
      finger.firstMotion = undefined;
    }
  }

  private activate(key: Key) {
    switch (key) {
      case 'lock':
        this.latched = !this.latched;
        this.syncLeft();
        break;
      case 'left':
        if (!this.mouse.dragging) {
          this.mouse.setDrag(true);
          this.mouse.setDrag(false);
        }
        break;
      case 'right': this.mouse.button('right'); break;
      case 'wheel': this.mouse.button('middle'); break;
    }
  }

  private syncLeft() {
    this.mouse.setDrag(this.latched || this.contacts.has('left'));
    if (!this.mouse.dragging) this.latched = false;
    this.keys.lock.setAttribute('aria-pressed', String(this.latched));
  }

  resetContacts() {
    this.contacts.clear();
    this.latched = false;
    this.keys.lock.setAttribute('aria-pressed', 'false');
    this.mouse.cancelWheel();
  }
}
