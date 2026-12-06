import type { ReactNode } from "react";
import { AuthContext, type AuthValue } from "./AuthContext";
import { useAuth } from "../hooks/useAuth";

/**
 * The real auth provider. It is loaded lazily (see `LazyAuthProvider`) so its
 * Firebase/Supabase imports only download when the auth chunk is actually needed
 * — i.e. as soon as the app mounts (background) and again when a protected page
 * or the login form loads. Keeping it out of the entry chunk is what keeps the
 * public landing page's first paint free of Firebase.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const auth: AuthValue = useAuth();
  return <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>;
}
