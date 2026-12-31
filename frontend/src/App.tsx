import { useState, useEffect, useRef, type SubmitEvent } from 'react';
import {
  ArrowDownWideNarrow,
  CalendarDays,
  Check,
  CheckCheck,
  CloudOff,
  ChevronDown,
  Ellipsis,
  Pencil,
  Inbox,
  Plus,
  Trash2,
  Moon,
  Sun,
} from 'lucide-react';
import {
  priorities,
  isPriority,
  type Priority as Level,
  type Task,
  type Store,
  type Write,
  type Changes,
  request,
  session,
  accountStore,
  ApiError,
} from './api.js';
import { Conflict } from './Conflict.js';
import { Access, ImportOffer, type Account } from './Access.js';
import { broadcast, discardGuest, listen } from './guest.js';
import runner from './runner.svg';

const filters = ['All', 'Active', 'Completed'];
const date = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

function ThemeToggle() {
  const root = document.documentElement;
  const [dark, setDark] = useState(root.dataset.theme === 'dark');

  useEffect(() => {
    if (root.dataset.explicitTheme) return;
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!media) return;
    function sync() {
      if (root.dataset.explicitTheme) return;
      root.dataset.theme = media.matches ? 'dark' : 'light';
      setDark(media.matches);
    }
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [root]);

  function toggle() {
    const theme = dark ? 'light' : 'dark';
    root.dataset.theme = theme;
    root.dataset.explicitTheme = 'true';
    setDark(!dark);
    try {
      localStorage.setItem('taskforce-theme', theme);
    } catch {
      // The chosen theme is still active for this page.
    }
  }
  const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
  return (
    <button
      className="theme-toggle"
      type="button"
      onClick={toggle}
      aria-label={label}
      title={label}
    >
      {dark ? <Sun size={18} /> : <Moon size={18} />}
    </button>
  );
}

function Priority({
  value,
  change,
  edit = false,
  disabled,
}: {
  value: Level;
  edit?: boolean;
  change?: (level: Level) => void;
  disabled?: boolean;
}) {
  return (
    <span className={'priority ' + value + (change ? ' picker' : '')}>
      <span className="bars" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      {value}
      {change && (
        <>
          <ChevronDown size={14} />
          <select
            aria-label={edit ? 'Edit priority' : 'Priority'}
            disabled={disabled}
            value={value}
            onChange={(e) => {
              if (isPriority(e.target.value)) change(e.target.value);
            }}
          >
            {priorities.map((p) => (
              <option key={p} value={p}>
                {p.charAt(0).toUpperCase() + p.slice(1)}
              </option>
            ))}
          </select>
        </>
      )}
    </span>
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Could not update tasks. Please try again.';
}

function validateTitle(value: string): { title: string } | { error: string } {
  const title = value.replace(/^ +| +$/g, '');
  if (!title || Array.from(title).length > 200)
    return { error: 'Enter a task title between 1 and 200 characters.' };
  if (/[^\p{L}\p{Nd} ]/u.test(title)) return { error: 'Use only letters, digits and spaces.' };
  return { title };
}

function Actions({
  task,
  busy,
  remove,
  edit,
}: {
  task: Task;
  busy: boolean;
  remove: () => void;
  edit: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  function dismiss() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <div
      className="actions"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') dismiss();
      }}
    >
      <button
        ref={trigger}
        aria-label={'Actions for ' + task.title}
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis size={21} />
      </button>
      {open && !busy && (
        <div className="popup">
          <button
            onClick={() => {
              dismiss();
              edit();
            }}
          >
            <Pencil size={16} /> Edit
          </button>
          <button
            className="delete"
            onClick={() => {
              dismiss();
              remove();
            }}
          >
            <Trash2 size={16} /> Delete
          </button>
        </div>
      )}
    </div>
  );
}

// Keep the reviewed version even if a live update moves or removes its row.
function EditDialog({
  task,
  cacheError,
  close,
  saveChanges,
}: {
  task: Task;
  cacheError?: string;
  close: () => void;
  saveChanges: (changes: Changes) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(task.title);
  const [priority, setPriority] = useState(task.priority);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || cacheError) return;
    const result = validateTitle(title);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    setSaving(true);
    setError('');
    try {
      await saveChanges({ title: result.title, priority });
      dialog.current?.close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      onClose={close}
      aria-label="Edit task"
      ref={dialog}
      onCancel={(event) => {
        if (saving) event.preventDefault();
      }}
    >
      <h2>Edit task</h2>
      <form className="edit" onSubmit={save}>
        <input
          aria-label="Edit title"
          disabled={saving || !!cacheError}
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
            setError('');
          }}
        />
        <Priority edit value={priority} change={setPriority} disabled={saving || !!cacheError} />
        <button type="button" disabled={saving} onClick={() => dialog.current?.close()}>
          Cancel
        </button>
        <button className="primary" disabled={saving || !!cacheError}>
          Save
        </button>
      </form>
      {(cacheError || error) && <div role="alert">{cacheError || error}</div>}
    </dialog>
  );
}

type Workspace = {
  store: Store;
  account?: Account;
  temporary?: boolean;
  signal: AbortSignal;
  exit: (all?: boolean) => void;
  expired: () => void;
};
function Tasks({ store, account, temporary, signal, exit, expired }: Workspace) {
  const [editing, setEditing] = useState<Task | null>(null);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [error, setError] = useState('');
  const [validation, setValidation] = useState('');
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('All');
  const [sort, setSort] = useState('newest');
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState<Level>('medium');

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const revision = useRef(-1n);
  const generation = useRef(0);
  const attempt = useRef<Extract<Write, { kind: 'create' }> | null>(null);
  const [available, setAvailable] = useState(!account);
  const [offline, setOffline] = useState(false);
  const [cacheError, setCacheError] = useState<string>();
  // Local queue changes can share the same server revision.
  const requested = useRef(0);
  const applied = useRef(0);

  async function load() {
    const epoch = generation.current;
    const sequence = ++requested.current;
    try {
      const snapshot = await store.read();
      if (
        !snapshot ||
        signal.aborted ||
        epoch !== generation.current ||
        sequence < applied.current ||
        (!snapshot.offline && snapshot.revision < revision.current)
      )
        return;
      applied.current = sequence;
      if (!snapshot.offline) revision.current = snapshot.revision;
      setOffline(Boolean(snapshot.offline));
      setCacheError(snapshot.cacheError);
      setTasks(snapshot.tasks);
      setAvailable(true);
    } catch (err) {
      if (epoch === generation.current && sequence > applied.current && !signal.aborted)
        setError(errorMessage(err));
    }
  }
  useEffect(() => {
    let queued = false;
    function refresh() {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!signal.aborted) void load();
      });
    }
    const stop = store.watch(refresh, () => {
      generation.current++;
      setAvailable(false);
      setTasks(null);
      refresh();
    });
    return () => {
      generation.current++;
      stop();
    };
  }, [store]);

  async function write(op: Write) {
    try {
      await store.write(op);
    } finally {
      if (!signal.aborted) await load();
    }
  }
  function add(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const result = validateTitle(title);
    if ('error' in result) {
      setValidation(result.error);
      return;
    }
    void run(async () => {
      if (
        !attempt.current ||
        attempt.current.title !== result.title ||
        attempt.current.priority !== priority
      ) {
        attempt.current = {
          kind: 'create',
          key: crypto.randomUUID(),
          title: result.title,
          priority,
        };
      }
      await write(attempt.current);
      attempt.current = null;
      setFilter('All');
      setTitle('');
      setPriority('medium');
    });
  }

  function unsynced(task: Task) {
    return !!(task.pending || task.draft || task.deleting || task.restoring || task.syncError);
  }
  function editDisabled(task: Task) {
    return !!(
      busy ||
      cacheError ||
      task.pending ||
      task.deleting ||
      task.restoring ||
      task.conflict
    );
  }
  function update(task: Task, remove = false) {
    if (!tasks || editDisabled(task)) return;
    void run(() =>
      write(
        remove
          ? { kind: 'delete', task, id: task.id }
          : { kind: 'patch', task, id: task.id, changes: { completed: !task.completed } },
      ),
    );
  }
  function resetCache() {
    if (
      !window.confirm(
        'Reset the local cache? Unsynced edits and deletions will be lost. Newly created tasks will be kept.',
      )
    )
      return;
    void run(async () => {
      await store.resetCache?.();
      if (!signal.aborted) await load();
    });
  }
  function resolveConflict(task: Task, choice: 'mine' | 'server') {
    if (offline || cacheError || !store.resolve) return;
    void run(async () => {
      try {
        await store.resolve?.(task, choice);
      } finally {
        if (!signal.aborted) await load();
      }
    });
  }
  const conflicts = tasks?.filter((task) => task.conflict) ?? [];
  const listed = tasks?.filter((task) => !task.conflict) ?? [];
  const total = listed.length;
  const done = listed.filter((task) => task.completed).length;
  const visible = listed.filter(
    (task) => filter === 'All' || task.completed === (filter === 'Completed'),
  );
  if (sort === 'oldest') visible.reverse();
  if (sort === 'priority')
    visible.sort((a, b) => priorities.indexOf(b.priority) - priorities.indexOf(a.priority));
  const disabled = busy || !tasks || (offline && !!cacheError);
  return (
    <>
      <main className="wrap">
        {editing && (
          <EditDialog
            task={editing}
            cacheError={cacheError}
            close={() => setEditing(null)}
            saveChanges={(changes) =>
              write({ kind: 'patch', id: editing.id, task: editing, changes })
            }
          />
        )}
        <div className="account-bar">
          <span>
            {account
              ? available
                ? account.user.email
                : 'Checking connection…'
              : temporary
                ? 'Temporary list · Unsaved'
                : 'Guest · This browser only'}
          </span>
          {account ? (
            <>
              <button onClick={() => exit(true)}>Sign out everywhere</button>
              <button className="secondary" onClick={() => exit()}>
                Sign out
              </button>
            </>
          ) : (
            <button className="secondary" onClick={() => exit()}>
              Sign in
            </button>
          )}
        </div>
        {available ? (
          <>
            {cacheError && (
              <div role="alert" className="cache-warning">
                <div>
                  <strong>Local edit cache unavailable</strong>
                  <p>{cacheError}</p>
                  <p>
                    {offline
                      ? 'Reconnect to view server tasks or add new ones.'
                      : 'You can still view server tasks and add new ones.'}{' '}
                    Editing and deleting are paused.
                  </p>
                </div>
                {store.resetCache && (
                  <button className="secondary" disabled={busy} onClick={resetCache}>
                    Reset local cache
                  </button>
                )}
              </div>
            )}
            {offline && !cacheError && (
              <div className="offline" role="status">
                <CloudOff size={18} aria-hidden="true" />
                <span>
                  Offline. Your changes will sync when you reconnect.
                  {conflicts.length > 0 && ' Reconnect to resolve conflicts.'}
                </span>
              </div>
            )}
            {account && !offline && (
              <ImportOffer account={account} signal={signal} refresh={load} expired={expired} />
            )}
            <section className="line hero">
              <div>
                <h1>My tasks</h1>
                <div className="progress" aria-live="polite">
                  <span className="track">
                    <i style={{ width: (total ? (done / total) * 100 : 0) + '%' }} />
                  </span>
                  {done} of {total} complete
                </div>
              </div>
              <img alt="" src={runner} />
            </section>

            <form className="compose" onSubmit={add}>
              <input
                aria-label="Task title"
                value={title}
                disabled={disabled}
                aria-invalid={!!validation}
                placeholder="What needs to be done?"
                onChange={(e) => {
                  setTitle(e.target.value);
                  setValidation('');
                }}
              />
              <Priority value={priority} change={setPriority} disabled={disabled} />
              <button disabled={disabled} className="primary">
                <Plus size={19} /> Add task
              </button>
            </form>
            {validation && <div role="alert">{validation}</div>}
            {error && (
              <div role="alert" className="line">
                {error}
                <button disabled={busy} onClick={load}>
                  {tasks ? 'Reload' : 'Retry'}
                </button>
              </div>
            )}
            {conflicts.map((task) => (
              <Conflict
                key={task.id}
                task={task}
                disabled={busy || offline || !!cacheError || !store.resolve}
                resolve={(choice) => resolveConflict(task, choice)}
              />
            ))}
            <div className="line tools">
              <div className="tabs">
                {filters.map((name, i) => (
                  <button
                    key={name}
                    aria-label={name}
                    aria-pressed={filter === name}
                    onClick={() => {
                      setFilter(name);
                    }}
                  >
                    {name}
                    <span>{[total, total - done, done][i]}</span>
                  </button>
                ))}
              </div>
              <label className="sort">
                <ArrowDownWideNarrow size={17} />
                <span>{sort}</span>
                <ChevronDown size={14} />
                <select
                  value={sort}
                  aria-label="Sort tasks"
                  onChange={(e) => setSort(e.target.value)}
                >
                  <option value="newest">Newest</option>
                  <option value="oldest">Oldest</option>
                  <option value="priority">Priority</option>
                </select>
              </label>
            </div>
            {!tasks ? (
              !error && (
                <div className="empty" role="status">
                  Loading tasks…
                </div>
              )
            ) : !visible.length ? (
              <div className="empty">
                <Inbox size={34} />
                {cacheError && offline ? (
                  <h2>Reconnect to view your tasks</h2>
                ) : conflicts.length ? (
                  <h2>No other tasks in this view</h2>
                ) : (
                  <>
                    <h2>
                      {filter === 'All'
                        ? 'No tasks yet'
                        : filter === 'Active'
                          ? 'All caught up'
                          : 'No completed tasks yet'}
                    </h2>
                    {filter === 'All'
                      ? 'Add a task above to get started.'
                      : filter === 'Active'
                        ? 'No active tasks right now.'
                        : 'Check off a task to see it here.'}
                  </>
                )}
              </div>
            ) : (
              <ul>
                {visible.map((task) => (
                  <li key={task.id}>
                    <label className={task.completed ? 'task done' : 'task'}>
                      <input
                        type="checkbox"
                        aria-label={task.title}
                        checked={task.completed}
                        aria-describedby={unsynced(task) ? 'sync-' + task.id : undefined}
                        disabled={editDisabled(task)}
                        onChange={() => update(task)}
                      />
                      <Check className="tick" strokeWidth={3} size={15} />
                      <span>
                        <span className="task-title">{task.title}</span>
                        {unsynced(task) && (
                          <small className="sync-state" id={'sync-' + task.id}>
                            {task.deleting && <span>Deletion pending </span>}
                            {task.restoring && <span>Restoration pending </span>}
                            <span>(not synced)</span>
                            {task.syncError && <span role="alert">{task.syncError}</span>}
                          </small>
                        )}
                      </span>
                    </label>
                    <Priority value={task.priority} />

                    {task.syncError && store.discard ? (
                      <button
                        disabled={busy || !!(cacheError && task.draft)}
                        onClick={() => {
                          if (window.confirm('Discard this unsynced local copy?'))
                            void run(async () => {
                              await store.discard?.(task.id, task.draft);
                              await load();
                            });
                        }}
                      >
                        Discard
                      </button>
                    ) : (
                      <Actions
                        task={task}
                        busy={editDisabled(task)}
                        remove={() => update(task, true)}
                        edit={() => setEditing(task)}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <div className="empty" role="status">
            {error || 'Connecting to your private list…'}
            <button onClick={() => window.location.reload()}>Reconnect</button>
          </div>
        )}
      </main>
    </>
  );
}

type Screen =
  { kind: 'loading' | 'access' | 'leaving' | 'failed' } | { kind: 'tasks'; workspace: Workspace };
// Persist only a revocation request, never credentials or account details.
// A reopened tab must finish sign-out before restoring or draining the queue.
const fenceKey = 'taskforce-signout';
function signoutFence() {
  try {
    return localStorage.getItem(fenceKey);
  } catch {
    return null;
  }
}
export function App() {
  const [screen, setScreen] = useState<Screen>({ kind: 'loading' });
  const controller = useRef(new AbortController());
  const [guestWarning, setGuestWarning] = useState(false);
  async function clearGuest() {
    try {
      await discardGuest();
      setGuestWarning(false);
    } catch {
      // Storage failures must never prevent server-side session revocation.
      setGuestWarning(true);
    }
  }
  const pending = useRef<{
    csrf?: string;
    all: boolean;
    marker: string;
    cleanup?: Promise<void>;
  } | null>(null);
  function clear() {
    controller.current.abort();
    controller.current = new AbortController();
  }
  function close() {
    clear();
    setScreen({ kind: 'access' });
  }
  function open(account: Account) {
    clear();
    const signal = controller.current.signal;
    const expired = () => {
      if (!signal.aborted) close();
    };
    const store = accountStore(account.user, account.csrf, signal, expired);
    setScreen({
      kind: 'tasks',
      workspace: {
        account,
        store,
        signal,
        expired,
        exit: (all = false) => {
          if (signal.aborted) return;
          const marker = (all ? 'all:' : 'one:') + account.user.sessionTag;
          try {
            localStorage.setItem(fenceKey, marker);
          } catch {
            /* In-memory logout still works when storage is blocked. */
          }
          pending.current = { csrf: account.csrf, all, marker, cleanup: clearGuest() };
          void logout();
        },
      },
    });
  }
  async function logout() {
    const target = pending.current;
    if (!target) return;
    clear();
    setScreen({ kind: 'leaving' });
    try {
      if (!target.csrf) {
        const current = await session(controller.current.signal);
        if (pending.current !== target) return;
        if (current.user && target.marker.split(':')[1] !== current.user.sessionTag) {
          // A sibling signed in with a new cookie. Never apply an old
          // sign-out-everywhere request to this session.
          if (signoutFence() === target.marker) localStorage.removeItem(fenceKey);
          pending.current = null;
          open({ user: current.user, csrf: current.csrf });
          return;
        }
        if (current.user && signoutFence() === target.marker) target.csrf = current.csrf;
      }
      if (target.csrf) {
        broadcast('reset');
        await request(target.all ? 'session/all' : 'session', 'DELETE', target.csrf);
      }
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        if (pending.current === target) setScreen({ kind: 'failed' });
        return;
      }
    }
    await target.cleanup;
    if (pending.current === target) {
      if (signoutFence() === target.marker) localStorage.removeItem(fenceKey);
      pending.current = null;
      close();
    }
  }
  async function restore() {
    const marker = signoutFence();
    if (marker) {
      pending.current = { marker, all: marker.startsWith('all:') };
      await logout();
      return;
    }
    clear();
    const signal = controller.current.signal;
    setScreen({ kind: 'loading' });
    try {
      const current = await session(signal);
      if (signal.aborted) return;
      if (current.user) open({ user: current.user, csrf: current.csrf });
      else close();
    } catch {
      if (!signal.aborted) close();
    }
  }
  useEffect(() => {
    const unlisten = listen((type) => {
      if (pending.current) return;
      if (type === 'login') void restore();
      if (type === 'reset') close();
    });
    function hide() {
      clear();
      setScreen({ kind: 'loading' });
    }
    function show(event: PageTransitionEvent) {
      if (event.persisted) {
        if (pending.current) void logout();
        else void restore();
      }
    }
    function retry() {
      if (pending.current) void logout();
      else if (signoutFence()) void restore();
    }
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    window.addEventListener('online', retry);
    void restore();
    return () => {
      unlisten();
      clear();
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
      window.removeEventListener('online', retry);
    };
  }, []);
  return (
    <>
      <header>
        <div className="wrap line">
          <div className="brand">
            <CheckCheck size={33} strokeWidth={3} />
            Taskforce
          </div>
          <div className="header-tools">
            <span className="date">
              <CalendarDays size={16} />
              {date.format(new Date())}
            </span>
            <ThemeToggle />
          </div>
        </div>
      </header>
      {guestWarning && screen.kind === 'access' && (
        <p role="alert">Could not clear guest storage. Guest tasks may still be on this browser.</p>
      )}
      {screen.kind === 'access' ? (
        <Access
          signal={controller.current.signal}
          enter={(account) => {
            broadcast('login');
            open(account);
          }}
          close={close}
          guest={(store, temporary) =>
            setScreen({
              kind: 'tasks',
              workspace: {
                store,
                temporary,
                signal: controller.current.signal,
                expired: close,
                exit: close,
              },
            })
          }
        />
      ) : screen.kind === 'tasks' ? (
        <Tasks {...screen.workspace} />
      ) : (
        <main className="wrap">
          <div className="empty">
            {screen.kind === 'failed' ? (
              <>
                <p role="alert">Sign-out is incomplete. Reconnect to finish signing out.</p>
                <button onClick={logout}>Retry sign out</button>
              </>
            ) : screen.kind === 'leaving' ? (
              'Signing out…'
            ) : (
              'Checking session…'
            )}
          </div>
        </main>
      )}
    </>
  );
}
