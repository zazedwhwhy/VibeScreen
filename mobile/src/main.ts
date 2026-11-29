import './style.css';
import { InputLease, leaseLifetimeMs } from './lease.ts';
import { asError, getPublicSignal, NewInvitationRequired, openSession, pairDevice, reconnectDelay } from './session.ts';
import { createDeviceKey, forgetPairing, parseInvite, readPairing, savePairing } from './trust.ts';
import { Viewport } from './viewport.ts';
import { MouseDock } from './mouse-dock.ts';
import { LeftHold } from './left-hold.ts';
import { readWindow, windowGroup, type WindowItem } from './windows.ts';
import { watchConnection } from './connection-stats.ts';
import { ScrollResponse } from './scroll-response.ts';
import type { Invitation, Pairing } from './trust.ts';
import type { Target } from './viewport.ts';

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => element<HTMLButtonElement>(id);
const input = (id: string) => element<HTMLInputElement>(id);
const dialog = (id: string) => element<HTMLDialogElement>(id);
const set = (id: string, text: string) => { element(id).textContent = text; };
const show = (id: string, visible: boolean) => { element(id).hidden = !visible; };
type Recent = Pick<WindowItem, 'id' | 'app'>;
type Command = Record<string, unknown> & { type: string };
type Phase = 'loading' | 'idle' | 'pairing' | 'connecting' | 'choosing' | 'waiting' | 'active' | 'paused' | 'offline' | 'blocked';
const phases: Record<Phase, string> = {
  loading: '正在读取配对', idle: '等待连接', pairing: '正在配对', connecting: '正在连接', choosing: '已连接 · 选择窗口',
  waiting: '等待新画面', active: '画面已就绪', paused: '输入已暂停', offline: '主机暂不可达', blocked: '连接已停止',
};

const video = element<HTMLVideoElement>('video');
const shell = element('shell');
const windowsDialog = dialog('windows-dialog');
const settingsDialog = dialog('settings-dialog');
const keyboard = input('keyboard-input');
const verification = element<HTMLDetailsElement>('pair-verification');
const inviteReady = '点「发送配对请求」，然后在电脑上核对校验码。';
let pairing: Pairing | undefined;
let invitation: Invitation | undefined;
let phase: Phase = 'loading';
let detail = '正在准备配对。';
let controller: AbortController | undefined;
let send: ((command: Command) => boolean) | undefined;
let intentionalEnd = false;
let reconnectBlocked = false;
let reconnectTimer: number | undefined;
let frameTimer: number | undefined;
let retries = 0;
let windows: WindowItem[] = [];
const windowNumbers = new Map<string, number>();
type MouseTarget = Target & { mouseControls: boolean; videoRecovery: boolean; pacedScroll: boolean };
let target: MouseTarget | undefined;
let requestedTarget: string | undefined;
let frameReady = false;
const inputLease = new InputLease();
let leaseTimer: number | undefined;
let preview = false;
let paused = false;
let pausedTarget: Pick<Target, 'id' | 'epoch'> | undefined;
let foregroundWindow: WindowItem | undefined;
let firstList = true;
let wantedGroup: 'codex' | 'browser' | undefined;
let wakeLock: WakeLockSentinel | undefined;
let wakeRequest = false;
let composing = false;
let clipboardValue: string | undefined;
let clipboardSequence = 0;
let copyTimer: number | undefined;
let pendingCopy: { deliver: (text: string) => void; fail: () => void; result: Promise<void> } | undefined;
let pendingSignalConfig: Promise<string | undefined> | undefined;

function signalEndpoint(): Promise<string | undefined> {
  pendingSignalConfig ??= getPublicSignal().finally(() => { pendingSignalConfig = undefined; });
  return pendingSignalConfig;
}

const motionCanvas = document.createElement('canvas');
motionCanvas.width = motionCanvas.height = 24;
const motionContext = motionCanvas.getContext('2d', { willReadFrequently: true });
let scrollNoticeTimer: number | undefined;
const scrollResponse = new ScrollResponse((point, target) => {
  const w = video.videoWidth, h = video.videoHeight * (1 - target.markerRows / target.frameHeight);
  if (!motionContext || video.readyState < 2 || !w || h < 1) return;
  // Sample only the content near the touch, excluding the changing frame marker.
  const left = Math.max(0, Math.min(.7, point.x - .15)) * w;
  const top = Math.max(0, Math.min(.7, point.y - .15)) * h;
  try {
    motionContext.drawImage(video, left, top, w * .3, h * .3, 0, 0, 24, 24);
    return motionContext.getImageData(0, 0, 24, 24).data;
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return;
  }
}, (ms, sample) => {
  clearTimeout(scrollNoticeTimer);
  if (ms !== undefined && sample && target?.videoRecovery && target.epoch === sample.epoch) {
    send?.({ type: 'input', action: 'scroll-result', ...sample, responseMs: ms });
  }
  show('scroll-latency', ms !== undefined);
  if (ms !== undefined) set('scroll-latency', ` · 滚动响应约 ${ms} ms`);
}, () => {
  clearTimeout(scrollNoticeTimer);
  scrollNoticeTimer = window.setTimeout(() => {
    show('scroll-latency', true);
    set('scroll-latency', ' · 等待滚动画面');
  }, 250);
});

const leftHold = new LeftHold();
let holdTimer: number | undefined;
let interruptedDrag = false;
const releaseNotice = '上次拖动已松开。';
const viewport = new Viewport(
  element('screen'), element('crop'), video, element('cursor'), canInput,
  (action, point, delta, scrollAt) => {
    if (action === 'up' && leftHold.current) {
      clearInterval(holdTimer);
      const now = performance.now();
      const press = leftHold.end(now)!;
      const heldForMs = press.simple ? Math.max(1, Math.round(now - press.at)) : undefined;
      const lease = heldForMs !== undefined && canInput() ? inputLease.get(now) : undefined;
      if (lease !== undefined) armClipboard();
      send?.({ type: 'input', epoch: press.epoch, action: 'release', holdId: press.id, heldForMs, lease });
      return;
    }
    const lease = inputLease.get(performance.now());
    if (target && (action === 'up' ? viewport.frameFresh : canInput())) {
      if (lease !== undefined) {
        let probe: number | undefined;
        if (action === 'scroll') {
          const now = performance.now();
          const at = scrollAt !== undefined && scrollAt >= 0 && scrollAt <= now ? scrollAt : now;
          probe = scrollResponse.begin(point, target, at, target.pacedScroll);
          if (target.pacedScroll) {
            if (probe === undefined || !delta) return;
            delta = { x: Math.sign(delta.x) * 120, y: Math.sign(delta.y) * 120 };
          }
        }
        let hold = leftHold.current ? { holdId: leftHold.current.id } : undefined;
        if (viewport.mode === 'direct' && action === 'down') {
          hold = leftHold.begin(target.epoch, point.x, point.y, performance.now(), dock.locked);
          clearInterval(holdTimer);
          holdTimer = window.setInterval(() => viewport.button('hold'), 400);
        } else if (action !== 'hold') leftHold.interruptClickSequence();
        send?.({ type: 'input', epoch: target.epoch, lease, action, ...point, dx: delta?.x, dy: delta?.y, button: 'left', probe, ...hold });
      }
    }
  },
  (dragging) => {
    button('mouse-left').setAttribute('aria-pressed', String(dragging));
    button('drag-button').setAttribute('aria-pressed', String(dragging));
    set('drag-button', dragging ? '松开左键' : '按住左键');
  },
  armClipboard,
  scrollResponse,
  (interrupted) => {
    dock.resetContacts();
    leftHold.interruptClickSequence();
    if (interrupted) {
      interruptedDrag = true;
      message(releaseNotice);
    }
  },
);
const dock: MouseDock = new MouseDock({
  lock: button('mouse-lock'), left: button('mouse-left'), right: button('mouse-right'), wheel: button('mouse-wheel'),
}, viewport);

function canInput(): boolean {
  return Boolean(send && target && (viewport.mode === 'trackpad' || target.mouseControls) && frameReady && viewport.frameFresh && inputLease.get(performance.now()) !== undefined && !paused && !preview && !viewport.locked && !document.hidden);
}

function setPhase(next: Phase, message: string) {
  phase = next;
  detail = message;
  render();
  void refreshWakeLock();
}

function render() {
  const paired = Boolean(pairing);
  const connected = Boolean(send);
  const displayedWindow = windows.find((candidate) => candidate.id === (pausedTarget?.id ?? requestedTarget ?? target?.id));
  const app = displayedWindow?.app;
  const browser = app === 'chrome' || app === 'edge';
  const usable = canInput();
  const pairingNow = phase === 'pairing';
  show('landing', !connected);
  show('console', connected);
  show('pair-form', Boolean(invitation && !controller));
  show('pair-verification', pairingNow && Boolean(element('pair-code').textContent));
  show('pair-link-button', !controller && phase !== 'loading');
  set('pair-link-button', invitation ? '更换配对链接' : '粘贴配对链接');
  show('install-help', !paired && !controller && !window.matchMedia('(display-mode: standalone)').matches);
  show('connect-button', paired && !invitation && !controller);
  show('cancel-button', Boolean(!connected && (controller || invitation || phase === 'offline')));
  show('forget-button', paired || Boolean(invitation));
  set('landing-heading', invitation ? '配对这台手机' : '连接你的电脑');
  set('landing-status', paired && phase === 'idle' ? `已配对 · ${pairing?.name}` : phases[phase]);
  set('landing-message', detail);
  let sessionStatus = phases[phase];
  if (frameReady && !paused) {
    if (preview) sessionStatus = '正在预览';
    else if (viewport.locked) sessionStatus = '画面已就绪 · 触控已锁定';
    else if (viewport.mode === 'direct' && !target?.mouseControls) sessionStatus = '请更新电脑端以使用鼠标底栏';
    else if (!usable) sessionStatus = '画面已就绪 · 等待输入许可';
  }
  set('session-status', sessionStatus);
  const inputStatus = preview ? '预览中' : viewport.locked ? '触控已锁定' :
    viewport.mode === 'direct' && !target?.mouseControls ? '请更新电脑端' : '等待电脑确认画面';
  show('input-status', frameReady && !paused && !usable);
  set('input-status', ' · ' + inputStatus);
  set('window-title', displayedWindow?.title || '电脑窗口');
  set('screen-message', detail || '正在等待画面。');
  show('screen-cover', !frameReady || paused);
  element('screen').classList.toggle('has-frame', frameReady && !paused);
  show('resume-button', paused || preview);
  button('resume-button').disabled = (paused && (!pausedTarget || viewport.locked)) || (preview && !frameReady && !paused);
  set('resume-button', paused ? '恢复窗口' : '控制这个窗口');
  show('foreground-button', paused && Boolean(foregroundWindow));
  if (paused && foregroundWindow) set('foreground-button', `预览前台窗口 · ${foregroundWindow.title || foregroundWindow.name}`);
  show('back-button', browser);
  show('refresh-button', browser);
  set('switch-button', app === 'codex' ? '切到浏览器' : '返回 Codex');
  set('unlock-button', viewport.locked ? '解锁触控' : '锁定触控');
  button('unlock-button').setAttribute('aria-pressed', String(viewport.locked));
  show('drag-button', viewport.mode === 'trackpad');
  show('double-button', viewport.mode === 'trackpad');
  show('mouse-dock', viewport.mode === 'direct' && Boolean(target));
  for (const id of ['mouse-lock', 'mouse-left', 'mouse-right', 'mouse-wheel']) button(id).disabled = !usable;
  for (const id of ['keyboard-button', 'copy-button', 'paste-button', 'back-button', 'refresh-button', 'drag-button', 'double-button', 'send-text', 'key-backspace', 'key-escape', 'key-enter']) {
    button(id).disabled = !usable;
  }
  button('fit-button').disabled = !frameReady || paused;
  if (!usable && document.activeElement === keyboard) keyboard.blur();
  if (!usable) show('keyboard', false);
  show('clipboard-retry', Boolean(clipboardValue !== undefined && !document.hidden && connected && target && frameReady && !paused && !preview));
}

function message(value: string) {
  set('command-message', value);
  show('command-message', Boolean(value));
}

function readSetting(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeSetting(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { set('settings-status', '浏览器未保存本次设置。'); }
}

const recentKey = () => `vibescreen-targets:${pairing?.host}`;

function recentTargets(): { last?: Recent; codex?: Recent; browser?: Recent } {
  const record = readSetting(recentKey());
  if (!record) return {};
  try { return JSON.parse(record) ?? {}; } catch { return {}; }
}

function rememberTarget(id: string) {
  const window = windows.find((candidate) => candidate.id === id);
  if (!window) return;
  const { app } = window;
  const recent = { id, app };
  const group = windowGroup(app);
  const history = recentTargets();
  if (group !== 'other') history[group] = recent;
  writeSetting(recentKey(), JSON.stringify({ ...history, last: recent }));
}

function clearClipboard() {
  clipboardSequence++;
  clearTimeout(copyTimer);
  clipboardValue = undefined;
  pendingCopy?.fail();
  pendingCopy = undefined;
}

function revokeLease(reset = false) {
  clearTimeout(leaseTimer);
  inputLease.revoke(reset);
}

function receiveLease(data: Command) {
  if (!target || data.epoch !== target.epoch || !frameReady || !viewport.frameFresh || paused || document.hidden) return;
  const now = performance.now();
  const hadLease = inputLease.get(now) !== undefined;
  if (!inputLease.accept(data.lease, now)) return;
  if (!hadLease) viewport.interruptInput();
  clearTimeout(leaseTimer);
  leaseTimer = window.setTimeout(() => {
    if (inputLease.get(performance.now()) !== undefined) return;
    viewport.interruptInput();
    revokeLease();
    clearClipboard();
    render();
  }, leaseLifetimeMs + 1);
  if (!hadLease) render();
}

function closeSession() {
  if (leftHold.current || element('command-message').textContent === releaseNotice) interruptedDrag = true;
  exitFullscreen();
  viewport.reset();
  revokeLease(true);
  send = undefined;
  controller?.abort();
  controller = undefined;
  windows = [];
  foregroundWindow = undefined;
  windowNumbers.clear();
  target = undefined;
  requestedTarget = undefined;
  pausedTarget = undefined;
  frameReady = paused = preview = false;
  video.srcObject = null;
  set('route-label', '');
  set('network-latency', '网络往返 · 待测');
  firstList = true;
  wantedGroup = undefined;
  clearClipboard();
  clearTimeout(frameTimer);
  windowsDialog.close();
  keyboard.value = '';
  message('');
  void refreshWakeLock();
}

function setFullscreenLayout(enabled: boolean) {
  if (shell.classList.contains('fullscreen-layout') === enabled) return;
  shell.classList.toggle('fullscreen-layout', enabled);
  viewport.setFullscreen(enabled);
  show('fullscreen-actions', enabled);
  show('fullscreen-windows-button', enabled);
  set('fullscreen-view-button', '看全');
  setFullscreenTools(enabled && (paused || preview));
}

function setFullscreenTools(open: boolean) {
  const fullscreen = shell.classList.contains('fullscreen-layout');
  if (fullscreen && !open && document.activeElement === keyboard) keyboard.blur();
  show('console-tools', !fullscreen || open);
  button('fullscreen-tools-button').setAttribute('aria-expanded', String(open));
}

function exitFullscreen() {
  setFullscreenLayout(false);
  if (document.fullscreenElement === shell) {
    void document.exitFullscreen().catch(() => {
      if (send && document.fullscreenElement === shell) setFullscreenLayout(true);
    });
  }
}

function endByUser() {
  intentionalEnd = true;
  clearTimeout(reconnectTimer);
  closeSession();
  set('pair-code', '');
  setPhase('idle', invitation ? inviteReady : pairing ? '准备好后，连接这台电脑。' : '扫描电脑上的二维码，或粘贴配对链接。');
}

function cancelConnection() {
  if (invitation) {
    invitation = undefined;
    history.replaceState(null, '', location.pathname + location.search);
  }
  endByUser();
}

function disconnected(attempt: AbortController, error: Error) {
  if (controller !== attempt) return;
  closeSession();
  const delay = reconnectDelay(error, retries);
  reconnectBlocked = delay === undefined;
  if (delay !== undefined && !intentionalEnd && !document.hidden) {
    retries++;
    setPhase('offline', `${error.message} ${delay / 1000} 秒后自动重连。`);
    reconnectTimer = window.setTimeout(trySession, delay);
  } else {
    setPhase(reconnectBlocked ? 'blocked' : 'offline', error.message);
  }
}

function trySession(): void {
  if (!pairing || invitation || controller || intentionalEnd || document.hidden || dialog('pair-dialog').open || reconnectBlocked) return;
  clearTimeout(reconnectTimer);
  const attempt = new AbortController();
  controller = attempt;
  setPhase('connecting', '正在联系电脑并协商实时画面。');
  void openSession(pairing, attempt.signal, signalEndpoint, {
    relayConnecting: () => {
      if (controller === attempt) setPhase('connecting', '正在连接 TURN 中继。');
    },
    fallback: () => {
      if (controller === attempt) setPhase('connecting', '局域网连接未建立，正在尝试公网信令。');
    },
    stream: (stream) => {
      if (controller !== attempt) return;
      video.srcObject = stream;
      void video.play().catch(() => {
        if (controller === attempt) message('浏览器暂停了播放。轻触画面区域后重试。');
      });
    },
    open: (publish, route, peer) => {
      if (controller !== attempt) return;
      send = publish;
      retries = 0;
      const signalingRoute = route === 'lan' || route === 'local' ? '局域网信令' : route === 'public' ? '公网信令' : '';
      set('route-label', signalingRoute);
      setPhase('choosing', '正在读取电脑窗口。');
      updateQuality();
      watchConnection(peer, attempt.signal, ({ route, rttMs, phoneRelayProtocol }) => {
        set('route-label', [signalingRoute, route, phoneRelayProtocol && '手机 ' + phoneRelayProtocol].filter(Boolean).join(' · '));
        set('network-latency', rttMs === undefined ? '网络往返 · 暂无数据' : `网络往返 ${rttMs} ms`);
      });
    },
    message: (data) => { if (controller === attempt) receiveCommand(data); },
    close: (error) => disconnected(attempt, error),
  }).catch((error: unknown) => disconnected(attempt, asError(error)));
}

function readWindows(value: unknown): WindowItem[] {
  if (!Array.isArray(value)) throw new Error('电脑返回了无效的窗口列表。');
  return value.map((item) => {
    const window = readWindow(item);
    if (!window) throw new Error('电脑返回了无法识别的窗口。');
    return window;
  });
}

function readTarget(data: Command): MouseTarget {
  const { id, epoch, width, height, frameWidth, frameHeight, markerRows } = data;
  if (typeof id !== 'string' || typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1 || epoch > 0xffffffff ||
    typeof width !== 'number' || typeof height !== 'number' || typeof frameWidth !== 'number' || typeof frameHeight !== 'number' ||
    typeof markerRows !== 'number' || ![width, height, frameWidth, frameHeight, markerRows].every((dimension) => Number.isInteger(dimension) && dimension > 0) ||
    markerRows >= frameHeight || frameWidth < 72) {
    throw new Error('电脑没有提供可核对的画面尺寸和窗口标记，请更新电脑程序。');
  }
  return { id, epoch, width, height, frameWidth, frameHeight, markerRows, mouseControls: data.mouseControls === true, videoRecovery: data.videoRecovery === true, pacedScroll: data.pacedScroll === true };
}

function openWindows(group?: 'codex' | 'browser') {
  if (!send) return;
  viewport.cancel();
  wantedGroup = group;
  if (!group) drawWindows();
  send({ type: 'list' });
}

function selectWindow(id: string, mode: 'control' | 'preview' | 'foreground' = 'control') {
  viewport.cancel();
  viewport.stopFrames();
  revokeLease(true);
  clearClipboard();
  keyboard.value = '';
  windowsDialog.close();
  requestedTarget = id;
  frameReady = paused = false;
  pausedTarget = undefined;
  preview = mode !== 'control';
  setPhase('waiting', '正在切换窗口，等待该窗口的实时画面。');
  if (!send?.({ type: 'select', id, foregroundOnly: mode === 'foreground' })) return;
  watchTargetTimeout();
}

function watchTargetTimeout() {
  clearTimeout(frameTimer);
  frameTimer = window.setTimeout(() => {
    if (!frameReady && send) {
      message(target && !requestedTarget
        ? '正在等待这个窗口的新画面，确认后会自动恢复操作。'
        : '未收到可核对的新画面。请确认电脑窗口仍开启，或另选窗口。');
    }
  }, 7000);
}

function drawWindows(note = '') {
  const list = element('window-list');
  list.replaceChildren();
  if (!windows.length || note) {
    const empty = document.createElement('p');
    empty.className = 'small';
    empty.textContent = note || '当前没有可用窗口。可在电脑上打开应用。';
    list.append(empty);
  }
  for (const item of windows) {
    const index = windowNumbers.get(item.id) ?? windowNumbers.size + 1;
    windowNumbers.set(item.id, index);
    const row = document.createElement('div');
    row.className = 'window-item';
    const title = document.createElement('strong');
    title.textContent = item.title || `${item.name} 窗口`;
    const meta = document.createElement('small');
    const recent = recentTargets().last;
    meta.textContent = `${item.name} · 窗口 ${index}${recent?.id === item.id && recent?.app === item.app ? ' · 上次使用' : ''}`;
    const actions = document.createElement('div');
    actions.className = 'action-row';
    for (const [caption, mode] of [['预览', 'preview'], ['控制', 'control']] as const) {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = mode === 'preview' ? 'ghost' : 'secondary';
      option.textContent = caption;
      option.setAttribute('aria-label', `${caption} ${title.textContent}，窗口 ${index}`);
      option.addEventListener('click', () => selectWindow(item.id, mode));
      actions.append(option);
    }
    row.append(title, meta, actions);
    list.append(row);
  }
  if (!windowsDialog.open) windowsDialog.showModal();
}

function onWindows() {
  const group = wantedGroup;
  const initial = firstList;
  firstList = false;
  wantedGroup = undefined;
  if (!group && !initial) {
    if (windowsDialog.open) drawWindows();
    render();
    return;
  }
  const recent = recentTargets()[group || 'last'];
  const previous = recent && windows.find((item) => item.id === recent.id && item.app === recent.app && (!group || windowGroup(item.app) === group));
  if (previous) { selectWindow(previous.id); return; }
  const options = windows.filter((item) => windowGroup(item.app) === (group ?? 'codex'));
  if (options.length === 1 && (!recent || group)) { selectWindow(options[0].id); return; }
  drawWindows(initial && recent ? '上次使用的窗口已关闭或无法确认。请选择当前窗口。' : '');
}

function onTarget(next: MouseTarget) {
  if (requestedTarget && next.id !== requestedTarget) return;
  viewport.cancel();
  revokeLease(true);
  requestedTarget = undefined;
  clearClipboard();
  keyboard.value = '';
  target = next;
  frameReady = paused = false;
  pausedTarget = undefined;
  setPhase('waiting', '正在核对该窗口的新画面。');
  watchTargetTimeout();
  viewport.show(next, (frame) => {
    if (target !== next || paused) return;
    const wasReady = frameReady;
    frameReady = frame !== undefined && Boolean(send?.({ type: 'input', epoch: next.epoch, action: 'frame', frame }));
    if (frameReady && next.videoRecovery && !preview && !viewport.locked && !document.hidden &&
        inputLease.needsVideoRecovery(performance.now())) {
      send?.({ type: 'input', epoch: next.epoch, action: 'refresh-video' });
    }
    if (wasReady === frameReady) return;
    clearTimeout(frameTimer);
    if (frameReady) {
      if (!preview) rememberTarget(next.id);
      message(interruptedDrag ? releaseNotice : '');
      interruptedDrag = false;
      setPhase('active', '');
    } else {
      revokeLease();
      clearClipboard();
      setPhase('waiting', '画面暂未更新，输入已暂停。');
      watchTargetTimeout();
    }
  }, next.videoRecovery ? reason => {
    if (target === next && !paused && !document.hidden && !requestedTarget) {
      send?.({ type: 'input', epoch: next.epoch, action: 'refresh-video', reason });
    }
  } : undefined);
}

function receiveCommand(data: Command) {
  switch (data.type) {
    case 'hold-ended':
      if (leftHold.current && data.epoch === leftHold.current.epoch && data.holdId === leftHold.current.id) {
        viewport.cancel();
        message(releaseNotice);
      }
      break;
    case 'scroll-frame': scrollResponse.receipt(data.epoch, data.probe, data.frame); break;
    case 'windows': windows = readWindows(data.windows); onWindows(); break;
    case 'target': onTarget(readTarget(data)); break;
    case 'foreground':
      if (paused && pausedTarget && data.id === pausedTarget.id && data.epoch === pausedTarget.epoch) {
        foregroundWindow = readWindow(data.window);
        if (data.window && !foregroundWindow) message('无法识别前台窗口，请从「窗口」列表选择。');
        render();
      }
      break;
    case 'lease': receiveLease(data); break;
    case 'clipboard':
      if (typeof data.text === 'string' && data.text.length > 0 && canInput()) {
        void receiveClipboard(data.text);
      }
      break;
    case 'paused':
      if (requestedTarget && typeof data.id === 'string' && data.id !== requestedTarget) return;
      viewport.cancel(true);
      viewport.stopFrames();
      revokeLease(true);
      clearClipboard();
      frameReady = false;
      paused = true;
      foregroundWindow = undefined;
      pausedTarget = typeof data.id === 'string' && data.id && typeof data.epoch === 'number' &&
        Number.isInteger(data.epoch) && data.epoch >= 0 && data.epoch <= 0xffffffff ? { id: data.id, epoch: data.epoch } : undefined;
      keyboard.value = '';
      clearTimeout(frameTimer);
      setPhase('paused', typeof data.message === 'string' ? data.message : '电脑暂停了本次输入。');
      if (shell.classList.contains('fullscreen-layout')) setFullscreenTools(true);
      break;
    case 'error':
      if (requestedTarget) {
        requestedTarget = undefined;
        setPhase('choosing', '请选择当前可用窗口。');
      }
      message(typeof data.message === 'string' ? data.message : '电脑无法完成此操作。');
      break;
  }
}

async function beginPair(): Promise<void> {
  const invite = invitation;
  const name = input('pair-name').value.trim();
  if (!invite || !name || controller) return;
  const attempt = new AbortController();
  controller = attempt;
  verification.open = false;
  set('pair-code', '');
  setPhase('pairing', '正在联系电脑。');
  try {
    const device = await createDeviceKey();
    const identity = { ...device, host: invite.host, name };
    await pairDevice(identity, invite, attempt.signal, signalEndpoint, (code, queued) => {
      if (controller !== attempt) return;
      verification.open = queued;
      set('pair-code', code.toUpperCase());
      setPhase('pairing', queued ? '电脑已收到请求。请核对两端校验码，然后在电脑上点「校验一致，允许」。'
        : '请查看 Windows 控制台。看到这台手机的请求后，点「查看手机校验码」核对。');
    });
    if (controller !== attempt) return;
    invitation = undefined;
    history.replaceState(null, '', location.pathname + location.search);
    try {
      await savePairing(identity);
    } catch (cause) {
      throw new Error(`电脑已批准，但手机未能保存配对。请在电脑上生成新邀请再试。${asError(cause).message}`, { cause });
    }
    pairing = identity;
    if (controller !== attempt) { render(); return; }
    controller = undefined;
    set('pair-code', '');
    intentionalEnd = false;
    reconnectBlocked = false;
    trySession();
  } catch (error) {
    if (controller !== attempt) return;
    controller = undefined;
    set('pair-code', '');
    if (error instanceof NewInvitationRequired) {
      invitation = undefined;
      history.replaceState(null, '', location.pathname + location.search);
    }
    setPhase('idle', asError(error).message);
  }
}

function sendInput(action: string, fields: Record<string, unknown> = {}): boolean {
  const lease = inputLease.get(performance.now());
  return Boolean(target && lease !== undefined && canInput() && send?.({ type: 'input', epoch: target.epoch, lease, action, ...fields }));
}

function sendText() {
  const text = keyboard.value;
  if (!text || composing) return;
  if (new TextEncoder().encode(text).length > 16 * 1024) { message('文字超过 16 KiB，请分段发送。'); return; }
  if (sendInput('text', { text })) keyboard.value = '';
}

function armClipboard() {
  pendingCopy?.fail();
  pendingCopy = undefined;
  if (typeof ClipboardItem === 'function' && navigator.clipboard?.write) {
    let deliver!: (text: string) => void;
    let fail!: () => void;
    let timer: number;
    const payload = new Promise<Blob>((resolve, reject) => {
      deliver = (text) => { clearTimeout(timer); resolve(new Blob([text], { type: 'text/plain' })); };
      fail = () => { clearTimeout(timer); reject(new Error('没有收到可复制的文字。')); };
      timer = window.setTimeout(fail, 2400);
    });
    void payload.catch(() => {});
    try {
      const result = navigator.clipboard.write([new ClipboardItem({ 'text/plain': payload })]);
      void result.catch(() => {});
      pendingCopy = { deliver, fail, result };
    } catch {
      fail();
    }
  }
}

function requestCopy() {
  if (!canInput()) return;
  clearClipboard();
  render();
  armClipboard();
  if (!sendInput('copy')) { clearClipboard(); return; }
  message('正在等待电脑复制文字。');
  copyTimer = window.setTimeout(() => message('未收到新的纯文本。请在电脑窗口中选中文字后重试。'), 2500);
}

async function receiveClipboard(text: string) {
  clearTimeout(copyTimer);
  if (new TextEncoder().encode(text).length > 60 * 1024) { message('电脑剪贴板文字超过 60 KiB。'); return; }
  const sequence = ++clipboardSequence;
  const pending = pendingCopy;
  pendingCopy = undefined;
  if (pending) pending.deliver(text);
  try {
    if (pending) {
      try { await pending.result; } catch {
        if (clipboardSequence !== sequence) return;
        await navigator.clipboard.writeText(text);
      }
    } else {
      await navigator.clipboard.writeText(text);
    }
    if (clipboardSequence !== sequence) return;
    clipboardValue = undefined;
    message('已复制到手机剪贴板。');
  } catch {
    if (clipboardSequence !== sequence) return;
    clipboardValue = text;
    message('已收到电脑复制的文字。轻点「复制到手机」写入系统剪贴板。');
  }
  render();
}

async function retryClipboard() {
  const text = clipboardValue;
  if (text === undefined) return;
  const sequence = ++clipboardSequence;
  try {
    await navigator.clipboard.writeText(text);
    if (clipboardSequence !== sequence) return;
    clipboardValue = undefined;
    message('已复制到手机剪贴板。');
  } catch {
    if (clipboardSequence !== sequence) return;
    message('系统剪贴板写入失败。请检查浏览器权限再试。');
  }
  render();
}

function pasteText(text: string, epoch: number | undefined) {
  if (!text) { message('手机剪贴板没有可粘贴的纯文本。'); return; }
  if (new TextEncoder().encode(text).length > 16 * 1024) { message('手机剪贴板文字超过 16 KiB，请分段粘贴。'); return; }
  if (target?.epoch === epoch && sendInput('paste', { text })) message('已发送粘贴到电脑的请求。');
}

async function requestPaste() {
  const pastedInto = target;
  if (!canInput() || !pastedInto) return;
  try {
    const text = await navigator.clipboard.readText();
    if (target === pastedInto) pasteText(text, pastedInto.epoch);
  } catch {
    if (!canInput() || target !== pastedInto) return;
    show('keyboard', true);
    keyboard.focus();
    message('请在短文字输入框中使用系统的「粘贴」。');
  }
}

async function refreshWakeLock() {
  const enabled = Boolean(send && frameReady && !paused && input('wake-lock').checked && !document.hidden);
  if (!enabled) {
    const oldLock = wakeLock;
    wakeLock = undefined;
    await oldLock?.release().catch(() => undefined);
    return;
  }
  if (!navigator.wakeLock) { set('settings-status', '当前浏览器不支持保持亮屏。'); return; }
  if (wakeLock || wakeRequest) return;
  wakeRequest = true;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    const lock = wakeLock;
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = undefined; }, { once: true });
    set('settings-status', '已请求保持亮屏。');
  } catch {
    set('settings-status', '系统暂未允许保持亮屏。');
  } finally {
    wakeRequest = false;
    if (!input('wake-lock').checked || !send || !frameReady || paused || document.hidden) void refreshWakeLock();
  }
}

function updateQuality() {
  send?.({ type: 'input', epoch: target?.epoch ?? 0, action: 'quality', enabled: input('low-bandwidth').checked });
}

element('pair-form').addEventListener('submit', (event) => { event.preventDefault(); void beginPair(); });
button('pair-link-button').onclick = () => dialog('pair-dialog').showModal();
dialog('pair-dialog').addEventListener('close', () => {
  if (phase === 'offline') trySession();
});
element('pair-link-form').addEventListener('submit', (event) => {
  event.preventDefault();
  try {
    const url = new URL(input('pair-link').value);
    if (url.origin !== location.origin) throw new Error('配对链接必须与当前手机入口使用同一 HTTPS 地址。');
    const invite = parseInvite(url.hash);
    if (!invite) throw new Error('请使用电脑生成的完整配对链接。');
    invitation = invite;
    history.replaceState(null, '', location.pathname + location.search);
    input('pair-link').value = '';
    set('pair-link-error', '');
    dialog('pair-dialog').close();
    setPhase('idle', inviteReady);
  } catch (error) { set('pair-link-error', asError(error).message); }
});
button('settings-button').onclick = () => { viewport.cancel(); settingsDialog.showModal(); };
for (const opener of document.querySelectorAll<HTMLButtonElement>('[data-gesture-guide]')) {
  opener.onclick = () => {
    viewport.cancel();
    dialog('gesture-dialog').showModal();
    element('gesture-body').scrollTop = 0;
  };
}
button('cancel-button').onclick = cancelConnection;
button('end-button').onclick = endByUser;
button('connect-button').onclick = () => {
  retries = 0;
  reconnectBlocked = false;
  intentionalEnd = false;
  trySession();
};
button('window-button').onclick = () => openWindows();
button('fullscreen-windows-button').onclick = () => openWindows();
button('fullscreen-view-button').onclick = () => {
  set('fullscreen-view-button', viewport.toggleFullscreenFit() ? '铺满' : '看全');
};
button('fullscreen-tools-button').onclick = () => setFullscreenTools(element('console-tools').hidden);
button('fullscreen-exit-button').onclick = () => {
  exitFullscreen();
  button('fullscreen-button').focus({ preventScroll: true });
};
button('fullscreen-button').onclick = () => {
  setFullscreenLayout(true);
  button('fullscreen-exit-button').focus({ preventScroll: true });
  if (document.fullscreenEnabled && !document.fullscreenElement) {
    // The layout also works on browsers that limit native fullscreen to video.
    void shell.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  }
};
document.addEventListener('fullscreenchange', (event) => {
  if (event.target !== shell) return;
  if (document.fullscreenElement !== shell) setFullscreenLayout(false);
  else if (!shell.classList.contains('fullscreen-layout')) exitFullscreen();
});
button('window-refresh').onclick = () => send?.({ type: 'list' });
button('switch-button').onclick = () => {
  const selectedId = pausedTarget?.id ?? requestedTarget ?? target?.id;
  openWindows(windows.find(({ id }) => id === selectedId)?.app === 'codex' ? 'browser' : 'codex');
};
button('back-button').onclick = () => sendInput('key', { key: 'Alt+ArrowLeft' });
button('refresh-button').onclick = () => sendInput('key', { key: 'Control+r' });
button('resume-button').onclick = () => {
  if (paused && pausedTarget && !viewport.locked) {
    send?.({ type: 'input', ...pausedTarget, action: 'resume' });
  } else if (!paused && target && preview && frameReady) {
    preview = false;
    rememberTarget(target.id);
    render();
  }
};
button('foreground-button').onclick = () => {
  const candidate = foregroundWindow;
  if (!paused || !candidate) return;
  windows = [candidate, ...windows.filter(({ id }) => id !== candidate.id)];
  selectWindow(candidate.id, 'foreground');
};
button('double-button').onclick = () => viewport.doubleClick();
button('unlock-button').onclick = () => {
  viewport.cancel();
  viewport.locked = !viewport.locked;
  if (viewport.locked) clearClipboard();
  viewport.layout();
  render();
};
button('keyboard-button').onclick = () => {
  const opening = element('keyboard').hidden;
  show('keyboard', opening);
  if (opening) keyboard.focus();
};
button('send-text').onclick = sendText;
button('key-backspace').onclick = () => sendInput('key', { key: 'Backspace' });
button('key-escape').onclick = () => sendInput('key', { key: 'Escape' });
button('key-enter').onclick = () => { if (canInput()) { armClipboard(); sendInput('key', { key: 'Enter' }); } };
keyboard.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    keyboard.blur();
  }
});
keyboard.addEventListener('compositionstart', () => { composing = true; });
keyboard.addEventListener('compositionend', () => { composing = false; });
keyboard.addEventListener('paste', (event) => {
  const text = event.clipboardData?.getData('text/plain');
  if (!text) return;
  event.preventDefault();
  pasteText(text, target?.epoch);
});
button('copy-button').onclick = requestCopy;
button('paste-button').onclick = () => { void requestPaste(); };
button('clipboard-retry').onclick = () => { void retryClipboard(); };
button('drag-button').onclick = () => viewport.setDrag(button('drag-button').getAttribute('aria-pressed') !== 'true');
button('fit-button').onclick = () => viewport.resetZoom();
button('forget-button').onclick = () => show('forget-confirm', true);
settingsDialog.addEventListener('close', () => show('forget-confirm', false));
button('forget-confirm-button').onclick = async () => {
  try {
    endByUser();
    await forgetPairing();
    pairing = invitation = undefined;
    history.replaceState(null, '', location.pathname + location.search);
    settingsDialog.close();
    setPhase('idle', '打开电脑托盘菜单里的配对二维码。');
  } catch (error) { set('settings-status', asError(error).message); }
};
for (const close of document.querySelectorAll<HTMLButtonElement>('[data-close]')) close.onclick = () => close.closest('dialog')?.close();
for (const launch of document.querySelectorAll<HTMLButtonElement>('[data-launch]')) {
  launch.onclick = () => {
    message('');
    send?.({ type: 'launch', app: launch.dataset.launch });
  };
}
element('screen').addEventListener('pointerup', () => {
  if (send && video.paused && video.srcObject) void video.play().catch(() => undefined);
});
for (const key of ['trackpad', 'wake-lock', 'low-bandwidth']) input(key).checked = readSetting(`vibescreen-${key}`) === 'true';
const scrollSpeed = element<HTMLSelectElement>('scroll-speed');
const savedScrollSpeed = readSetting('vibescreen-scroll-speed');
if (savedScrollSpeed && Array.from(scrollSpeed.options).some(option => option.value === savedScrollSpeed)) {
  viewport.verticalScrollSpeed = Number(savedScrollSpeed);
}
scrollSpeed.value = String(viewport.verticalScrollSpeed);
scrollSpeed.onchange = () => {
  viewport.cancel();
  viewport.verticalScrollSpeed = Number(scrollSpeed.value);
  writeSetting('vibescreen-scroll-speed', scrollSpeed.value);
};
viewport.mode = input('trackpad').checked ? 'trackpad' : 'direct';
input('trackpad').onchange = () => {
  viewport.cancel();
  viewport.mode = input('trackpad').checked ? 'trackpad' : 'direct';
  writeSetting('vibescreen-trackpad', String(input('trackpad').checked));
  viewport.layout();
  render();
};
input('wake-lock').onchange = () => {
  writeSetting('vibescreen-wake-lock', String(input('wake-lock').checked));
  set('settings-status', '');
  void refreshWakeLock();
};
input('low-bandwidth').onchange = () => {
  writeSetting('vibescreen-low-bandwidth', String(input('low-bandwidth').checked));
  updateQuality();
};

function hideSession() {
  if (phase === 'idle' && !controller) return;
  clearTimeout(reconnectTimer);
  closeSession();
  if (!reconnectBlocked) setPhase('idle', invitation ? inviteReady : pairing ? '准备好后，连接这台电脑。' : '扫描电脑上的二维码，或粘贴配对链接。');
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (phase !== 'pairing') hideSession();
  } else if (!intentionalEnd && phase !== 'pairing') {
    retries = 0;
    trySession();
  }
});
window.addEventListener('pagehide', hideSession);
window.addEventListener('pageshow', (event) => { if (event.persisted && !intentionalEnd) trySession(); });
window.addEventListener('online', () => { if (!intentionalEnd) { retries = 0; trySession(); } });

async function initialize() {
  try {
    if (!isSecureContext || !globalThis.crypto?.subtle) throw new Error('请通过受信任的 HTTPS 地址打开 VibeScreen。');
    if (typeof RTCPeerConnection !== 'function' || typeof video.requestVideoFrameCallback !== 'function') throw new Error('当前浏览器无法核对实时画面，请使用较新的 Safari 或 Chrome。');
    pairing = await readPairing();
    invitation = parseInvite(location.hash);
    void signalEndpoint().catch(() => undefined);
    setPhase('idle', invitation ? inviteReady : pairing ? '准备好后，连接这台电脑。' : '扫描电脑上的二维码，或粘贴配对链接。');
    if (pairing && !invitation) trySession();
  } catch (error) {
    reconnectBlocked = true;
    setPhase('blocked', asError(error).message);
  }
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    const worker = element<HTMLMetaElement>('app-worker').content;
    void navigator.serviceWorker.register(worker, { updateViaCache: 'none' }).catch(() => {
      set('settings-status', '浏览器未能保存离线入口。');
    });
  }
}

void initialize();
