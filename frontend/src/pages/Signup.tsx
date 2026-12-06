import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { signUp } from "../services/auth";
import { Button, Card, ErrorNote, Field, input } from "../components/ui";

export default function Signup({ onAuth }: { onAuth?: (email: string) => void }) {
  const nav = useNavigate();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr(null); setNote(null);
    try {
      const r = await signUp(email, password, name);
      const needsConfirm = r && "user" in r && r.user && !("session" in r && r.session);
      if (needsConfirm) {
        setNote("Check your inbox to confirm your email, then log in.");
      } else {
        onAuth?.(email);
        nav("/dashboard");
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not create account");
    } finally { setBusy(false); }
  }

  return (
    <div style={{ maxWidth: 440, margin: "9vh auto", padding: 22 }}>
      <Card>
        <h2 style={{ marginTop: 0 }}>Create your account</h2>
        <form onSubmit={submit} style={{ display: "grid", gap: 14 }}>
          <Field label="Name"><input style={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" /></Field>
          <Field label="Email"><input style={input} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
          <Field label="Password" hint="At least 8 characters"><input style={input} type="password" minLength={8} required value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
          <ErrorNote>{err}</ErrorNote>
          {note && <div style={{ color: "#6ee7b7", fontSize: 13 }}>{note}</div>}
          <Button type="submit" disabled={busy}>{busy ? "Creating…" : "Create account"}</Button>
        </form>
        <p style={{ color: "var(--muted)", fontSize: 13, marginBottom: 0 }}>
          Already have one? <Link to="/login">Log in</Link>
        </p>
      </Card>
    </div>
  );
}
