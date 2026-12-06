import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { AuthContext, DEFAULT_AUTH_VALUE } from "./AuthContext";

/**
 * Loads the real auth provider in the background while rendering children
 * immediately with a "not ready" context.
 *
 * Why this exists: `AuthProvider` pulls in Firebase (via `hooks/useAuth` →
 * `services/auth` → `firebase`). If it were part of the entry chunk, every
 * public page (landing, login) would wait for the full Firebase SDK to download
 * and execute before it could paint — under throttled Lighthouse conditions
 * that delay is large enough to cause NO_FCP. By loading the provider with a
 * dynamic `import()` and rendering children with the default context until it
 * arrives, public routes paint instantly and protected routes simply show the
 * loading state a moment longer.
 *
 * The import is deferred to an idle callback so the ~475 KB Firebase chunk does
 * not compete with the landing page's critical resources (React vendor, entry,
 * CSS) for bandwidth during the LCP window. When `enabled` is false (the pure
 * public landing page, which never needs a session) the chunk is not loaded at
 * all, keeping the landing page free of Firebase and its network activity.
 *
 * The swap is seamless: `loading` stays `true` until the real provider reports
 * its session, so protected routes keep showing the loading block until the
 * Firebase chunk is ready, then resolve correctly.
 */
export function LazyAuthProvider({
  children,
  enabled,
}: {
  children: ReactNode;
  enabled: boolean;
}) {
  const [Provider, setProvider] = useState<ComponentType<{ children: ReactNode }> | null>(null);

  useEffect(() => {
    if (!enabled || Provider) return;
    let alive = true;
    const load = () => {
      import("./AuthProvider").then((m) => {
        if (alive) setProvider(() => m.AuthProvider);
      });
    };
    // Prefer idle; fall back to a macrotask so the load still starts promptly
    // even in environments without requestIdleCallback.
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(load, { timeout: 1500 });
      return () => {
        alive = false;
        cancelIdleCallback(id);
      };
    }
    const timer = setTimeout(load, 0);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [enabled, Provider]);

  if (Provider) {
    return <Provider>{children}</Provider>;
  }
  // Not loaded yet (or disabled): render children now with the default context so
  // public routes paint immediately; protected routes fall back to the loading state.
  return <AuthContext.Provider value={DEFAULT_AUTH_VALUE}>{children}</AuthContext.Provider>;
}
