import { Link, NavLink, useNavigate } from "react-router-dom";
import { signOut } from "../services/auth";
import { DEMO } from "../services/api";

const groups: { title: string; links: { to: string; label: string }[] }[] = [
  {
    title: "Create",
    links: [
      { to: "/overview", label: "Overview" },
      { to: "/new", label: "New automation" },
      { to: "/dashboard", label: "Projects" },
    ],
  },
  {
    title: "Publish",
    links: [
      { to: "/publishing", label: "Publishing queue" },
      { to: "/calendar", label: "Content calendar" },
    ],
  },
  {
    title: "Settings",
    links: [
      { to: "/social-accounts", label: "Social accounts" },
      { to: "/integrations", label: "API integrations" },
      { to: "/owner", label: "Owner control center" },
      { to: "/settings", label: "Account settings" },
    ],
  },
];

export function Layout({ children, email }: { children: React.ReactNode; email?: string | null }) {
  const nav = useNavigate();
  return (
    <div style={shell}>
      <aside style={sidebar}>
        <Link to="/overview" style={brand}>
          <span style={logo}>◆</span> ClipForge<span style={{ color: "var(--accent)" }}>AI</span>
        </Link>
        <nav style={{ display: "grid", gap: 16, marginTop: 22, overflowY: "auto" }}>
          {groups.map((g) => (
            <div key={g.title} style={{ display: "grid", gap: 3 }}>
              <div style={{ fontSize: 10.5, fontWeight: 800, letterSpacing: ".09em", textTransform: "uppercase", color: "var(--muted)", padding: "0 12px 4px" }}>
                {g.title}
              </div>
              {g.links.map((l) => (
                <NavLink key={l.to} to={l.to} style={({ isActive }) => ({ ...navItem, ...(isActive ? navItemActive : {}) })}>
                  {l.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div style={{ marginTop: "auto", paddingTop: 14, display: "grid", gap: 10 }}>
          {DEMO && <div style={demoBadge}>Demo mode — connect Supabase to go live</div>}
          <div style={{ fontSize: 12, color: "var(--muted)", wordBreak: "break-all" }}>{email ?? "signed in"}</div>
          <button style={ghostBtn} onClick={async () => { await signOut(); nav("/"); }}>Sign out</button>
        </div>
      </aside>
      <main style={main}>{children}</main>
    </div>
  );
}

const shell: React.CSSProperties = { display: "flex", minHeight: "100vh" };
const sidebar: React.CSSProperties = {
  width: 250, flexShrink: 0, borderRight: "1px solid var(--border)", padding: 22,
  display: "flex", flexDirection: "column", gap: 4, background: "var(--panel)", position: "sticky", top: 0, height: "100vh",
};
const brand: React.CSSProperties = { color: "var(--text)", textDecoration: "none", fontWeight: 800, fontSize: 18, letterSpacing: "-0.02em" };
const logo: React.CSSProperties = { color: "var(--accent)", marginRight: 6 };
const navItem: React.CSSProperties = { padding: "9px 12px", borderRadius: 10, color: "var(--muted)", textDecoration: "none", fontSize: 14, fontWeight: 500 };
const navItemActive: React.CSSProperties = { background: "rgba(124,92,255,.14)", color: "var(--text)" };
const main: React.CSSProperties = { flex: 1, padding: "34px clamp(18px,4vw,48px)", maxWidth: 1280, margin: "0 auto", width: "100%" };
const ghostBtn: React.CSSProperties = {
  background: "transparent", border: "1px solid var(--border)", color: "var(--text)",
  borderRadius: 10, padding: "8px 12px", cursor: "pointer", fontSize: 13,
};
const demoBadge: React.CSSProperties = {
  fontSize: 11, color: "#ffd479", background: "rgba(255,212,121,.1)",
  border: "1px solid rgba(255,212,121,.25)", borderRadius: 8, padding: "6px 8px", lineHeight: 1.4,
};
