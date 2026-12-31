import { outbox } from './outbox.js';
export const priorities = ['low', 'medium', 'high'] as const;
export type Priority = (typeof priorities)[number];
export interface Task {
  id: string;
  title: string;
  completed: boolean;
  priority: Priority;
  createdAt: string;
  pending?: boolean;
  syncError?: string;
}

export function isPriority(value: unknown): value is Priority {
  return priorities.some((p) => p === value);
}

export function isTask(value: unknown): value is Task {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string' &&
    'title' in value &&
    typeof value.title === 'string' &&
    'completed' in value &&
    typeof value.completed === 'boolean' &&
    'priority' in value &&
    isPriority(value.priority) &&
    'createdAt' in value &&
    typeof value.createdAt === 'string' &&
    Number.isFinite(Date.parse(value.createdAt))
  );
}

export type Changes = Pick<Task, 'title' | 'priority'> | Pick<Task, 'completed'>;
export type Write =
  | { kind: 'create'; title: string; priority: Priority; key: string }
  | { kind: 'patch'; id: string; changes: Changes }
  | { kind: 'delete'; id: string };
export interface Snapshot {
  tasks: Task[];
  revision: bigint;
  offline?: boolean;
}
export interface Store {
  discard?: (key: string) => Promise<void>;
  read: () => Promise<Snapshot | null>;
  write: (op: Write) => Promise<void>;
  watch: (refresh: () => void, hide: () => void) => () => void;
}
export type Session = {
  csrf: string;
  user: { id: string; email: string; outboxKey: string; sessionTag: string } | null;
};
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfter = 0,
  ) {
    super(message);
  }
}
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
export async function request(
  path: string,
  method = 'GET',
  csrf?: string,
  body?: object,
  key?: string,
  signal?: AbortSignal,
  pending?: string[],
) {
  const response = await fetch('/api/' + path, {
    method,
    cache: 'no-store',
    signal,
    headers: {
      ...(csrf && { 'X-CSRF-Token': csrf }),
      ...(body && { 'Content-Type': 'application/json' }),
      ...(pending?.length && { 'X-Pending-Keys': pending.join(',') }),
      ...(key && { 'Idempotency-Key': key }),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data: unknown = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok)
    throw new ApiError(
      record(data) && typeof data.message === 'string'
        ? data.message
        : 'Could not reach the server.',
      response.status,
      record(data) && typeof data.code === 'string' ? data.code : undefined,
      Number(response.headers.get('Retry-After')) * 1000,
    );
  return { data, headers: response.headers };
}

export async function session(
  signal: AbortSignal,
  login?: { csrf: string; idToken: string; remember: boolean },
): Promise<Session> {
  const { data } = await request(
    'session',
    login ? 'POST' : 'GET',
    login?.csrf,
    login && { idToken: login.idToken, remember: login.remember },
    undefined,
    signal,
  );
  if (record(data) && typeof data.csrf === 'string') {
    const { user, csrf } = data;
    if (!user && !login) return { user: null, csrf };
    if (
      record(user) &&
      typeof user.id === 'string' &&
      typeof user.email === 'string' &&
      typeof user.outboxKey === 'string' &&
      /^[a-f0-9]{64}$/.test(user.outboxKey)
    ) {
      // A non-authorizing tag lets a reopened tab distinguish an abandoned
      // logout from the session of someone who signed in afterwards.
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode('logout:' + csrf),
      );
      const sessionTag = Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('');
      return {
        user: { id: user.id, email: user.email, outboxKey: user.outboxKey, sessionTag },
        csrf,
      };
    }
  }
  throw new Error('Could not verify your session.');
}

export function accountStore(
  user: NonNullable<Session['user']>,
  csrf: string,
  signal: AbortSignal,
  expired: () => void,
): Store {
  const owner = user.id;
  const queue = outbox(owner, user.outboxKey);
  let expected = 0n;
  let connected = false;
  let offline = !navigator.onLine;
  let timer: number | undefined;
  let syncing = false;
  let refreshList = () => {};
  let backoff = 1000;
  async function call(
    path: string,
    method = 'GET',
    body?: object,
    key?: string,
    pending?: string[],
  ) {
    try {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
      return await request(path, method, csrf, body, key, timeout, pending);
    } catch (error) {
      if (error instanceof ApiError && [401, 403].includes(error.status)) expired();
      throw error;
    }
  }
  async function send(task: Pick<Task, 'title' | 'priority'>, key: string) {
    const { data } = await call(
      'tasks',
      'POST',
      { title: task.title, priority: task.priority },
      key,
    );
    if (!isTask(data)) throw new Error('Missing task confirmation.');
  }

  function schedule(ms: number) {
    if (timer !== undefined || syncing || !connected || signal.aborted) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      void sync();
    }, ms);
  }
  // Serialize sends across tabs. The server receipt is authoritative even if
  // a browser closes between the commit and removal from IndexedDB.
  async function sync() {
    if (syncing || !connected || signal.aborted) return;
    syncing = true;
    let next = 1000;
    try {
      await navigator.locks.request(
        'taskforce-sync:' + owner,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) return;
          const entries = (await queue.rows()).filter((e) => !e.failed);
          if (!entries.length) {
            next = -1;
            return;
          }
          const entry = entries.sort((a, b) => a.retryAt - b.retryAt)[0];
          next = Math.max(queue.blockedUntil(entries), entry.retryAt) - Date.now();
          if (next > 0) return;
          const task = await queue.task(entry);
          if (!connected || signal.aborted) return;
          if (task.syncError) {
            await queue.defer(entry.key, 0, true);
            next = 0;
            return;
          }
          try {
            await send(task, entry.key);
          } catch (error) {
            if (signal.aborted) return;
            const permanent =
              error instanceof ApiError && [400, 409, 413, 415, 422].includes(error.status);
            next = permanent
              ? 0
              : Math.max(backoff, error instanceof ApiError ? error.retryAfter : 0);
            if (!permanent) backoff = Math.min(backoff * 2, 30000);
            const until = Date.now() + next;
            await queue.defer(
              entry.key,
              until,
              permanent,
              error instanceof ApiError && error.status === 429 ? until : 0,
            );
            return;
          }
          await queue.remove([entry.key]);
          backoff = 1000;
          next = 100;
        },
      );
    } catch {
      next = 10000;
    } finally {
      syncing = false;
      if (connected && !signal.aborted && next >= 0) {
        schedule(next);
        refreshList();
      }
    }
  }
  return {
    discard: (key) => queue.remove([key]),
    async read() {
      if (!connected && !offline) return null;
      const entries = await queue.rows().catch(() => []);
      const pending = await Promise.all(entries.map(queue.task));
      pending.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (!connected) return { tasks: pending, offline: true, revision: expected };
      let response;
      try {
        response = await call(
          'tasks',
          'GET',
          undefined,
          undefined,
          entries.map((e) => e.key),
        );
      } catch (error) {
        if (signal.aborted || error instanceof ApiError) throw error;
        schedule(1000);
        return { tasks: pending, offline: true, revision: expected };
      }
      const { data, headers } = response;
      const version = headers.get('X-Revision');
      if (!Array.isArray(data) || !data.every(isTask) || !version || !/^[0-9]+$/.test(version))
        throw new Error('Unable to verify the task list.');
      const revision = BigInt(version);
      if (!connected || revision < expected) return null;
      expected = revision;
      const confirmed = new Set(headers.get('X-Confirmed-Keys')?.split(','));
      const done = entries.filter((e) => confirmed.has(e.key)).map((e) => e.key);
      if (done.length) await queue.remove(done);
      const waiting = pending.filter((task) => !confirmed.has(task.id));
      if (waiting.some((task) => !task.syncError)) schedule(0);
      return { tasks: [...waiting, ...data], revision };
    },
    async write(op) {
      if (op.kind === 'delete') {
        await call('tasks/' + encodeURIComponent(op.id), 'DELETE');
        return;
      }
      if (op.kind === 'create') {
        let blockedUntil = connected ? queue.blockedUntil(await queue.rows().catch(() => [])) : 0;
        let delay = Math.max(0, blockedUntil - Date.now());
        if (!delay && connected && navigator.onLine) {
          try {
            await send(op, op.key);
            return;
          } catch (error) {
            if (signal.aborted) throw error;
            if (error instanceof ApiError) {
              if (error.status !== 429) throw error;
              delay = error.retryAfter || 1000;
              blockedUntil = Date.now() + delay;
            } else delay = 1000;
          }
        }
        signal.throwIfAborted();
        await queue.add(op, Date.now() + delay, blockedUntil);
        schedule(delay);
        return;
      }
      const { data } = await call('tasks/' + encodeURIComponent(op.id), 'PATCH', op.changes);
      if (!isTask(data)) throw new Error('Check your tasks before retrying.');
    },
    watch(refresh, hide) {
      refreshList = refresh;
      const unsubscribe = queue.listen(refresh);
      let source: EventSource | undefined;
      let lease: number;
      let reconnect: number;
      let stopped = false;
      let delay = 1000;
      let generation = 0;
      function blank() {
        connected = false;
        clearTimeout(timer);
        timer = undefined;
        generation++;
        source?.close();
        clearTimeout(lease);
        clearTimeout(reconnect);
        hide();
      }
      function retry() {
        offline = true;
        blank();
        if (!stopped && navigator.onLine) {
          reconnect = window.setTimeout(connect, delay);
          delay = Math.min(delay * 2, 15000);
        }
      }
      function renew() {
        clearTimeout(lease);
        lease = window.setTimeout(retry, 60000);
      }
      async function connect() {
        if (stopped || signal.aborted) return;
        blank();
        const attempt = generation;
        try {
          const current = await session(signal);
          if (stopped || signal.aborted || attempt !== generation) return;
          if (current.user?.id !== owner || current.csrf !== csrf) {
            expired();
            return;
          }
          source?.close();
          source = new EventSource('/api/events');
          renew();

          function receive(event: MessageEvent<string>) {
            if (attempt !== generation || signal.aborted) return;
            try {
              const value: unknown = JSON.parse(event.data);
              if (!record(value) || value.ownerId !== owner || event.type === 'logout') {
                blank();
                expired();
                return;
              }
              if (typeof value.revision !== 'string' || !/^\d+$/.test(value.revision)) {
                retry();
                return;
              }
              const revision = BigInt(value.revision);
              const changed = revision > expected;
              if (changed) expected = revision;
              delay = 1000;
              renew();
              if (event.type === 'ready') {
                connected = true;
                offline = false;
              }
              if (changed || event.type === 'ready') refresh();
            } catch {
              retry();
            }
          }
          for (const name of ['ready', 'changed', 'heartbeat', 'logout']) {
            source.addEventListener(name, receive);
          }
          source.onerror = () => {
            if (attempt === generation) retry();
          };
        } catch {
          if (attempt === generation) retry();
        }
      }
      function visibility() {
        if (document.visibilityState === 'visible') void connect();
      }
      function disconnect() {
        offline = true;
        blank();
      }
      window.addEventListener('offline', disconnect);
      window.addEventListener('online', connect);
      document.addEventListener('visibilitychange', visibility);
      const interval = setInterval(() => {
        if (source?.readyState === EventSource.OPEN) refresh();
      }, 45000);
      void connect();
      return () => {
        stopped = true;
        blank();
        clearInterval(interval);
        unsubscribe();
        window.removeEventListener('offline', disconnect);
        window.removeEventListener('online', connect);
        document.removeEventListener('visibilitychange', visibility);
      };
    },
  };
}
