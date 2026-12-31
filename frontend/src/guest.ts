import { openDB, type DBSchema } from 'idb';
import { isTask, request, type Store, type Task, type Write, record } from './api.js';

type List = {
  generation: string;
  revision: bigint;
  tasks: Task[];
  pending?: { owner: string; key: string };
};
interface LocalDB extends DBSchema {
  lists: { key: string; value: List };
}
function database() {
  return openDB<LocalDB>('taskforce-local', 1, {
    upgrade(db) {
      db.createObjectStore('lists');
    },
  });
}
const channel = new BroadcastChannel('taskforce-lists');
export function broadcast(type: 'login' | 'reset' | 'local' | 'freeze') {
  channel.postMessage(type);
}
export function listen(callback: (type: unknown) => void) {
  const receive = (event: MessageEvent<unknown>) => callback(event.data);
  channel.addEventListener('message', receive);
  return () => channel.removeEventListener('message', receive);
}

// A single IndexedDB transaction serializes every change across tabs, including the import fence.
async function transact<T>(change: (list: List | undefined) => [List | undefined, T]) {
  const db = await database();
  try {
    const tx = db.transaction('lists', 'readwrite');
    const current = await tx.store.get('guest');
    if (
      current &&
      (!Array.isArray(current.tasks) ||
        !current.tasks.every(isTask) ||
        typeof current.revision !== 'bigint' ||
        typeof current.generation !== 'string')
    )
      throw new Error('Local data is unreadable. No changes were made.');
    const [next, result] = change(current);
    if (next !== current) {
      if (next) await tx.store.put(next, 'guest');
      else await tx.store.delete('guest');
    }
    await tx.done;
    return result;
  } finally {
    db.close();
  }
}

function update(list: List, op: Write): List {
  let tasks = list.tasks;
  if (op.kind === 'create') {
    if (tasks.length >= 500) throw new Error('A local list holds up to 500 tasks.');
    tasks = [
      {
        id: op.key,
        title: op.title,
        priority: op.priority,
        completed: false,
        createdAt: new Date().toISOString(),
      },
      ...tasks,
    ];
  } else {
    if (!tasks.some((task) => task.id === op.id))
      throw new Error('This task was removed in another tab.');
    tasks =
      op.kind === 'delete'
        ? tasks.filter((task) => task.id !== op.id)
        : tasks.map((task) => (task.id === op.id ? { ...task, ...op.changes } : task));
  }
  return { ...list, tasks, revision: list.revision + 1n };
}
function empty(): List {
  return { tasks: [], revision: 0n, generation: crypto.randomUUID() };
}
export function temporaryStore(): Store {
  let list = empty();
  return {
    async read() {
      return list;
    },
    async write(op) {
      list = update(list, op);
    },
    watch(refresh) {
      refresh();
      return () => {};
    },
  };
}
export async function localStore(close: () => void): Promise<Store | null> {
  const generation = await transact((list) => {
    const current = list ?? empty();
    return [current, current.pending ? null : current.generation];
  });
  if (!generation) return null;
  function checked(list?: List) {
    if (!list || list.generation !== generation || list.pending) {
      close();
      throw new Error('Local list closed.');
    }
    return list;
  }
  return {
    read: () => transact((list) => [list, checked(list)]),
    async write(op) {
      await transact((list) => [update(checked(list), op), null]);
      broadcast('local');
    },
    watch(refresh) {
      const unsubscribe = listen((type) => {
        if (type === 'local') refresh();
        if (type === 'freeze') close();
      });
      document.addEventListener('visibilitychange', refresh);
      refresh();
      return () => {
        unsubscribe();
        document.removeEventListener('visibilitychange', refresh);
      };
    },
  };
}

function buildPreview(list?: List) {
  if (!list?.tasks.length) return null;
  return {
    tasks: list.tasks,
    generation: list.generation,
    revision: list.revision,
    owner: list.pending?.owner,
  };
}
export function inspectGuest() {
  return transact((list) => [list, buildPreview(list)]);
}
export class GuestListChanged extends Error {
  constructor(readonly preview: ReturnType<typeof buildPreview>) {
    super('Guest tasks changed.');
  }
}

// A confirmed import may still need its retry key after a lost response.
export async function discardGuest(offer?: NonNullable<ReturnType<typeof buildPreview>>) {
  const removed = await transact((list) => {
    if (!list || list.pending) return [list, false];
    if (offer && (offer.generation !== list.generation || offer.revision !== list.revision))
      throw new GuestListChanged(buildPreview(list));
    return [undefined, true];
  });
  if (removed) broadcast('local');
}

export async function transfer(
  offer: NonNullable<ReturnType<typeof buildPreview>>,
  owner: string,
  csrf: string,
  signal: AbortSignal,
) {
  const { generation } = offer;
  const list = await transact((current) => {
    signal.throwIfAborted();
    if (current?.pending && current.pending.owner !== owner) throw new GuestListChanged(null);
    // Compare the reviewed snapshot and freeze the batch in one transaction.
    if (!current || current.generation !== generation || current.revision !== offer.revision)
      throw new GuestListChanged(buildPreview(current));
    const pending = current.pending ?? { owner, key: crypto.randomUUID() };
    const next = { ...current, pending };
    return [next, next];
  });
  broadcast('freeze');
  const tasks = list.tasks.map(({ id, title, priority, completed }) => ({
    sourceKey: id,
    title,
    priority,
    completed,
  }));
  const { data } = await request('tasks/import', 'POST', csrf, { tasks }, list.pending.key, signal);
  if (!record(data) || data.imported !== tasks.length)
    throw new Error('Could not confirm the full import.');
  await transact((current) => {
    if (current?.generation === generation && current.pending?.key === list.pending.key)
      return [undefined, null];
    return [current, null];
  });
  const after = await inspectGuest();
  if (after?.generation === generation)
    throw new Error('Could not remove the local copy. Retry cleanup.');
  broadcast('local');
}
