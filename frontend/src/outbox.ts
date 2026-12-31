import { openDB, type DBSchema } from 'idb';
import type { Task, Write } from './api.js';

type Create = Extract<Write, { kind: 'create' }>;
type Entry = {
  owner: string;
  key: string;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
  retryAt: number;
  failed?: boolean;
  blockedUntil?: number;
};
interface QueueDB extends DBSchema {
  pending: { key: [string, string]; value: Entry; indexes: { owner: string } };
}
function database() {
  return openDB<QueueDB>('taskforce-outbox', 1, {
    upgrade(db) {
      db.createObjectStore('pending', { keyPath: ['owner', 'key'] }).createIndex('owner', 'owner');
    },
  });
}
const channel = new BroadcastChannel('taskforce-outbox');
const encode = new TextEncoder();
export function outbox(owner: string, secret: string) {
  const key = crypto.subtle.importKey(
    'raw',
    Uint8Array.from(secret.match(/../g)!, (b) => parseInt(b, 16)),
    'AES-GCM',
    false,
    ['encrypt', 'decrypt'],
  );
  function params(entry: Pick<Entry, 'key' | 'iv'>) {
    return {
      name: 'AES-GCM',
      iv: entry.iv,
      additionalData: encode.encode(owner + ':' + entry.key),
    };
  }
  async function rows() {
    const db = await database();
    try {
      return await db.getAllFromIndex('pending', 'owner', owner);
    } finally {
      db.close();
    }
  }
  async function task(entry: Entry): Promise<Task> {
    const data = await crypto.subtle
      .decrypt(params(entry), await key, entry.ciphertext)
      .catch(() => null);
    if (!data)
      return {
        id: entry.key,
        title: 'Unreadable local task',
        priority: 'medium',
        createdAt: '',
        completed: false,
        pending: true,
        syncError: 'Could not decrypt this local copy.',
      };
    const { title, priority, createdAt } = JSON.parse(new TextDecoder().decode(data));
    return {
      id: entry.key,
      title,
      priority,
      createdAt,
      completed: false,
      pending: true,
      ...(entry.failed && { syncError: 'Server rejected this task.' }),
    };
  }
  async function add(op: Create, retryAt: number, blockedUntil: number) {
    const entry = {
      owner,
      key: op.key,
      blockedUntil,
      iv: crypto.getRandomValues(new Uint8Array(12)),
      retryAt,
    };
    const data = encode.encode(
      JSON.stringify({
        title: op.title,
        priority: op.priority,
        createdAt: new Date().toISOString(),
      }),
    );
    const ciphertext = await crypto.subtle.encrypt(params(entry), await key, data);
    const db = await database();
    try {
      const tx = db.transaction('pending', 'readwrite');
      if ((await tx.store.index('owner').count(owner)) >= 100) {
        await tx.done;
        throw new Error('100 tasks are waiting to sync. Reconnect before adding more.');
      }
      await tx.store.put({ ...entry, ciphertext });
      await tx.done;
    } finally {
      db.close();
    }
    channel.postMessage('changed');
  }
  async function remove(keys: string[]) {
    if (!keys.length) return;
    const db = await database();
    try {
      const tx = db.transaction('pending', 'readwrite');
      let changed = false;
      for (const id of keys) {
        if (await tx.store.count([owner, id])) {
          await tx.store.delete([owner, id]);
          changed = true;
        }
      }
      await tx.done;
      if (changed) channel.postMessage('changed');
    } finally {
      db.close();
    }
  }
  async function defer(id: string, retryAt: number, failed = false, blockedUntil = 0) {
    const db = await database();
    try {
      const tx = db.transaction('pending', 'readwrite');
      const entry = await tx.store.get([owner, id]);
      if (entry) await tx.store.put({ ...entry, retryAt, failed, blockedUntil });
      await tx.done;
      if (entry) channel.postMessage('changed');
    } finally {
      db.close();
    }
  }
  function listen(callback: () => void) {
    channel.addEventListener('message', callback);
    return () => channel.removeEventListener('message', callback);
  }
  // A 429 applies to the owner, even when a different tab holds the next lock.
  function blockedUntil(entries: Entry[]) {
    return Math.max(0, ...entries.map((entry) => entry.blockedUntil ?? 0));
  }
  return { rows, task, add, remove, defer, listen, blockedUntil };
}
