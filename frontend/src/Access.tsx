import { useEffect, useState, type SubmitEvent } from 'react';
import { ApiError, session, type Store } from './api.js';
import {
  discardGuest,
  inspectGuest,
  GuestListChanged,
  listen,
  localStore,
  temporaryStore,
  transfer,
} from './guest.js';
import { authenticate, type Intent, VerificationRequired } from './identity.js';
import runner from './runner.svg';

export type Account = {
  user: { id: string; email: string; outboxKey: string; sessionTag: string };
  csrf: string;
};
export function message(error: unknown) {
  return error instanceof Error ? error.message : 'Unable to complete this action.';
}

export function Access({
  signal,
  enter,
  guest,
  close,
}: {
  signal: AbortSignal;
  enter: (account: Account) => void;
  guest: (store: Store, temporary: boolean) => void;
  close: () => void;
}) {
  const [intent, setIntent] = useState<Intent>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const [canResend, setCanResend] = useState(false);
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [fallback, setFallback] = useState(false);

  function clearFeedback() {
    setCanResend(false);
    setError('');
    setNotice('');
    setMismatch(false);
  }
  function switchTo(mode: Intent) {
    setIntent(mode);
    setPassword('');
    setConfirmation('');
    clearFeedback();
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    void perform(intent);
  }
  async function perform(action: Intent | 'resend') {
    if (busy) return;
    if (action === 'register' && confirmation !== password) {
      setError('');
      setMismatch(true);
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { csrf } = await session(signal);
      const token = await authenticate(action, email.trim(), password, signal);
      if (signal.aborted) return;
      if (action === 'resend') {
        switchTo('login');
        setNotice('Verification email sent. Check your inbox, then sign in.');
        return;
      }
      if (!token) {
        switchTo('login');
        setNotice(
          intent === 'reset'
            ? 'Check your email for a password reset link.'
            : 'Check your email to verify your address, then sign in.',
        );
        return;
      }
      const result = await session(signal, { csrf, idToken: token, remember });
      if (result.user && !signal.aborted) enter({ user: result.user, csrf: result.csrf });
    } catch (err) {
      if (action === 'login') setCanResend(err instanceof VerificationRequired);
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  async function openLocal() {
    setBusy(true);
    try {
      const store = await localStore(close);
      if (signal.aborted) return;
      if (store) guest(store, false);
      else
        setError('Your local list is pending import. Sign in to the original account to finish.');
    } catch {
      setFallback(true);
      setError(
        'Browser storage is unavailable. A temporary list will be lost when you leave this page.',
      );
    } finally {
      setBusy(false);
    }
  }
  const login = intent === 'login';
  const reset = intent === 'reset';
  const label = login ? 'Sign in' : reset ? 'Send reset email' : 'Create account';
  return (
    <main className="wrap access">
      <section>
        <img src={runner} alt="" />
        <h1>
          Your tasks,
          <br />
          wherever you go.
        </h1>
        <p>Sign in to keep your list in sync across devices.</p>
        {document.querySelector('meta[name="local-auth"]') && (
          <p className="demo-note">
            <strong>Local demo</strong> · Use a test email and a disposable password. No emails are
            sent.
          </p>
        )}
      </section>
      <section className="access-panel">
        <h2>{reset ? 'Reset password' : label}</h2>
        <form onSubmit={submit}>
          <label>
            Email
            <input
              type="email"
              autoComplete="email"
              required
              disabled={busy}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                clearFeedback();
              }}
            />
          </label>
          {!reset && (
            <label>
              Password
              <input
                disabled={busy}
                type="password"
                required
                minLength={6}
                autoComplete={login ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  clearFeedback();
                }}
              />
            </label>
          )}
          {intent === 'register' && (
            <label>
              Confirm password
              <input
                disabled={busy}
                type="password"
                required
                autoComplete="new-password"
                value={confirmation}
                aria-invalid={mismatch}
                aria-describedby={mismatch ? 'password-mismatch' : undefined}
                onChange={(e) => {
                  setConfirmation(e.target.value);
                  clearFeedback();
                }}
              />
            </label>
          )}
          {mismatch && (
            <div id="password-mismatch" role="alert">
              Passwords do not match.
            </div>
          )}
          {login && (
            <div className="line">
              <label>
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                />{' '}
                Remember me
              </label>
              <button type="button" disabled={busy} onClick={() => switchTo('reset')}>
                Forgot password?
              </button>
            </div>
          )}
          {error && <div role="alert">{error}</div>}
          {canResend && login && (
            <button
              type="button"
              disabled={busy}
              className="secondary"
              onClick={() => perform('resend')}
            >
              Resend verification email
            </button>
          )}
          {notice && <div role="status">{notice}</div>}
          <button className="primary" disabled={busy}>
            {label}
          </button>
        </form>
        <button disabled={busy} onClick={() => switchTo(login ? 'register' : 'login')}>
          {login ? 'Register' : 'Back to sign in'}
        </button>
        <hr />
        <button disabled={busy} className="secondary" onClick={openLocal}>
          Continue as guest
        </button>
        {fallback && (
          <button onClick={() => guest(temporaryStore(), true)}>Use a temporary list</button>
        )}
        <p>
          Guest tasks stay in this browser profile. Anyone using it can open them. Clearing site
          data or ending private browsing may erase them.
        </p>
      </section>
    </main>
  );
}

type Offer = NonNullable<Awaited<ReturnType<typeof inspectGuest>>>;
export function ImportOffer({
  account,
  signal,
  refresh,
  expired,
}: {
  account: Account;
  signal: AbortSignal;
  refresh: () => void;
  expired: () => void;
}) {
  const [offer, setOffer] = useState<Offer | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [retry, setRetry] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  async function decline(info: Offer) {
    setDiscarding(true);
    setError('');
    try {
      await discardGuest(info);
      setOffer(null);
    } catch (err) {
      if (err instanceof GuestListChanged) {
        setOffer(err.preview);
        setError('Guest tasks changed. Review the updated list before deleting.');
      } else setError('Could not delete guest tasks. Please try again.');
    } finally {
      setDiscarding(false);
    }
  }
  async function send(info: Offer) {
    setBusy(true);
    setError('');
    try {
      await transfer(info, account.user.id, account.csrf, signal);
      setOffer(null);
      setDone(true);
      refresh();
    } catch (err) {
      if (err instanceof GuestListChanged) {
        setRetry(false);
        setOffer(err.preview);
        setError(
          err.preview
            ? 'Guest tasks changed. Review the updated list before importing.'
            : 'The guest list is no longer available.',
        );
        return;
      }
      if (err instanceof ApiError && [401, 403].includes(err.status)) {
        expired();
        return;
      }
      setRetry(true);
      setError('Import not confirmed. Local tasks are locked. ' + message(err));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    let active = true;
    void inspectGuest()
      .then((info) => {
        if (!active || !info || (info.owner && info.owner !== account.user.id)) return;
        setOffer(info);
        if (info.owner) void send(info);
      })
      .catch(() => setError('Could not check this browser for guest tasks.'));
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (!offer) return;
    let active = true;
    const stop = listen((type) => {
      if (type !== 'local' && type !== 'freeze') return;
      void inspectGuest()
        .then((info) => {
          if (
            active &&
            (!info ||
              info.generation !== offer.generation ||
              (info.owner && info.owner !== account.user.id))
          )
            setOffer(null);
        })
        .catch(() => {
          if (active) setOffer(null);
        });
    });
    return () => {
      active = false;
      stop();
    };
  }, [offer, account.user.id]);
  if (done) return <p role="status">Import complete. The local copy was removed.</p>;
  if (!offer) return error ? <p role="alert">{error}</p> : null;
  return (
    <section className="offer">
      <p>
        Import {offer.tasks.length} guest {offer.tasks.length === 1 ? 'task' : 'tasks'} into{' '}
        <strong>{account.user.email}</strong>? After import the local copy will be removed.
        {!retry &&
          !offer.owner &&
          ' Choosing No or signing out without importing permanently deletes these guest tasks.'}
      </p>
      <ul
        className="preview"
        aria-label="Tasks to import"
        tabIndex={0}
        key={offer.generation + ':' + offer.revision}
      >
        {offer.tasks.map((task) => (
          <li key={task.id}>
            <span className="preview-title">{task.title}</span>
            <span className={'priority ' + task.priority}>
              {task.priority.charAt(0).toUpperCase() + task.priority.slice(1)}
            </span>
            <span>{task.completed ? 'Completed' : 'Active'}</span>
          </li>
        ))}
      </ul>
      {error && <p role="alert">{error}</p>}
      <div className="line">
        <button disabled={busy || discarding} className="primary" onClick={() => send(offer)}>
          {busy ? 'Importing…' : retry ? 'Retry import' : 'Import tasks'}
        </button>
        {!retry && !offer.owner && (
          <button disabled={busy || discarding} onClick={() => decline(offer)}>
            {discarding ? 'Deleting…' : 'No'}
          </button>
        )}
      </div>
    </section>
  );
}
