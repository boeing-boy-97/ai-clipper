import { lazy, Suspense, useEffect } from "react";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useAuthContext } from "./auth/AuthContext";
import { LazyAuthProvider } from "./auth/LazyAuthProvider";
import { setUnauthorizedHandler } from "./services/api";
import { LoadingBlock } from "./components/feedback/States";
import { useSeo } from "./components/seo/Seo";
import Landing from "./pages/Landing/Landing";

// All authenticated pages and the auth screen are loaded on demand. This keeps
// Firebase, Supabase and the dashboard code out of the entry chunk so the public
// landing page can paint immediately (no NO_FCP under throttled conditions).
const Auth = lazy(() => import("./pages/Auth/Auth").then((m) => ({ default: m.Auth })));
const ForgotPassword = lazy(() => import("./pages/Auth/ForgotPassword").then((m) => ({ default: m.default })));
const ResetPassword = lazy(() => import("./pages/Auth/ResetPassword").then((m) => ({ default: m.default })));
const VerifyEmail = lazy(() => import("./pages/Auth/VerifyEmail").then((m) => ({ default: m.default })));
const AppLayout = lazy(() =>
  import("./components/layout/AppLayout").then((m) => ({ default: m.AppLayout })),
);
const Overview = lazy(() => import("./pages/Overview/Overview").then((m) => ({ default: m.default })));
const Dashboard = lazy(() => import("./pages/Dashboard/Dashboard").then((m) => ({ default: m.default })));
const NewAutomation = lazy(() =>
  import("./pages/NewAutomation/NewAutomation").then((m) => ({ default: m.default })),
);
const ProjectDetail = lazy(() =>
  import("./pages/ProjectDetail/ProjectDetail").then((m) => ({ default: m.default })),
);
const Clips = lazy(() => import("./pages/Clips/Clips").then((m) => ({ default: m.default })));
const VideoEditor = lazy(() =>
  import("./pages/VideoEditor/VideoEditor").then((m) => ({ default: m.default })),
);
const Publishing = lazy(() =>
  import("./pages/Publishing/Publishing").then((m) => ({ default: m.default })),
);
const Analytics = lazy(() => import("./pages/Analytics/Analytics").then((m) => ({ default: m.default })));
const Automations = lazy(() =>
  import("./pages/Automations/Automations").then((m) => ({ default: m.default })),
);
const Usage = lazy(() => import("./pages/Usage/Usage").then((m) => ({ default: m.default })));
const AiSettings = lazy(() => import("./pages/AiSettings/AiSettings").then((m) => ({ default: m.default })));
const CalendarPage = lazy(() =>
  import("./pages/Calendar/Calendar").then((m) => ({ default: m.default })),
);
const SocialAccounts = lazy(() =>
  import("./pages/SocialAccounts/SocialAccounts").then((m) => ({ default: m.default })),
);
const ApiIntegrations = lazy(() =>
  import("./pages/ApiIntegrations/ApiIntegrations").then((m) => ({ default: m.default })),
);
const OwnerPanel = lazy(() => import("./pages/OwnerPanel/OwnerPanel").then((m) => ({ default: m.default })));
const AccountSettings = lazy(() =>
  import("./pages/AccountSettings/AccountSettings").then((m) => ({ default: m.default })),
);
const FreeTools = lazy(() =>
  import("./pages/FreeTools/FreeTools").then((m) => ({ default: m.default })),
);

// Auth screens reachable without a session — including the email-linked
// flows (/reset-password, /verify-email) that a logged-out user opens from
// an emailed link, /forgot-password, and public zero-cost creator /tools.
const PUBLIC = ["/", "/tools", "/login", "/signup", "/forgot-password", "/reset-password", "/verify-email"];

/** Route-level Suspense fallback so lazy chunks never produce a blank screen. */
function PageFallback() {
  return (
    <div className="app-loading">
      <LoadingBlock label="Loading…" />
    </div>
  );
}

/**
 * Router-level shell. It sits above the auth provider so it can read the route
 * and decide whether the Firebase auth chunk needs to load at all. The pure
 * public landing page (`/`) never needs a session, so the ~475 KB Firebase chunk
 * is skipped entirely there — keeping the landing page light and free of
 * Firebase network activity. The global session-expiry handler is also wired
 * here (it only fires for authenticated requests, so it is harmless on public
 * pages).
 */
const PUBLIC_AUTH_SAFE_PATHS = new Set([
  "/",
  "/tools",
  "/login",
  "/signup",
  "/forgot-password",
  "/pricing",
  "/faq",
  "/privacy",
  "/terms",
  "/security",
]);

export default function Root() {
  const location = useLocation();

  // Only load the auth/Firebase chunk when the route can need a session.
  const authEnabled = location.pathname !== "/" && location.pathname !== "/tools";

  return (
    <LazyAuthProvider enabled={authEnabled}>
      <App />
    </LazyAuthProvider>
  );
}

function App() {
  const { email, loading, setEmail } = useAuthContext();
  const location = useLocation();
  const navigate = useNavigate();

  // Global session-expiry recovery: only fires when an authenticated request is
  // rejected with HTTP 401 even after the API client's forced-refresh retry (never
  // on HTTP 503 backend/database outages). Clears local auth state before navigating
  // and ignores public routes so we cannot enter a /login <-> /overview loop.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (PUBLIC_AUTH_SAFE_PATHS.has(window.location.pathname)) return;
      setEmail(null);
      void import("./services/auth")
        .then((m) => m.signOut())
        .catch(() => undefined)
        .finally(() => {
          setEmail(null);
          if (window.location.pathname !== "/login") {
            navigate("/login", { replace: true });
          }
        });
    });
    return () => setUnauthorizedHandler(() => {});
  }, [navigate, setEmail]);

  // Per-route SEO. The landing page is the indexable public surface; the auth
  // screens and every dashboard route are noindex (a courtesy — auth is still
  // enforced server-side regardless).
  const SEO: Record<string, { title: string; description: string; noindex?: boolean }> = {
    "/": {
      title: "AI video clipper for short-form",
      description:
        "ClipForge AI turns one long video into a month of vertical shorts: transcription, moment scoring, captioned rendering and approved publishing to YouTube and Instagram.",
    },
    "/tools": {
      title: "Free Creator Studio Tools",
      description:
        "100% free YouTube URL checker, HD thumbnail downloader, 1280x720 browser thumbnail text burner, title brainstormer, and short-form script builder.",
    },
    "/login": { title: "Sign in", description: "Sign in to your ClipForge AI workspace.", noindex: true },
    "/signup": { title: "Create account", description: "Create your ClipForge AI workspace.", noindex: true },
  };
  const seo = SEO[location.pathname] ?? {
    title: "Workspace",
    description: "ClipForge AI workspace.",
    noindex: true,
  };
  useSeo(seo);

  const isPublic = PUBLIC.includes(location.pathname);

  // Protected routes wait for the session. While the (lazily loaded) auth chunk
  // is still initialising, show a loading state rather than flashing the login
  // screen. Public routes are never gated on auth — they paint immediately.
  if (!isPublic) {
    if (loading) {
      return (
        <div className="app-loading">
          <LoadingBlock label="Loading workspace…" />
        </div>
      );
    }
    if (!email) {
      return <Navigate to="/login" replace />;
    }
  }

  // Once the session resolves, send an already-authenticated user away from the
  // public login/signup screens to the dashboard. This runs after paint, so it
  // never delays first paint of the public pages.
  if (!loading && email && (location.pathname === "/login" || location.pathname === "/signup")) {
    return <Navigate to="/overview" replace />;
  }

  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route
        path="/tools"
        element={
          <Suspense fallback={<PageFallback />}>
            <FreeTools />
          </Suspense>
        }
      />
      <Route
        path="/login"
        element={
          <Suspense fallback={<PageFallback />}>
            <Auth mode="login" onAuth={setEmail} />
          </Suspense>
        }
      />
      <Route
        path="/signup"
        element={
          <Suspense fallback={<PageFallback />}>
            <Auth mode="signup" onAuth={setEmail} />
          </Suspense>
        }
      />

      <Route
        path="/forgot-password"
        element={
          <Suspense fallback={<PageFallback />}>
            <ForgotPassword />
          </Suspense>
        }
      />
      <Route
        path="/reset-password"
        element={
          <Suspense fallback={<PageFallback />}>
            <ResetPassword />
          </Suspense>
        }
      />
      <Route
        path="/verify-email"
        element={
          <Suspense fallback={<PageFallback />}>
            <VerifyEmail />
          </Suspense>
        }
      />

      <Route
        element={
          <Suspense fallback={<PageFallback />}>
            <AppLayout />
          </Suspense>
        }
      >
        <Route path="/overview" element={<Overview />} />
        <Route path="/dashboard" element={<Dashboard />} />
        <Route path="/new" element={<NewAutomation />} />
        <Route path="/automations" element={<Automations />} />
        <Route path="/ai-settings" element={<AiSettings />} />
        <Route path="/usage" element={<Usage />} />
        <Route path="/projects/:id" element={<ProjectDetail />} />
        <Route path="/clips" element={<Clips />} />
        <Route path="/publishing" element={<Publishing />} />
        <Route path="/calendar" element={<CalendarPage />} />
        <Route path="/analytics" element={<Analytics />} />
        <Route path="/social-accounts" element={<SocialAccounts />} />
        <Route path="/integrations" element={<ApiIntegrations />} />
        <Route path="/owner" element={<OwnerPanel />} />
        <Route path="/settings" element={<AccountSettings />} />
      </Route>

      {/* the editor is a full-screen dark workspace, outside the sidebar shell */}
      <Route
        path="/editor/:clipId"
        element={
          <Suspense fallback={<PageFallback />}>
            <VideoEditor />
          </Suspense>
        }
      />

      <Route path="*" element={<Navigate to={email ? "/overview" : "/"} replace />} />
    </Routes>
  );
}
