import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { signIn } from "../services/auth";
import { Button, Card, ErrorNote, Field, input } from "../components/ui";

export default function Login({ onAuth }: { onAuth?: (email: string) => void }) {
  const nav = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      const r = await signIn(email, password);
      onAuth?.(email);
      nav("/dashboard");
      void r;
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not sign in");
    } finally { setBusy(false); }
  }

  return (
    <div style={{ maxWidth: 420, margin: "10vh auto", padding: 22 }}>
      <Card>
        <h2 style={{ marginTop: 0 }}>Welcome back</h2>
        <form onSubmit={submit} style={{ display: "grid", gap: 14 }}>
          <Field label="Email">
            <input style={input} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@studio.com" />
          </Field>
          <Field label="Password">
            <input style={input} type="password" required value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" />
          </Field>
          <ErrorNote>{err}</ErrorNote>
          <Button type="submit" disabled={busy}>{busy ? "Signing in…" : "Log in"}</Button>
        </form>
        <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 0 }}>
          New here? <Link to="/signup">Create an account</Link>
        </p>
      </Card>
    </div>
  );
}
