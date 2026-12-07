import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "../../components/forms/Button";
import { InlineError, InlineNote } from "../../components/feedback/States";
import { SkipLink } from "../../components/feedback/SkipLink";
import { Logo } from "../../components/brand/Logo";
import { verifyEmailAction, resendEmailVerification } from "../../services/auth";
import "./Auth.css";

/**
 * Email verification completion.
 *
 * The emailed link points to /verify-email?oobCode=... . This page applies
 * the action code, marks the email verified, and reloads the session. It is
 * the completion half of the flow that sign-up starts by sending the email.
 */
export default function VerifyEmail() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  const oobCode = params.get("oobCode") ?? "";

  const [status, setStatus] = useState<"working" | "done" | "failed">("working");
  const [message, setMessage] = useState("Verifying your email…");
  const [resendBusy, setResendBusy] = useState(false);
  const ran = useRef(false);

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    if (!oobCode) {
      setStatus("failed");
      setMessage("This verification link is missing its code. Request a new verification email from your account.");
      return;
    }
    void (async () => {
      try {
        await verifyEmailAction(oobCode);
        setStatus("done");
        setMessage("Your email is verified. Taking you to your workspace…");
        // The session is now restored; send the user to the dashboard.
        setTimeout(() => nav("/overview", { replace: true }), 1200);
      } catch (e) {
        setStatus("failed");
        setMessage(e instanceof Error ? e.message : "Could not verify the email. Please request a new verification email.");
      }
    })();
  }, [oobCode, nav]);

  async function resend() {
    setResendBusy(true);
    try {
      await resendEmailVerification();
      setMessage("A new verification email is on its way. Check your inbox and use the latest link.");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not resend the verification email.");
    } finally {
      setResendBusy(false);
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
          <h2>Verify your email</h2>
          <ul className="auth__points">
            <li>Confirming your address keeps your account secure.</li>
            <li>This happens once, after you sign up.</li>
          </ul>
        </div>
      </aside>

      <main className="auth__main" id="main-content">
        <div className="auth__card">
          <h1 className="auth__title">Email verification</h1>
          <p className="auth__sub">{message}</p>

          {status === "working" && (
            <InlineNote tone="info">This may take a moment. Do not close the page.</InlineNote>
          )}
          {status === "done" && (
            <InlineNote tone="info">
              Email verified successfully. You'll be redirected to your workspace automatically.
            </InlineNote>
          )}
          {status === "failed" && (
            <>
              <InlineError>{message}</InlineError>
              <div className="auth__form">
                <Button type="button" variant="primary" block loading={resendBusy} onClick={resend} disabled={resendBusy}>
                  {resendBusy ? "Sending…" : "Resend verification email"}
                </Button>
                <Button type="button" variant="secondary" block onClick={() => nav("/overview")}>
                  Continue to workspace
                </Button>
              </div>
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
