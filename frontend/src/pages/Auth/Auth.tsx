import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { InlineError, InlineNote } from "../../components/feedback/States";
import { SkipLink } from "../../components/feedback/SkipLink";
import { Logo } from "../../components/brand/Logo";
import { diagnoseInternalError } from "../../services/authErrors";
import { getFirebaseHealth } from "../../services/auth";
import "./Auth.css";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Turns a Firebase Auth error code into a clear, actionable message.
 *  For `auth/internal-error`, asks the backend to probe the Firebase project and
 *  returns the precise root cause (the client SDK hides it); falls back to the
 *  generic diagnostic if the probe is unavailable. Firebase is imported lazily
 *  inside the branch so first paint stays fast. */
async function friendlyAuthError(e: unknown, fallback: string): Promise<string> {
  const code = e instanceof Error && "code" in e ? String((e as { code?: unknown }).code) : "";
  if (code === "auth/internal-error") {
    try {
      const { probeFirebaseDiagnosis } = await import("../../services/auth");
      const diag = await probeFirebaseDiagnosis();
      if (diag?.diagnosis) return diag.diagnosis;
    } catch {
      /* probe unavailable — fall through to the generic diagnostic */
    }
    return diagnoseInternalError(e);
  }
  const map: Record<string, string> = {
    "auth/email-already-in-use": "An account already exists for this email. Try signing in instead.",
    "auth/invalid-email": "That email address doesn't look right.",
    "auth/user-disabled": "This account has been disabled. Contact support.",
    "auth/user-not-found": "No account found for that email. Create one instead.",
    "auth/wrong-password": "That password is incorrect.",
    "auth/invalid-credential": "Incorrect email or password.",
    "auth/too-many-requests": "Too many attempts — wait a moment and try again.",
    "auth/network-request-failed": "Network problem — check your connection and try again.",
    "auth/weak-password": "Use at least 8 characters.",
    "auth/operation-not-allowed": "Email/password sign-in is disabled on this project's Firebase settings.",
    "auth/invalid-api-key": "The app's Firebase API key is invalid. Check the Firebase web configuration in the Vercel environment variables.",
    "auth/project-not-found": "The Firebase project in the app's configuration could not be found. Verify the Firebase project settings in Vercel.",
  };
  return map[code] ?? (e instanceof Error ? e.message : fallback);
}

export function Auth({ mode, onAuth }: { mode: "login" | "signup"; onAuth?: (email: string) => void }) {
  const nav = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busyMode, setBusyMode] = useState<"password" | "google" | null>(null);
  const authInFlightRef = useRef(false);
  const busy = busyMode !== null;
  const [verifyNotice, setVerifyNotice] = useState(false);
  // Pre-flight Firebase health: probe the project once on mount so an
  // invalid/expired API key is surfaced immediately, instead of only after a
  // failed sign-in attempt. This is the same server-side probe used to enrich
  // auth/internal-error, so it reports the real cause.
  const [healthMsg, setHealthMsg] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void getFirebaseHealth()
      .then((diag) => {
        if (!alive) return;
        if (diag && diag.apiKeyValid === false) {
          setHealthMsg(diag.diagnosis || "The app's Firebase configuration is invalid. Check the Firebase settings in Vercel.");
        }
      })
      .catch(() => { /* probe unavailable — nothing to show */ });
    return () => { alive = false; };
  }, []);

  const isSignup = mode === "signup";
  const emailErr = touched.email && !EMAIL.test(email) ? "Enter a valid email address." : null;
  const passErr =
    touched.password && (isSignup ? password.length < 8 : password.length === 0)
      ? isSignup
        ? "Use at least 8 characters."
        : "Enter your password."
      : null;
  const confirmErr = isSignup && touched.confirm && confirm !== password ? "Passwords do not match." : null;
  const valid =
    EMAIL.test(email) &&
    (isSignup ? password.length >= 8 : password.length > 0) &&
    (!isSignup || (confirm === password && name.trim().length > 0));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setTouched({ email: true, password: true, confirm: true });
    if (!valid || authInFlightRef.current) return;
    authInFlightRef.current = true;
    setBusyMode("password"); setErr(null);
    try {
      // Load the Firebase-backed auth functions on demand so the form can paint
      // (and first contentful paint) without waiting for the ~475 KB Firebase
      // chunk to download and execute. Firebase is only needed when a credential
      // is actually submitted.
      const { signIn, signUp } = await import("../../services/auth");
      const res = isSignup ? await signUp(email, password, name) : await signIn(email, password);
      if (isSignup) setVerifyNotice(true);
      onAuth?.(res.user.email ?? email);
      nav("/overview");
    } catch (e) {
      setErr(await friendlyAuthError(e, "Could not complete sign-in."));
    } finally {
      authInFlightRef.current = false;
      setBusyMode(null);
    }
  }

  async function googleAuth() {
    if (authInFlightRef.current) return;
    authInFlightRef.current = true;
    setBusyMode("google"); setErr(null);
    try {
      const { signInWithGoogle } = await import("../../services/auth");
      const res = await signInWithGoogle();
      onAuth?.(res.user.email ?? "");
      nav("/overview");
    } catch (e) {
      setErr(await friendlyAuthError(e, "Could not complete Google sign-in."));
    } finally {
      authInFlightRef.current = false;
      setBusyMode(null);
    }
  }

  return (
    <div className="auth">
      <SkipLink />
      <aside className="auth__aside">
        <Link to="/" className="auth__brand">
          <Logo size={30} />
        </Link>
        <div className="auth__pitch">
          <h2>Turn long videos into a month of short-form content.</h2>
          <ul className="auth__points">
            <li>Import once, get scored clips with burned-in captions.</li>
            <li>Every clip carries a transcript-backed title and caption.</li>
            <li>Publish to YouTube and Instagram through official APIs, with manual approval.</li>
          </ul>
          <p className="auth__legal">
            Only process media you own or are licensed to republish. Every YouTube job records an
            explicit rights confirmation.
          </p>
        </div>
      </aside>

      <main className="auth__main" id="main-content">
        <Link to="/" className="auth__mobile-brand">
          <Logo size={26} />
        </Link>
        <div className="auth__card">
          <h1 className="auth__title">{isSignup ? "Create your workspace" : "Sign in"}</h1>
          <p className="auth__sub">
            {isSignup ? "Start with the free plan — no card required." : "Welcome back. Your projects and queue are waiting."}
          </p>

          {healthMsg && (
            <InlineNote tone="warning">
              <strong>Sign-in is currently unavailable.</strong> {healthMsg}
            </InlineNote>
          )}
          {verifyNotice && (
            <InlineNote tone="info">
              We've sent a verification email to <strong>{email}</strong>. You can use your account now;
              verifying keeps it secure. <Link to="/verify-email">Resend or verify</Link>.
            </InlineNote>
          )}

          <button
            type="button"
            className="auth__google"
            disabled={busy}
            aria-busy={busyMode === "google" || undefined}
            onClick={googleAuth}
          >
            {busyMode === "google" ? (
              <span className="auth__google-spinner" aria-hidden="true" />
            ) : (
              <svg
                className="auth__google-icon"
                width="20"
                height="20"
                viewBox="0 0 24 24"
                aria-hidden="true"
                focusable="false"
              >
                <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z" />
                <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z" />
                <path fill="#FBBC05" d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z" />
                <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z" />
              </svg>
            )}
            <span className="auth__google-label">
              {busyMode === "google"
                ? "Continuing with Google…"
                : isSignup
                  ? "Sign up with Google"
                  : "Continue with Google"}
            </span>
          </button>

          <div className="auth__divider"><span>or</span></div>

          <form className="auth__form" onSubmit={submit} noValidate>
            {isSignup && (
              <Field label="Full name" htmlFor="auth-name" required
                error={touched.confirm && !name.trim() ? "Tell us your name." : null}>
                <input id="auth-name" className="input" value={name} autoComplete="name"
                  onChange={(e) => setName(e.target.value)} onBlur={() => setTouched((t) => ({ ...t, confirm: true }))} />
              </Field>
            )}
            <Field label="Work email" htmlFor="auth-email" required error={emailErr}>
              <input id="auth-email" className="input" type="email" autoComplete="email" value={email}
                onChange={(e) => setEmail(e.target.value)} onBlur={() => setTouched((t) => ({ ...t, email: true }))}
                placeholder="you@studio.com" />
            </Field>
            <Field label="Password" htmlFor="auth-pass" required error={passErr}
              hint={isSignup ? "At least 8 characters." : undefined}>
              <div className="input-wrap">
                <input id="auth-pass" className="input" type={showPass ? "text" : "password"}
                  autoComplete={isSignup ? "new-password" : "current-password"} value={password}
                  onChange={(e) => setPassword(e.target.value)} onBlur={() => setTouched((t) => ({ ...t, password: true }))} />
                <button type="button" className="input-toggle" onClick={() => setShowPass((v) => !v)}
                  aria-label={showPass ? "Hide password" : "Show password"} aria-pressed={showPass} tabIndex={0}>
                  {showPass ? "Hide" : "Show"}
                </button>
              </div>
            </Field>
            {isSignup && (
              <Field label="Confirm password" htmlFor="auth-confirm" required error={confirmErr}>
                <input id="auth-confirm" className="input" type="password" autoComplete="new-password" value={confirm}
                  onChange={(e) => setConfirm(e.target.value)} onBlur={() => setTouched((t) => ({ ...t, confirm: true }))} />
              </Field>
            )}

            <InlineError>{err}</InlineError>
            <Button
              type="submit"
              variant="primary"
              block
              loading={busyMode === "password"}
              disabled={busy}
            >
              {busyMode === "password" ? "Please wait…" : isSignup ? "Create account" : "Sign in"}
            </Button>
          </form>

          {!isSignup && (
            <p className="auth__switch">
              <Link to="/forgot-password">Forgot password?</Link>
            </p>
          )}
          <p className="auth__switch">
            {isSignup ? "Already have an account? " : "New to ClipForge? "}
            <Link to={isSignup ? "/login" : "/signup"}>{isSignup ? "Sign in" : "Create an account"}</Link>
          </p>
        </div>
        <p className="auth__foot">
          By continuing you agree to process only media you have the rights to use.
        </p>
      </main>
    </div>
  );
}
