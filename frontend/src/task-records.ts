import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Task } from './api.js';

export type Draft = {
  token: string;
  base: Task;
  local: Task;
  deleting: boolean;
  restore?: boolean;
  retryAt?: number;
  attempted?: boolean;
  failure?: string;
  attempts?: number;
};
export type State = { revision: string; tasks: Task[]; drafts: Draft[] };
type Row = { task?: Task; draft?: Draft };
type Sealed = { iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer };
interface CacheDB extends DBSchema {
  accounts: { key: string; value: Sealed };
  tasks: { key: [string, string]; value: Sealed };
  revisions: { key: string; value: Sealed };
}
const stores = ['accounts', 'tasks', 'revisions'] as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function database() {
  return openDB<CacheDB>('taskforce-cache', 2, {
    upgrade(db, version) {
      // The upgrade runs before we have keys for other accounts. Leave
      // their legacy snapshots untouched until their next sign-in.
      if (version === 0) db.createObjectStore('accounts');
      db.createObjectStore('tasks');
      db.createObjectStore('revisions');
    },
  });
}

function split(state: State) {
  const rows = new Map<string, Row>();
  for (const task of state.tasks) rows.set(task.id, { task });
  for (const draft of state.drafts) {
    const id = draft.base.id;
    rows.set(id, { ...rows.get(id), draft });
  }
  return rows;
}

function sameBytes(left: Uint8Array, right: Uint8Array) {
  return left.length === right.length && left.every((byte, i) => byte === right[i]);
}

export function taskRecords(owner: string, secret: string, signal: AbortSignal) {
  const key = crypto.subtle.importKey(
    'raw',
    Uint8Array.from(secret.match(/../g)!, (b) => parseInt(b, 16)),
    'AES-GCM',
    false,
    ['encrypt', 'decrypt'],
  );
  const ownerRange = IDBKeyRange.bound([owner], [owner, []]);
  const lock = 'taskforce-edits:' + owner;
  // Reuse plaintext only within this session and only for identical bytes.
  // A replacement under an old IV still has to pass authentication.
  const memo = new Map<string, { sealed: Sealed; text: string }>();
  signal.addEventListener('abort', () => memo.clear(), { once: true });
  const legacy = 'taskforce-cache:' + owner;
  const revisionKey = 'taskforce-revision:' + owner;
  const taskKey = (id: string) => 'taskforce-task:' + owner + ':' + id;

  async function seal(label: string, text: string): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(label) },
      await key,
      encoder.encode(text),
    );
    return { iv, ciphertext };
  }
  async function unseal(label: string, sealed: Sealed) {
    const { iv, ciphertext } = sealed;
    const previous = memo.get(label);
    if (
      previous &&
      sameBytes(previous.sealed.iv, iv) &&
      sameBytes(new Uint8Array(previous.sealed.ciphertext), new Uint8Array(ciphertext))
    )
      return previous.text;
    const text = decoder.decode(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(label) },
        await key,
        ciphertext,
      ),
    );
    signal.throwIfAborted();
    if (label !== legacy) memo.set(label, { sealed, text });
    return text;
  }

  async function load(db: IDBPDatabase<CacheDB>, id?: string) {
    const tx = db.transaction(stores);
    const scope = id === undefined ? ownerRange : IDBKeyRange.only([owner, id]);
    const tasks = tx.objectStore('tasks');
    const [old, rev, keys, values] = await Promise.all([
      tx.objectStore('accounts').get(owner),
      tx.objectStore('revisions').get(owner),
      tasks.getAllKeys(scope),
      tasks.getAll(scope),
      tx.done,
    ]);
    const before = new Map<string, string>();
    if (old) {
      const state: State = JSON.parse(await unseal(legacy, old));
      return { state, before, migrate: true };
    }
    const state: State = {
      revision: rev ? await unseal(revisionKey, rev) : '-1',
      tasks: [],
      drafts: [],
    };
    const rows = await Promise.all(
      keys.map(async ([, taskId], index) => {
        const text = await unseal(taskKey(taskId), values[index]);
        before.set(taskId, text);
        return JSON.parse(text) as Row;
      }),
    );
    for (const row of rows) {
      if (row.task) state.tasks.push(row.task);
      if (row.draft) state.drafts.push(row.draft);
    }
    state.tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return { state, before, migrate: false };
  }

  // Web Crypto awaits cannot keep an IndexedDB transaction alive. Hold the
  // owner lock during computation, then commit all changes in one transaction.
  async function locked<T>(action: (state: State) => T, notify = false, id?: string): Promise<T> {
    return navigator.locks.request(lock, { signal }, async () => {
      const db = await database();
      try {
        const { state, before, migrate } = await load(db, id);
        signal.throwIfAborted();
        const revision = state.revision;
        const result = action(state);
        const changed = new Map<string, Sealed>();
        const writes: Promise<void>[] = [];
        for (const [taskId, row] of split(state)) {
          const text = JSON.stringify(row);
          const previous = before.get(taskId);
          before.delete(taskId);
          if (previous !== text)
            writes.push(
              seal(taskKey(taskId), text).then((value) => {
                changed.set(taskId, value);
              }),
            );
        }
        const updated =
          migrate || revision !== state.revision ? await seal(revisionKey, state.revision) : null;
        await Promise.all(writes);
        if (!updated && !changed.size && !before.size) return result;
        signal.throwIfAborted();
        const tx = db.transaction(stores, 'readwrite');
        const tasks = tx.objectStore('tasks');
        await Promise.all([
          ...Array.from(changed, ([taskId, value]) => tasks.put(value, [owner, taskId])),
          ...Array.from(before.keys(), (taskId) => tasks.delete([owner, taskId])),
          updated && tx.objectStore('revisions').put(updated, owner),
          migrate && tx.objectStore('accounts').delete(owner),
          tx.done,
        ]);
        for (const taskId of before.keys()) memo.delete(taskKey(taskId));
        if (notify) channel.postMessage('changed');
        return result;
      } finally {
        db.close();
      }
    });
  }
  async function reset() {
    await navigator.locks.request(lock, { signal }, async () => {
      const db = await database();
      try {
        const tx = db.transaction(stores, 'readwrite');
        await Promise.all([
          tx.objectStore('accounts').delete(owner),
          tx.objectStore('revisions').delete(owner),
          tx.objectStore('tasks').delete(ownerRange),
          tx.done,
        ]);
        memo.clear();
      } finally {
        db.close();
      }
      channel.postMessage('changed');
    });
  }
  return { locked, reset, lock };
}
const channel = new BroadcastChannel('taskforce-edits');
export function listen(callback: () => void) {
  channel.addEventListener('message', callback);
  return () => channel.removeEventListener('message', callback);
}
