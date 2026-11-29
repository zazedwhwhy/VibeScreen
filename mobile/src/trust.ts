export type Invitation = { invite: string; host: string };
type DeviceKey = { key: string; privateKey: CryptoKey };
export type Pairing = DeviceKey & { host: string; name: string };

export function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function decode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new Error('收到无效的身份数据。');
  }
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
  if (encode(bytes) !== value) throw new Error('收到无效的身份数据。');
  return bytes;
}

function signedBytes(fields: string[]) {
  return new TextEncoder().encode(fields.join('\n'));
}

export async function createDeviceKey(): Promise<DeviceKey> {
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const key = encode(new Uint8Array(await crypto.subtle.exportKey('spki', publicKey)));
  return { key, privateKey };
}

export async function sign(privateKey: CryptoKey, ...fields: string[]): Promise<string> {
  const bytes = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, signedBytes(fields));
  return encode(new Uint8Array(bytes));
}

export async function verify(key: string, proof: string, ...fields: string[]): Promise<boolean> {
  const publicKey = await crypto.subtle.importKey('spki', decode(key), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, decode(proof), signedBytes(fields));
}

export async function fingerprint(host: string, key: string, invite: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', signedBytes([host, key, invite])));
  return Array.from(bytes.subarray(0, 3), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function parseInvite(hash: string): Invitation | undefined {
  if (!hash) return;
  const params = new URLSearchParams(hash.slice(1));
  const invites = params.getAll('invite');
  const hosts = params.getAll('host');
  if (invites.length !== 1 || hosts.length !== 1 || !/^[A-Za-z0-9_-]{1,256}$/.test(invites[0]) || !/^[A-Za-z0-9_-]{122}$/.test(hosts[0])) {
    throw new Error('配对链接有误。请在电脑上重新生成二维码。');
  }
  return { invite: invites[0], host: hosts[0] };
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('vibescreen', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('identity');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('请关闭其他 VibeScreen 页面后再试。'));
  });
}

async function identityTransaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('identity', mode);
      const request = run(transaction.objectStore('identity'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error);
    });
  } finally {
    db.close();
  }
}

export function readPairing(): Promise<Pairing | undefined> {
  return identityTransaction('readonly', (store) => store.get('current'));
}

export async function savePairing(pairing: Pairing): Promise<void> {
  await identityTransaction('readwrite', (store) => store.put(pairing, 'current'));
}

export async function forgetPairing(): Promise<void> {
  await identityTransaction('readwrite', (store) => store.delete('current'));
}
