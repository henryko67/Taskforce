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

function isTask(value: unknown): value is Task {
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

const invalidResponse = 'Unexpected server response. Reload tasks to check your changes.';

async function request(method: string, path = '', body?: object): Promise<unknown> {
  const response = await fetch('/api/tasks' + path, {
    method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }).catch(() => {
    throw new Error('Could not reach the server. Reload tasks to check your changes.');
  });
  if (response.status === 204 && method === 'DELETE') return;
  const data: unknown = await response.json().catch(() => null);
  if (
    !response.ok &&
    data &&
    typeof data === 'object' &&
    'message' in data &&
    typeof data.message === 'string'
  )
    throw new Error(data.message);
  if (response.status !== (method === 'POST' ? 201 : 200) || method === 'DELETE')
    throw new Error(invalidResponse);
  return data;
}

export async function listTasks(): Promise<Task[]> {
  const data = await request('GET');
  if (!Array.isArray(data) || !data.every(isTask)) throw new Error(invalidResponse);
  return data;
}

export async function createTask(title: string, priority: Priority): Promise<Task> {
  const data = await request('POST', '', { title, priority });
  if (!isTask(data)) throw new Error(invalidResponse);
  return data;
}

export async function patchTask(
  id: string,
  changes: Pick<Task, 'title' | 'priority'> | Pick<Task, 'completed'>,
): Promise<Task> {
  const data = await request('PATCH', '/' + encodeURIComponent(id), changes);
  if (!isTask(data) || data.id !== id) throw new Error(invalidResponse);
  return data;
}

export async function deleteTask(id: string): Promise<void> {
  await request('DELETE', '/' + encodeURIComponent(id));
}
