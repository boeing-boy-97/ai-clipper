import { createClient, type Session, type User } from "@supabase/supabase-js";
import { DEMO, setTokenProvider } from "./api";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const anon = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const supabase = !DEMO && url && anon ? createClient(url, anon) : null;

if (supabase) setTokenProvider(async () => (await supabase.auth.getSession()).data.session?.access_token ?? null);

const DEMO_SESSION: { user: { id: string; email: string } | null } = { user: null };

export async function getSession(): Promise<{ user: { id: string; email: string } } | null> {
  if (DEMO) {
    const raw = localStorage.getItem("clipforge-user");
    return raw ? { user: JSON.parse(raw) } : null;
  }
  const { data } = await supabase!.auth.getSession();
  return data.session ? { user: { id: data.session.user.id, email: data.session.user.email ?? "" } } : null;
}

export async function signIn(email: string, password: string) {
  if (DEMO) {
    const user = { id: "demo-user", email };
    localStorage.setItem("clipforge-user", JSON.stringify(user));
    DEMO_SESSION.user = user;
    return { user };
  }
  const { data, error } = await supabase!.auth.signInWithPassword({ email, password });
  if (error) throw new Error(error.message);
  return { user: data.user as User, session: data.session as Session };
}

export async function signUp(email: string, password: string, name?: string) {
  if (DEMO) return signIn(email, password);
  const { data, error } = await supabase!.auth.signUp({
    email, password, options: { data: { full_name: name ?? email.split("@")[0] } },
  });
  if (error) throw new Error(error.message);
  return data;
}

export async function signOut() {
  if (DEMO) { localStorage.removeItem("clipforge-user"); return; }
  await supabase!.auth.signOut();
}

export function onAuthChange(cb: (email: string | null) => void) {
  if (DEMO) return () => {};
  const { data } = supabase!.auth.onAuthStateChange((_e, session) => cb(session?.user.email ?? null));
  return () => data.subscription.unsubscribe();
}
