import { useState, useEffect, type SubmitEvent } from 'react';
import {
  ArrowDownWideNarrow,
  CalendarDays,
  Check,
  CheckCheck,
  ChevronDown,
  Inbox,
  Plus,
  Trash2,
} from 'lucide-react';
import {
  priorities,
  isPriority,
  type Priority as Level,
  type Task,
  listTasks,
  createTask,
  toggleTask,
  deleteTask,
} from './api.js';
import runner from './runner.svg';

const filters = ['All', 'Active', 'Completed'];
const date = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

function Priority({
  value,
  change,
  disabled,
}: {
  value: Level;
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
            aria-label="Priority"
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

export function App() {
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

  function load() {
    return run(async () => {
      setTasks(await listTasks());
    });
  }
  useEffect(() => {
    void load();
  }, []);

  function add(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!tasks || busy) return;
    const trimmed = title.replace(/^ +| +$/g, '');
    if (!trimmed || Array.from(trimmed).length > 200) {
      setValidation('Enter a task title between 1 and 200 characters.');
      return;
    }
    if (/[^\p{L}\p{Nd} ]/u.test(trimmed)) {
      setValidation('Use only letters, digits and spaces.');
      return;
    }
    void run(async () => {
      const saved = await createTask(trimmed, priority);
      setTasks([saved, ...tasks]);
      setFilter('All');
      setTitle('');
      setPriority('medium');
    });
  }

  function update(task: Task, remove = false) {
    if (!tasks) return;
    void run(async () => {
      if (remove) {
        await deleteTask(task.id);
        setTasks(tasks.filter((item) => item.id !== task.id));
      } else {
        const saved = await toggleTask(task);
        setTasks(tasks.map((item) => (item.id === saved.id ? saved : item)));
      }
    });
  }

  const total = tasks?.length ?? 0;
  const done = tasks?.filter((task) => task.completed).length ?? 0;
  const visible = (tasks ?? []).filter(
    (task) => filter === 'All' || task.completed === (filter === 'Completed'),
  );
  if (sort === 'oldest') visible.reverse();
  if (sort === 'priority')
    visible.sort((a, b) => priorities.indexOf(b.priority) - priorities.indexOf(a.priority));
  const disabled = busy || !tasks;
  return (
    <>
      <header>
        <div className="wrap line">
          <div className="brand">
            <CheckCheck size={33} strokeWidth={3} />
            Taskforce
          </div>
          <span className="date">
            <CalendarDays size={16} />
            {date.format(new Date())}
          </span>
        </div>
      </header>
      <main className="wrap">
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
            <select value={sort} aria-label="Sort tasks" onChange={(e) => setSort(e.target.value)}>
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
                    disabled={busy}
                    onChange={() => update(task)}
                  />
                  <Check className="tick" strokeWidth={3} size={15} />
                  <span>{task.title}</span>
                </label>
                <Priority value={task.priority} />

                <button
                  className="delete"
                  disabled={busy}
                  aria-label={'Delete ' + task.title}
                  onClick={() => update(task, true)}
                >
                  <Trash2 size={18} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </main>
    </>
  );
}
