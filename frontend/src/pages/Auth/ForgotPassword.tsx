import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { InlineError, InlineNote } from "../../components/feedback/States";
import { SkipLink } from "../../components/feedback/SkipLink";
import { Logo } from "../../components/brand/Logo";
import { requestPasswordReset } from "../../services/auth";
import "./Auth.css";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Password reset request.
 *
 * Firebase deliberately returns the same response whether or not the email
 * exists, so on success we show a neutral confirmation that never leaks which
 * emails are registered. The actual reset happens on /reset-password via the
 * emailed oobCode link.
 */
export default function ForgotPassword() {
  const nav = useNavigate();
  const [email, setEmail] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const emailErr = touched && !EMAIL.test(email) ? "Enter a valid email address." : null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (!EMAIL.test(email)) return;
    setBusy(true); setErr(null);
    try {
      await requestPasswordReset(email);
      setSent(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not send the reset email. Please try again.");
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
          <h2>Reset your password</h2>
          <ul className="auth__points">
            <li>We'll email a secure, time-limited reset link.</li>
            <li>The link works from any device on the same account.</li>
          </ul>
        </div>
      </aside>

      <main className="auth__main" id="main-content">
        <div className="auth__card">
          <h1 className="auth__title">Forgot password</h1>
          <p className="auth__sub">Enter your work email and we'll send a reset link.</p>

          {sent ? (
            <>
              <InlineNote tone="info">
                If an account exists for <strong>{email}</strong>, a reset link is on its way. Check the
                inbox (and spam) for the message. The link expires, so use it soon.
              </InlineNote>
              <div className="auth__form">
                <Button type="button" variant="primary" block onClick={() => nav("/login")}>
                  Back to sign in
                </Button>
              </div>
            </>
          ) : (
            <>
              <form className="auth__form" onSubmit={submit} noValidate>
                <Field label="Work email" htmlFor="fp-email" required error={emailErr}>
                  <input
                    id="fp-email" className="input" type="email" autoComplete="email" value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    onBlur={() => setTouched(true)}
                    placeholder="you@studio.com"
                  />
                </Field>
                <InlineError>{err}</InlineError>
                <Button type="submit" variant="primary" block loading={busy} disabled={busy}>
                  {busy ? "Please wait…" : "Send reset link"}
                </Button>
              </form>
              <p className="auth__switch">
                Remembered it? <Link to="/login">Back to sign in</Link>
              </p>
            </>
          )}
        </div>
        <p className="auth__foot">
          By continuing you agree to process only media you have the rights to use.
        </p>
      </main>
    </div>
  );
}
