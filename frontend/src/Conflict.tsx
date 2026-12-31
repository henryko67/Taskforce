import { GitCompareArrows } from 'lucide-react';
import type { Task } from './api.js';

type Choice = 'mine' | 'server';

function Version({ value, other }: { value: Task | null; other: Task | null }) {
  if (!value) return <p className="deleted">Deleted</p>;
  const fields = [
    ['Title', value.title, value.title !== other?.title],
    ['Priority', value.priority, value.priority !== other?.priority],
    ['Status', value.completed ? 'Completed' : 'Active', value.completed !== other?.completed],
  ] as const;
  return (
    <dl>
      {fields.map(([label, text, differs]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{differs && other ? <mark>{text}</mark> : text}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Conflict({
  task,
  disabled,
  resolve,
}: {
  task: Task;
  disabled: boolean;
  resolve: (choice: Choice) => void;
}) {
  if (!task.conflict) return null;
  const mine = task.deleting ? null : task;
  const { server } = task.conflict;
  return (
    <section className="conflict" aria-label={'Conflict for ' + task.title}>
      <h2>
        <GitCompareArrows size={20} aria-hidden="true" />
        Resolve conflict
      </h2>
      <p>
        {!server
          ? 'This task was deleted on the server. Keep mine restores it as a new task.'
          : !mine
            ? 'The server copy changed after you last saw it. Keep mine deletes the updated task.'
            : 'The highlighted fields differ. Choose one complete version to keep.'}
      </p>
      <div className="versions">
        <div>
          <h3>
            My changes <small>(not synced)</small>
          </h3>
          <Version value={mine} other={server} />
          {!mine && <p>Original title · {task.conflict.base.title}</p>}
          <button className="secondary" disabled={disabled} onClick={() => resolve('mine')}>
            Keep mine
          </button>
        </div>
        <div>
          <h3>Server</h3>
          <Version value={server} other={mine} />
          <button className="secondary" disabled={disabled} onClick={() => resolve('server')}>
            Use server
          </button>
        </div>
      </div>
      {task.syncError && <p role="alert">{task.syncError}</p>}
    </section>
  );
}
