import { useEffect, useState, type SubmitEvent } from 'react';
import { ApiError, request, session, type Store } from './api.js';
import { inspectGuest, localStore, temporaryStore, transfer } from './guest.js';
import { authenticate, type Intent } from './identity.js';
import runner from './runner.svg';

export type Account = { user: { id: string; email: string }; csrf: string };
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
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [verify, setVerify] = useState(false);
  const [fallback, setFallback] = useState(false);

  function switchTo(mode: Intent) {
    setIntent(mode);
    setPassword('');
    setError('');
    setNotice('');
  }

  async function verifyEmail(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const raw = String(new FormData(form).get('link') ?? '').trim();
    form.reset();
    setNotice('');
    setError('');
    let code: string | null = null;
    if (URL.canParse(raw)) {
      const url = new URL(raw);
      if (
        url.protocol === 'https:' &&
        url.hostname.endsWith('.firebaseapp.com') &&
        url.pathname === '/__/auth/action' &&
        url.searchParams.get('mode') === 'verifyEmail'
      )
        code = url.searchParams.get('oobCode');
    }
    if (!code) {
      setError('Paste the complete Firebase email verification link from your email.');
      return;
    }
    setBusy(true);
    try {
      const { csrf } = await session(signal);
      await request(
        'identity',
        'POST',
        csrf,
        { intent: 'verify', oobCode: code },
        undefined,
        signal,
      );
      setVerify(false);
      switchTo('login');
      setNotice('Email verified. Sign in to open your tasks.');
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { csrf } = await session(signal);
      const token = await authenticate(intent, email.trim(), password, csrf, signal);
      if (signal.aborted) return;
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
        {verify ? (
          <>
            <h2>Verify email</h2>
            <p>
              Copy the link from your verification email and paste it here. Only the one-time code
              is submitted.
            </p>
            <form onSubmit={verifyEmail} autoComplete="off">
              <label>
                Verification link
                <input name="link" type="password" autoComplete="off" required />
              </label>
              {error && <div role="alert">{error}</div>}
              <button className="primary" disabled={busy}>
                Verify email
              </button>
            </form>
            <button
              disabled={busy}
              onClick={() => {
                setVerify(false);
                switchTo('login');
              }}
            >
              Back to sign in
            </button>
          </>
        ) : (
          <>
            <h2>{reset ? 'Reset password' : label}</h2>
            <form onSubmit={submit}>
              <label>
                Email
                <input
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </label>
              {!reset && (
                <label>
                  Password
                  <input
                    type="password"
                    required
                    minLength={6}
                    autoComplete={login ? 'current-password' : 'new-password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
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
              {notice && <div role="status">{notice}</div>}
              <button className="primary" disabled={busy}>
                {label}
              </button>
            </form>
            <button disabled={busy} onClick={() => switchTo(login ? 'register' : 'login')}>
              {login ? 'Register' : 'Back to sign in'}
            </button>
            {login && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  switchTo('login');
                  setVerify(true);
                }}
              >
                Use verification link
              </button>
            )}
          </>
        )}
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
  async function send(info: Offer) {
    setBusy(true);
    setError('');
    try {
      await transfer(info.generation, account.user.id, account.csrf, signal);
      setOffer(null);
      setDone(true);
      refresh();
    } catch (err) {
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
  if (done) return <p role="status">Import complete. The local copy was removed.</p>;
  if (!offer) return error ? <p role="alert">{error}</p> : null;
  return (
    <section className="offer">
      <p>
        Import {offer.count} guest {offer.count === 1 ? 'task' : 'tasks'} into{' '}
        <strong>{account.user.email}</strong>? After import the local copy will be removed.
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="line">
        <button disabled={busy} className="primary" onClick={() => send(offer)}>
          {busy ? 'Importing…' : retry ? 'Retry import' : 'Import tasks'}
        </button>
        {!retry && !offer.owner && (
          <button disabled={busy} onClick={() => setOffer(null)}>
            Not now
          </button>
        )}
      </div>
    </section>
  );
}
