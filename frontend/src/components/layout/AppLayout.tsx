import { Outlet } from "react-router-dom";
import { useAuthContext } from "../../auth/AuthContext";
import { AppShell } from "./AppShell";

/**
 * Layout route for every authenticated page. Renders the sidebar shell plus the
 * matched child route via <Outlet />. It is lazy-loaded so the Firebase import
 * pulled in by `AppShell` (via `services/auth`) is not part of the public
 * landing/login entry chunk.
 */
export function AppLayout() {
  const { email } = useAuthContext();
  return (
    <AppShell email={email}>
      <Outlet />
    </AppShell>
  );
}
