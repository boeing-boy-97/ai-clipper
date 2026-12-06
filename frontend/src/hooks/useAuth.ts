import { useEffect, useState } from "react";
import { getSession, onAuthChange } from "../services/auth";

export function useAuth() {
  const [email, setEmail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    getSession()
      .then((s) => { if (alive) setEmail(s?.user.email ?? null); })
      .finally(() => alive && setLoading(false));
    const off = onAuthChange((e) => setEmail(e));
    return () => { alive = false; off(); };
  }, []);

  return { email, loading, setEmail };
}
