import { useEffect, useState } from "react";
import { NavLink, Link, useNavigate } from "react-router-dom";
import { signOut } from "../../services/auth";
import { settingsApi } from "../../services/integrations";
import { DEMO, subscribeServiceStatus, type ServiceStatus } from "../../services/api";
import { Button } from "../forms/Button";
import { NotificationBell } from "../navigation/NotificationBell";
import { SkipLink } from "../feedback/SkipLink";
import { Logo } from "../brand/Logo";
import "./AppShell.css";

type NavItem = { to: string; label: string; end?: boolean; adminOnly?: boolean };
type NavGroup = { label: string; items: NavItem[] };

const GROUPS: NavGroup[] = [
  {
    label: "Workspace",
    items: [
      { to: "/overview", label: "Overview" },
      { to: "/dashboard", label: "Projects" },
      { to: "/clips", label: "Clips" },
      { to: "/new", label: "Create automation" },
      { to: "/automations", label: "Automations" },
    ],
  },
  {
    label: "Publish",
    items: [
      { to: "/publishing", label: "Publishing queue" },
      { to: "/calendar", label: "Content calendar" },
      { to: "/analytics", label: "Analytics" },
      { to: "/owner", label: "Owner panel", adminOnly: true },
    ],
  },
  {
    label: "Configuration",
    items: [
      { to: "/social-accounts", label: "Social accounts" },
      { to: "/integrations", label: "API integrations" },
      { to: "/ai-settings", label: "AI settings" },
      { to: "/usage", label: "Usage & billing" },
      { to: "/settings", label: "Account settings" },
    ],
  },
];

export function AppShell({ children, email }: { children: React.ReactNode; email?: string | null }) {
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);

  // When the off-canvas drawer is open, lock page scroll and close on Escape so the
  // mobile navigation behaves like a real application instead of a stuck overlay.
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpen(false); };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [menuOpen]);
  // Role comes from the API, not from the token: hiding a nav item is a courtesy, the server
  // still enforces every admin route. Unknown role hides admin items rather than showing them.
  const [isAdmin, setIsAdmin] = useState(false);
  const [serviceStatus, setServiceStatus] = useState<ServiceStatus>({
    unavailable: false,
    message: null,
  });

  useEffect(() => subscribeServiceStatus(setServiceStatus), []);

  useEffect(() => {
    if (DEMO) return;
    let alive = true;
    settingsApi.profile()
      .then((p) => { if (alive) setIsAdmin(p.role === "admin" || p.role === "owner"); })
      .catch(() => { if (alive) setIsAdmin(false); });
    return () => { alive = false; };
  }, []);

  return (
    <div className="shell">
      <SkipLink />
      {menuOpen && <div className="shell__scrim" onClick={() => setMenuOpen(false)} aria-hidden />}
      <aside className="sidebar" data-open={menuOpen || undefined}>
        <Link to="/overview" className="sidebar__brand">
          <Logo size={28} />
        </Link>

        <nav className="sidebar__nav" aria-label="Main navigation">
          {GROUPS.map((group) => (
            <div className="nav-group" key={group.label}>
              <div className="nav-group__label">{group.label}</div>
              <div className="nav-group__items">
                {group.items.filter((item) => !item.adminOnly || isAdmin).map((item) => (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    onClick={() => setMenuOpen(false)}
                    className={({ isActive }) => `nav-item ${isActive ? "nav-item--active" : ""}`}
                  >
                    {item.label}
                  </NavLink>
                ))}
              </div>
            </div>
          ))}
        </nav>

        <div className="sidebar__footer">
          {DEMO && (
            <div className="sidebar__demo" role="note">
              Demo workspace — local clip &amp; project data
            </div>
          )}
          <div className="sidebar__user">
            <div className="sidebar__avatar" aria-hidden>{(email ?? "?").slice(0, 1).toUpperCase()}</div>
            <div className="sidebar__email truncate" title={email ?? ""}>{email ?? "Not signed in"}</div>
          </div>
          <Button variant="ghost" size="sm" block onClick={async () => { await signOut(); navigate("/"); }}>
            Sign out
          </Button>
        </div>
      </aside>

      <div className="shell__main">
        <header className="topbar">
          <button className="topbar__menu" onClick={() => setMenuOpen((v) => !v)} aria-label="Toggle navigation" type="button">
            ☰
          </button>
          <div className="topbar__right">
            <span className="topbar__email truncate">{email ?? "Not signed in"}</span>
            <NotificationBell />
          </div>
        </header>
        <main className="content" id="main-content">
          {serviceStatus.unavailable && (
            <div className="shell__outage" role="status" aria-live="polite">
              <span>
                {serviceStatus.message ??
                  "The backend service is temporarily unavailable. You are still signed in."}
              </span>
              <Button variant="ghost" size="sm" onClick={() => window.location.reload()}>
                Retry
              </Button>
            </div>
          )}
          {children}
        </main>
      </div>
    </div>
  );
}
