import type { Pool, PoolClient, Notification } from 'pg';
import type { Express, Response } from 'express';
import { digest, lookup } from './session.js';
import { HttpError } from './http.js';

type Stream = {
  res: Response;
  ownerId: string;
  key: string;
  active: boolean;
  revoked: boolean;
  checking: boolean;
};

function emit(stream: Stream, event: string, revision?: string) {
  const data = JSON.stringify({ ownerId: stream.ownerId, revision });
  if (!stream.res.write('event: ' + event + '\ndata: ' + data + '\n\n')) stream.res.destroy();
}

export function events(app: Express, pool: Pool): void {
  const streams = new Set<Stream>();
  let listener: PoolClient | undefined;
  let connecting: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  function stop() {
    clearInterval(timer);
    timer = undefined;
    const client = listener;
    listener = undefined;
    if (client) {
      client.off('notification', notify);
      client.release(true);
    }
  }

  function disconnect() {
    for (const stream of streams) stream.res.end();
    streams.clear();
    stop();
  }
  app.locals.closeEvents = () => {
    closed = true;
    disconnect();
  };

  function notify({ channel, payload }: Notification) {
    if (!payload) return;
    const [id, revision] = payload.split(':');
    for (const stream of streams) {
      if (stream.res.writableEnded) continue;
      if (channel === 'todo_logout' && stream.key === id) {
        // A logout can arrive while the initial session query is in flight.
        stream.revoked = true;
        if (stream.active) {
          emit(stream, 'logout');
          stream.res.end();
        }
      } else if (stream.active && channel === 'todo_changed' && stream.ownerId === id) {
        emit(stream, 'changed', revision);
      }
    }
  }

  async function refresh(stream: Stream, initial = false) {
    if (stream.checking) return;
    stream.checking = true;
    try {
      const session = await lookup(pool, stream.key);
      if (!streams.has(stream) || stream.res.writableEnded) return;
      if (!session || stream.revoked) {
        emit(stream, 'logout');
        stream.res.end();
      } else {
        stream.active = true;
        emit(stream, initial ? 'ready' : 'heartbeat', session.revision);
      }
    } catch {
      stream.res.end();
    } finally {
      stream.checking = false;
    }
  }

  async function listen() {
    const client = await pool.connect();
    if (!streams.size) return client.release(true);
    listener = client;
    const lost = () => {
      // Closing EventSource triggers a fresh subscription and snapshot after failure.
      if (listener === client) disconnect();
    };
    client.on('error', lost);
    client.once('end', lost);
    client.on('notification', notify);
    try {
      await client.query('LISTEN todo_changed; LISTEN todo_logout');
      if (listener === client) {
        timer = setInterval(() => {
          for (const stream of streams) if (stream.active) void refresh(stream);
        }, 20000);
        timer.unref();
      }
    } catch (error) {
      lost();
      throw error;
    }
  }

  app.get('/api/events', async (req, res) => {
    const key = digest(req);
    if (closed || streams.size >= 1000 || [...streams].filter((s) => s.key === key).length >= 12)
      throw new HttpError(429, 'RATE_LIMIT', 'Too many streams.');
    const stream: Stream = {
      res,
      key,
      ownerId: res.locals.ownerId,
      active: false,
      revoked: false,
      checking: false,
    };
    streams.add(stream);
    res.once('close', () => {
      streams.delete(stream);
      if (!streams.size && !connecting) stop();
    });
    if (!listener && !connecting) {
      connecting = listen().finally(() => {
        connecting = undefined;
        if (!streams.size) stop();
      });
    }
    await connecting;
    if (!streams.has(stream) || !listener) return res.end();
    res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    await refresh(stream, true);
  });
}
