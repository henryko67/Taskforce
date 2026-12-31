import { taskRecords, listen, type Draft, type State } from './task-records.js';
import type { Task, Write } from './api.js';

type Mutation = Exclude<Write, { kind: 'create' }>;
const stale = () => new Error('This task changed. Review the latest versions and try again.');
function equal(left: Task, right: Task) {
  return (
    left.title === right.title &&
    left.priority === right.priority &&
    left.completed === right.completed
  );
}

function serverTask(state: State, id: string) {
  return state.tasks.find((row) => row.id === id);
}
function conflict(draft: Draft, server?: Task) {
  return !draft.restore && draft.base.version !== server?.version;
}
function overlay(state: State) {
  const rows = new Map(state.tasks.map((task) => [task.id, task]));
  for (const draft of state.drafts) {
    const server = rows.get(draft.base.id);
    rows.set(draft.base.id, {
      ...draft.local,
      draft: draft.token,
      deleting: draft.deleting,
      restoring: draft.restore,
      syncError: draft.failure,
      ...(conflict(draft, server) && { conflict: { base: draft.base, server: server ?? null } }),
    });
  }
  return [...rows.values()];
}

type UploadResult = { saved: Task | null } | { retry: number; failure?: string };
export type EditUpload = (draft: Draft) => Promise<UploadResult>;

function eligible(state: State) {
  return state.drafts
    .filter((d) => !d.failure && !conflict(d, serverTask(state, d.base.id)))
    .sort((a, b) => (a.retryAt ?? 0) - (b.retryAt ?? 0));
}
export function taskCache(owner: string, secret: string, signal: AbortSignal) {
  const { lock, locked, reset } = taskRecords(owner, secret, signal);

  function restoreKeys() {
    return locked((state) =>
      state.drafts
        .filter((d) => d.restore)
        .map((d) => d.token)
        .slice(0, 100),
    );
  }
  function snapshot(tasks?: Task[], revision?: bigint, restored = new Set<string>()) {
    return locked((state) => {
      if (tasks && revision !== undefined && revision >= BigInt(state.revision)) {
        state.tasks = tasks;
        state.revision = String(revision);
        // Reconcile a lost response or two devices arriving at the same result.
        state.drafts = state.drafts.filter((d) => {
          if (d.restore) return !restored.has(d.token);
          const remote = serverTask(state, d.base.id);
          if (d.deleting) return !!remote;
          if (!remote || !equal(remote, d.local)) return true;
          return d.attempted && remote.version === d.base.version;
        });
      }
      return {
        tasks: overlay(state),
        revision: BigInt(state.revision),
        next: eligible(state).map((d) => d.retryAt ?? 0)[0],
      };
    });
  }

  function edit(op: Mutation) {
    return locked(
      (state) => {
        const previous = state.drafts.find((d) => d.base.id === op.id);
        if (
          previous?.token !== op.task.draft ||
          previous?.restore ||
          previous?.deleting ||
          op.task.conflict ||
          !op.task.version
        )
          throw stale();
        const base = previous?.base ?? op.task;
        const local = { ...(previous?.local ?? base), ...(op.kind === 'patch' ? op.changes : {}) };
        state.drafts = state.drafts.filter((d) => d !== previous);
        if (op.kind === 'delete' || previous?.attempted || !equal(base, local)) {
          state.drafts.push({
            base,
            local,
            token: crypto.randomUUID(),
            deleting: op.kind === 'delete',
            attempted: previous?.attempted,
          });
        }
      },
      true,
      op.id,
    );
  }

  function resolve(task: Task, choice: 'mine' | 'server') {
    return locked(
      (state) => {
        const draft = state.drafts.find((d) => d.token === task.draft);
        const remote = serverTask(state, task.id);
        if (!draft || !task.conflict || remote?.version !== task.conflict.server?.version)
          throw stale();
        if (choice === 'server') state.drafts = state.drafts.filter((d) => d !== draft);
        else {
          if (remote) draft.base = remote;
          else draft.restore = true;
          draft.retryAt = 0;
          draft.attempted = false;
          draft.failure = undefined;
          draft.attempts = 0;
          draft.token = crypto.randomUUID();
        }
      },
      true,
      task.id,
    );
  }

  // Network requests have a separate lock: a slow POST must never prevent
  // another tab saving edits. Only acknowledge the token actually sent.
  function flush(send: EditUpload) {
    return navigator.locks.request(lock + ':upload', { signal }, async () => {
      const draft = await locked((state) => {
        const first = eligible(state)[0];
        if (!first || (first.retryAt ?? 0) > Date.now()) return;
        first.attempted = true;
        return first;
      });
      if (!draft) return;
      const result = await send(draft);
      await locked(
        (state) => {
          const current = state.drafts.find((d) => d.base.id === draft.base.id);
          if (!current) return;
          if ('retry' in result) {
            if (current.token !== draft.token) return;
            current.retryAt = Date.now() + result.retry;
            current.failure = result.failure;
            current.attempts = (current.attempts ?? 0) + 1;
            return;
          }
          if (current.token === draft.token)
            state.drafts = state.drafts.filter((d) => d !== current);
          else if (result.saved && current.base.version === draft.base.version) {
            // A subsequent edit already includes the change we just confirmed.
            current.base = result.saved;
            current.local.version = result.saved.version;
            current.attempted = false;
          }
          // The connection can drop after acknowledgment and before the
          // next GET. Keep the confirmed row without undoing a newer SSE read.
          const remote = serverTask(state, draft.base.id);
          if (remote && remote.version === draft.base.version && !draft.restore) {
            if (result.saved) Object.assign(remote, result.saved);
            else state.tasks = state.tasks.filter((task) => task !== remote);
            // Each successful mutation advances the owner revision at least once.
            // Older in-flight GETs must not reinstate the previous version.
            state.revision = String(BigInt(state.revision) + 1n);
          }
        },
        true,
        draft.base.id,
      );
    });
  }
  function discard(id: string, token: string) {
    return locked(
      (state) => {
        state.drafts = state.drafts.filter((d) => d.token !== token || !d.failure);
      },
      true,
      id,
    );
  }
  return { snapshot, edit, resolve, flush, listen, restoreKeys, discard, reset };
}
