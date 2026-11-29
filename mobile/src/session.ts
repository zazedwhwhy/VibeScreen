import { encode, fingerprint, sign, verify } from './trust.ts';
import type { Invitation, Pairing } from './trust.ts';

type Message = Record<string, unknown> & { type: string };
type Hello = { nonce: string; host: string; route: string; pairPending: boolean; relayOnly: boolean };
type PublicSignal = () => Promise<string | undefined>;

export class TransportError extends Error {}

export function reconnectDelay(error: Error, previousFailures: number): number | undefined {
  if (error instanceof TransportError) return Math.min(30_000, 1_000 * 2 ** Math.min(previousFailures, 5));
}

export class NewInvitationRequired extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NewInvitationRequired';
  }
}

function remoteError(message: Message): Error {
  const text = typeof message.message === 'string' && message.message ? message.message : '电脑拒绝了本次请求。';
  if (message.code === 'invite_unavailable' || text === '邀请已失效，请从电脑重新扫码') {
    return new NewInvitationRequired('邀请已失效。请在 Windows 控制台点「显示配对码」，然后粘贴新链接或扫描新二维码。');
  }
  return message.code === 'transport' ? new TransportError(text) : new Error(text);
}

export function readMessage(raw: unknown): Message {
  if (typeof raw !== 'string' || raw.length > 512_000) throw new Error('收到无效的协议消息。');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('收到无效的协议消息。'); }
  if (!value || typeof value !== 'object' || !('type' in value) || typeof value.type !== 'string') {
    throw new Error('收到无效的协议消息。');
  }
  return value as Message;
}

function readIce(value: unknown): RTCIceServer[] {
  if (!Array.isArray(value) || value.length > 16) throw new Error('电脑返回了无效的 WebRTC 网络配置。');
  return value.map(({ urls, username, credential }) => {
    const entries: unknown[] = typeof urls === 'string' ? [urls] : urls;
    if (!Array.isArray(entries) || !entries.length || entries.some((url) => typeof url !== 'string' || !/^(stun|stuns|turn|turns):/i.test(url))) {
      throw new Error('电脑返回了无效的 WebRTC 中继地址。');
    }
    if ((username !== undefined && typeof username !== 'string') || (credential !== undefined && typeof credential !== 'string')) {
      throw new Error('电脑返回了无效的 WebRTC 中继凭据。');
    }
    return { urls, username, credential };
  });
}

class Signal {
  readonly socket: WebSocket;
  #mailbox: Message[] = [];
  #failure?: Error;
  #changed = new EventTarget();
  #onEnd?: (error: Error) => void;

  constructor(url: string, signal: AbortSignal) {
    if (signal.aborted) throw signal.reason;
    this.socket = new WebSocket(url);
    const abort = () => this.fail(new DOMException('已结束连接。', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    this.socket.addEventListener('close', (event) => {
      signal.removeEventListener('abort', abort);
      if ([1002, 1003, 1007, 1008, 4401, 4403].includes(event.code)) {
        this.fail(new Error(event.reason || '电脑已停止接受本次连接。'));
      } else {
        this.fail(new TransportError('与电脑的信令连接已断开。'));
      }
    });
    this.socket.addEventListener('error', () => this.fail(new TransportError('无法连接到信令。请检查网络、网址和 HTTPS 证书。')));
    this.socket.addEventListener('message', ({ data }) => {
      try {
        const message = readMessage(data);
        if (message.type === 'error') {
          this.fail(remoteError(message));
          return;
        }
        if (this.#onEnd || this.#mailbox.length >= 4) throw new Error('信令消息与当前会话不匹配。');
        this.#mailbox.push(message);
        this.#changed.dispatchEvent(new Event('update'));
      } catch (error) {
        this.fail(asError(error));
      }
    });
  }

  fail(error: Error): void {
    if (this.#failure) return;
    this.#failure = error;
    this.socket.close();
    this.#changed.dispatchEvent(new Event('update'));
    this.#onEnd?.(error);
  }

  onEnd(callback: (error: Error) => void): void {
    this.#onEnd = callback;
    if (this.#failure) callback(this.#failure);
  }

  send(data: Message): void {
    if (this.#failure) throw this.#failure;
    if (this.socket.readyState !== WebSocket.OPEN) throw new TransportError('与电脑的信令连接已断开。');
    this.socket.send(JSON.stringify(data));
  }

  async receive(type: string, timeoutMs: number): Promise<Message> {
    if (!this.#failure && this.#mailbox.length === 0) {
      await new Promise<void>((resolve, reject) => {
        const update = () => { clearTimeout(timer); resolve(); };
        const timer = window.setTimeout(() => {
          this.#changed.removeEventListener('update', update);
          reject(new TransportError('等待电脑响应超时。'));
        }, timeoutMs);
        this.#changed.addEventListener('update', update, { once: true });
      });
    }
    if (this.#failure) throw this.#failure;
    const message = this.#mailbox.shift();
    if (!message || message.type !== type) throw new Error('信令消息与当前会话不匹配。');
    return message;
  }

  close(): void {
    this.fail(new DOMException('已结束连接。', 'AbortError'));
  }

  waitForClose(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.socket.removeEventListener('close', done);
        resolve();
      };
      const timer = window.setTimeout(done, 900);
      this.socket.addEventListener('close', done, { once: true });
    });
  }
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('操作失败，请重试。');
}

const configPath = '/client-config.json';
const configCache = 'vibescreen-config';

class PublicSignalConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PublicSignalConfigError';
  }
}

export async function getPublicSignal(): Promise<string | undefined> {
  let response: Response | undefined;
  let fromCache = false;
  try {
    response = await fetch(configPath, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(2400) });
  } catch (networkError) {
    const message = '无法读取公网信令配置。请检查网络、手机入口和 HTTPS 证书。';
    try {
      response = await (await caches.open(configCache)).match(configPath);
    } catch (cacheError) {
      throw new TransportError(message, { cause: new AggregateError([networkError, cacheError]) });
    }
    if (!response) throw new TransportError(message, { cause: networkError });
    fromCache = true;
  }
  if (!response.ok) {
    const message = `读取公网信令配置失败（HTTP ${response.status}）。`;
    if ([408, 502, 503, 504].includes(response.status)) throw new TransportError(message);
    throw new PublicSignalConfigError(message + '请检查手机入口的代理配置。');
  }
  let value: unknown;
  try {
    value = await response.clone().json();
  } catch (cause) {
    throw new PublicSignalConfigError('公网信令配置无效。请检查手机入口返回的 JSON。', { cause });
  }
  if (!value || typeof value !== 'object' || !('publicSignal' in value) || typeof value.publicSignal !== 'string') {
    throw new PublicSignalConfigError('公网信令配置无效。请检查 publicSignal 字段。');
  }
  let endpoint: URL | undefined;
  if (value.publicSignal) {
    const message = '公网信令配置需要有效的 WSS 地址。';
    try {
      endpoint = new URL(value.publicSignal);
    } catch (cause) {
      throw new PublicSignalConfigError(message, { cause });
    }
    if (endpoint.protocol !== 'wss:' || endpoint.username || endpoint.password || endpoint.pathname !== '/ws' ||
        endpoint.href.includes('?') || endpoint.href.includes('#')) {
      throw new PublicSignalConfigError(message);
    }
  }
  if (!fromCache) {
    try {
      await (await caches.open(configCache)).put(configPath, response);
    } catch {
      // This cache only supports offline startup. The network configuration is already valid.
    }
  }
  return endpoint?.href;
}

function localSignalURL(): URL {
  const local = new URL('/ws', location.href);
  local.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return local;
}

async function alternateSignalURL(local: URL, publicSignal: PublicSignal, initial: TransportError): Promise<string | undefined> {
  try {
    const configured = await publicSignal();
    if (!configured) return;
    const alternate = new URL(configured);
    if (alternate.hostname.replace(/\.$/, '') === local.hostname.replace(/\.$/, '')) {
      throw new PublicSignalConfigError('公网信令须使用独立域名，才能在手机入口不可达时连接。');
    }
    return alternate.href;
  } catch (cause) {
    const failure = asError(cause);
    const message = `当前入口未建立连接。${initial.message} ${failure.message}`;
    const options = { cause: new AggregateError([initial, failure]) };
    if (failure instanceof TransportError) throw new TransportError(message, options);
    throw new PublicSignalConfigError(message, options);
  }
}

function publicConnectionError(initial: TransportError, failure: unknown): Error {
  const error = asError(failure);
  const message = `当前入口未建立连接。${initial.message} 公网连接失败。${error.message}`;
  const options = { cause: new AggregateError([initial, error]) };
  return error instanceof TransportError ? new TransportError(message, options) : new Error(message, options);
}

async function connectToSignal(host: string, abort: AbortSignal, url: string): Promise<{ wire: Signal; hello: Hello }> {
  const wire = new Signal(url, abort);
  try {
    const message = await wire.receive('hello', 4200);
    if (message.host !== host) throw new Error('电脑身份与配对记录不一致，请在电脑前重新配对。');
    if (message.version !== 2) throw new Error('电脑与手机端的协议版本不兼容，请更新对应组件。');
    if (typeof message.nonce !== 'string' || !/^[A-Za-z0-9_-]{12,256}$/.test(message.nonce) || typeof message.route !== 'string' || !['lan', 'public'].includes(message.route)) {
      throw new Error('电脑返回了无效的连接挑战。');
    }
    const challenge = encode(crypto.getRandomValues(new Uint8Array(32)));
    wire.send({ type: 'identify', challenge });
    const identity = await wire.receive('identity', 6000);
    if (typeof identity.signature !== 'string' || !await verify(host, identity.signature, 'identity', challenge, message.nonce, host, message.route)) {
      throw new Error('电脑未能证明本次连接的身份。');
    }
    return { wire, hello: { nonce: message.nonce, host, route: message.route, pairPending: message.pairPending === true, relayOnly: message.relayOnly === true } };
  } catch (error) {
    wire.close();
    throw error;
  }
}

async function connectSignal(host: string, abort: AbortSignal, publicSignal: PublicSignal) {
  const local = localSignalURL();
  try {
    return await connectToSignal(host, abort, local.href);
  } catch (error) {
    if (!(error instanceof TransportError) || abort.aborted) throw error;
    const alternate = await alternateSignalURL(local, publicSignal, error);
    if (!alternate) throw error;
    if (abort.aborted) throw abort.reason;
    try {
      return await connectToSignal(host, abort, alternate);
    } catch (failure) {
      if (abort.aborted) throw abort.reason;
      throw publicConnectionError(error, failure);
    }
  }
}

export async function pairDevice(
  pairing: Pairing, invitation: Invitation, abort: AbortSignal,
  publicSignal: PublicSignal, showCode: (code: string, queued: boolean) => void,
): Promise<void> {
  const { wire, hello } = await connectSignal(pairing.host, abort, publicSignal);
  let sent = false;
  try {
    const code = await fingerprint(hello.host, pairing.key, invitation.invite);
    const signature = await sign(pairing.privateKey, 'pair', hello.nonce, invitation.invite, pairing.key, hello.host);
    wire.send({ type: 'pair', invite: invitation.invite, key: pairing.key, name: pairing.name, signature, notifyPending: hello.pairPending });
    sent = true;
    if (hello.pairPending) {
      const pending = await wire.receive('pair-pending', 12_000);
      if (typeof pending.signature !== 'string' || !await verify(hello.host, pending.signature, 'pair-pending', hello.nonce, hello.host, pairing.key, invitation.invite)) {
        throw new Error('电脑的配对请求回执签名无效。');
      }
    }
    showCode(code, hello.pairPending);
    const receipt = await wire.receive('paired', 120_000);
    if (typeof receipt.signature !== 'string' || !await verify(hello.host, receipt.signature, 'paired', hello.nonce, hello.host, pairing.key, invitation.invite)) {
      throw new Error('未收到电脑签名的配对确认，请重新配对。');
    }
  } catch (error) {
    if (!sent || abort.aborted || error instanceof NewInvitationRequired) throw error;
    throw new NewInvitationRequired(`${asError(error).message} 请求已发送，请查看 Windows 控制台。重试时请生成新链接。`, { cause: error });
  } finally {
    wire.close();
  }
}

function gatherCandidates(peer: RTCPeerConnection, abort: AbortSignal): Promise<void> {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  if (abort.aborted) return Promise.reject(abort.reason);
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', change);
      abort.removeEventListener('abort', cancel);
    };
    const change = () => {
      if (peer.iceGatheringState === 'complete') { cleanup(); resolve(); }
    };
    const cancel = () => { cleanup(); reject(abort.reason); };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new TransportError('收集 WebRTC 网络地址超时。'));
    }, 15_000);
    peer.addEventListener('icegatheringstatechange', change);
    abort.addEventListener('abort', cancel, { once: true });
  });
}

type SessionHooks = {
  fallback: () => void;
  relayConnecting?: () => void;
  stream: (stream: MediaStream) => void;
  open: (send: (command: Message) => boolean, route: string, peer: RTCPeerConnection) => void;
  message: (message: Message) => void;
  close: (error: Error) => void;
};

export async function openSession(pairing: Pairing, abort: AbortSignal, publicSignal: PublicSignal, hooks: SessionHooks): Promise<void> {
  const local = localSignalURL();
  let initial: Awaited<ReturnType<typeof connectToSignal>> | undefined;
  try {
    initial = await connectToSignal(pairing.host, abort, local.href);
    await openMedia(pairing, initial, abort, hooks);
    return;
  } catch (error) {
    if (!(error instanceof TransportError) || abort.aborted || initial?.hello.route === 'public') throw error;
    const alternate = await alternateSignalURL(local, publicSignal, error);
    if (!alternate) throw error;
    await initial?.wire.waitForClose();
    if (abort.aborted) throw abort.reason;
    hooks.fallback();
    try {
      await openMedia(pairing, await connectToSignal(pairing.host, abort, alternate), abort, hooks);
    } catch (failure) {
      if (abort.aborted) throw abort.reason;
      throw publicConnectionError(error, failure);
    }
  }
}

function openMedia(pairing: Pairing, { hello, wire }: { hello: Hello; wire: Signal }, abort: AbortSignal, hooks: SessionHooks): Promise<void> {
  const { nonce, host } = hello;
  const { key, privateKey } = pairing;
  return new Promise<void>((ready, rejected) => {
    let peer: RTCPeerConnection | undefined;
    let timeout: number | undefined;
    let stream: MediaStream | undefined;
    let closed = false;
    let established = false;
    const end = (error: Error) => {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      abort.removeEventListener('abort', cancel);
      peer?.close();
      wire.close();
      if (!established) rejected(error);
      else if (!abort.aborted) hooks.close(error);
    };
    const cancel = () => end(new DOMException('已结束连接。', 'AbortError'));
    abort.addEventListener('abort', cancel, { once: true });

    async function negotiate() {
      if (abort.aborted) throw abort.reason;
      const signature = await sign(privateKey, 'ice', nonce, host, key);
      wire.send({ type: 'ice', key, signature });
      const ice = await wire.receive('ice', 6000);
      if (typeof ice.config !== 'string' || typeof ice.signature !== 'string' ||
          !await verify(host, ice.signature, 'ice-config', nonce, host, key, ice.config)) {
        throw new Error('电脑的网络配置签名无效，连接已停止。');
      }
      const iceServers = readIce(JSON.parse(ice.config));
      if (closed) return;
      const publicRoute = hello.route === 'public';
      const servers = publicRoute ? iceServers.flatMap(server => {
        const urls = [server.urls].flat().filter(url => /^turns?:/i.test(url));
        return urls.length ? [{ ...server, urls }] : [];
      }) : iceServers;
      if (publicRoute && !servers.length) throw new Error('公网控制需要已配置的 TURN 中继。');
      if (publicRoute) hooks.relayConnecting?.();
      const connection = new RTCPeerConnection({ iceServers: servers, iceTransportPolicy: publicRoute && !hello.relayOnly ? 'relay' : 'all' });
      peer = connection;
      connection.addTransceiver('video', { direction: 'recvonly' });
      const channel = connection.createDataChannel('control', { ordered: true });
      const send = (command: Message) => {
        if (closed || channel.readyState !== 'open') return false;
        if (channel.bufferedAmount > 128_000) {
          end(new TransportError('控制链路拥塞。正在重新连接，未完成的操作需要重试。'));
          return false;
        }
        try {
          channel.send(JSON.stringify(command));
          return true;
        } catch {
          end(new TransportError('与电脑的控制通道已断开。'));
          return false;
        }
      };
      connection.addEventListener('track', ({ track, streams, receiver }) => {
        if (!closed && track.kind === 'video') {
          if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0;
          track.addEventListener('ended', () => end(new TransportError('电脑的视频轨道已结束。')), { once: true });
          stream = streams[0] ?? new MediaStream([track]);
          if (established) hooks.stream(stream);
        }
      });
      channel.addEventListener('open', () => { send({ type: 'list' }); });
      channel.addEventListener('message', ({ data }) => {
        if (closed) return;
        try {
          const message = readMessage(data);
          if (!established) {
            if (message.type === 'error') throw remoteError(message);
            if (message.type !== 'windows' || !Array.isArray(message.windows)) throw new Error('电脑未返回有效的窗口列表。');
            established = true;
            clearTimeout(timeout);
            ready();
            hooks.open(send, hello.route, connection);
            if (closed) return;
            if (stream) hooks.stream(stream);
          }
          hooks.message(message);
        } catch (error) { end(asError(error)); }
      });
      channel.addEventListener('close', () => end(new TransportError('与电脑的控制通道已断开。')));
      channel.addEventListener('error', () => end(new TransportError('电脑的控制通道发生错误。')));
      connection.addEventListener('connectionstatechange', () => {
        if (['failed', 'disconnected', 'closed'].includes(connection.connectionState)) {
          end(new TransportError('实时画面连接已断开。'));
        }
      });
      await connection.setLocalDescription(await connection.createOffer());
      await gatherCandidates(connection, abort);
      if (closed) return;
      const sdp = connection.localDescription?.sdp;
      if (!sdp) throw new Error('手机无法生成 WebRTC 握手。');
      wire.send({ type: 'offer', key, sdp, signature: await sign(privateKey, 'offer', nonce, host, key, sdp) });
      const answer = await wire.receive('answer', 25_000);
      if (typeof answer.sdp !== 'string' || typeof answer.signature !== 'string' || !(await verify(host, answer.signature, 'answer', nonce, host, key, answer.sdp))) {
        throw new Error('电脑未能证明本次画面的身份。连接已停止。');
      }
      // A relay-only host can accept phone traffic through a single TURN allocation.
      // Check its signed answer before handing any remote candidate to the ICE agent.
      if (publicRoute && hello.relayOnly) {
        const candidates = answer.sdp.split(/\r?\n/).filter(line => line.startsWith('a=candidate:'));
        if (!candidates.length || candidates.some(line => line.split(/\s+/)[7] !== 'relay')) {
          throw new Error('电脑未提供仅含 TURN 中继地址的应答，公网连接已停止。');
        }
      }
      wire.onEnd(end);
      if (closed) return;
      timeout = window.setTimeout(() => end(new TransportError('实时控制通道建立超时。')), 14_000);
      await connection.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    }

    void negotiate().catch((error: unknown) => end(asError(error)));
  });
}
