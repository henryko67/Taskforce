export const priorities = ['low', 'medium', 'high'] as const;
export type Priority = (typeof priorities)[number];
export interface Task {
  id: string;
  title: string;
  completed: boolean;
  priority: Priority;
  createdAt: string;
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
}
export interface Store {
  read: () => Promise<Snapshot | null>;
  write: (op: Write) => Promise<void>;
  watch: (refresh: () => void, hide: () => void) => () => void;
}
export type Session = { csrf: string; user: { id: string; email: string } | null };
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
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
) {
  const response = await fetch('/api/' + path, {
    method,
    cache: 'no-store',
    signal,
    headers: {
      ...(csrf && { 'X-CSRF-Token': csrf }),
      ...(body && { 'Content-Type': 'application/json' }),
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
    if (record(user) && typeof user.id === 'string' && typeof user.email === 'string')
      return { user: { id: user.id, email: user.email }, csrf };
  }
  throw new Error('Could not verify your session.');
}

export function accountStore(
  owner: string,
  csrf: string,
  signal: AbortSignal,
  expired: () => void,
): Store {
  let expected = 0n;
  let connected = false;
  async function call(path: string, method = 'GET', body?: object, key?: string) {
    try {
      return await request(path, method, csrf, body, key, signal);
    } catch (error) {
      if (error instanceof ApiError && [401, 403].includes(error.status)) expired();
      throw error;
    }
  }
  return {
    async read() {
      if (!connected) return null;
      const { data, headers } = await call('tasks');
      const version = headers.get('X-Revision');
      if (!Array.isArray(data) || !data.every(isTask) || !version || !/^[0-9]+$/.test(version))
        throw new Error('Unable to verify the task list.');
      const revision = BigInt(version);
      // A newer event may have arrived while this snapshot was in flight.
      if (!connected || revision < expected) return null;
      expected = revision;
      return { tasks: data, revision };
    },
    async write(op) {
      if (op.kind === 'delete') {
        await call('tasks/' + encodeURIComponent(op.id), 'DELETE');
        return;
      }
      const { data } =
        op.kind === 'create'
          ? await call('tasks', 'POST', { title: op.title, priority: op.priority }, op.key)
          : await call('tasks/' + encodeURIComponent(op.id), 'PATCH', op.changes);
      if (!isTask(data)) throw new Error('Check your tasks before retrying.');
    },
    watch(refresh, hide) {
      let source: EventSource | undefined;
      let lease: number;
      let reconnect: number;
      let stopped = false;
      let delay = 1000;
      let generation = 0;
      function blank() {
        connected = false;
        generation++;
        source?.close();
        clearTimeout(lease);
        clearTimeout(reconnect);
        hide();
      }
      function retry() {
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
          if (!current.user || current.csrf !== csrf) {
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
              if (event.type === 'ready') connected = true;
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
      window.addEventListener('offline', blank);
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
        window.removeEventListener('offline', blank);
        window.removeEventListener('online', connect);
        document.removeEventListener('visibilitychange', visibility);
      };
    },
  };
}
