import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { InlineError, InlineNote } from "../../components/feedback/States";
import { SkipLink } from "../../components/feedback/SkipLink";
import { Logo } from "../../components/brand/Logo";
import { completePasswordReset } from "../../services/auth";
import "./Auth.css";

/**
 * Password reset completion.
 *
 * The emailed link points to /reset-password?oobCode=... . This page shows a
 * new-password form; submitting calls confirmPasswordReset, which signs the
 * user in with the new password and restores the session before redirecting
 * to the dashboard.
 */
export default function ResetPassword() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  const oobCode = params.get("oobCode") ?? "";

  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const passErr = touched && password.length < 8 ? "Use at least 8 characters." : null;
  const confirmErr = touched && confirm !== password ? "Passwords do not match." : null;
  const valid = password.length >= 8 && confirm === password;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (!valid || !oobCode) return;
    setBusy(true); setErr(null);
    try {
      await completePasswordReset(oobCode, password);
      setDone(true);
      setTimeout(() => nav("/overview", { replace: true }), 1000);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not reset the password. Please try again.");
    } finally {
      setBusy(false);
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
          <h2>Set a new password</h2>
          <ul className="auth__points">
            <li>Choose a strong password you don't use elsewhere.</li>
            <li>You'll be signed in automatically once it's set.</li>
          </ul>
        </div>
      </aside>

      <main className="auth__main" id="main-content">
        <div className="auth__card">
          <h1 className="auth__title">Reset password</h1>
          <p className="auth__sub">
            {done ? "Password updated. Taking you to your workspace…" : "Enter your new password below."}
          </p>

          {done ? (
            <InlineNote tone="info">Your password has been updated and you're signed in.</InlineNote>
          ) : (
            <>
              {!oobCode && (
                <InlineError>
                  This reset link is missing its code. Request a new password reset link from the{" "}
                  <Link to="/forgot-password">forgot password</Link> page.
                </InlineError>
              )}
              <form className="auth__form" onSubmit={submit} noValidate>
                <Field label="New password" htmlFor="rp-pass" required error={passErr}
                  hint="At least 8 characters.">
                  <input
                    id="rp-pass" className="input" type="password" autoComplete="new-password"
                    value={password} onChange={(e) => setPassword(e.target.value)}
                    onBlur={() => setTouched(true)}
                  />
                </Field>
                <Field label="Confirm new password" htmlFor="rp-confirm" required error={confirmErr}>
                  <input
                    id="rp-confirm" className="input" type="password" autoComplete="new-password"
                    value={confirm} onChange={(e) => setConfirm(e.target.value)}
                    onBlur={() => setTouched(true)}
                  />
                </Field>
                <InlineError>{err}</InlineError>
                <Button type="submit" variant="primary" block loading={busy} disabled={busy || !oobCode}>
                  {busy ? "Please wait…" : "Update password"}
                </Button>
              </form>
              <p className="auth__switch">
                <Link to="/login">Back to sign in</Link>
              </p>
            </>
          )}
        </div>
      </main>
    </div>
  );
}
