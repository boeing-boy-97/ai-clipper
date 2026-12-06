import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useEffect } from "react";
import { useAuth } from "./hooks/useAuth";
import { setUnauthorizedHandler } from "./services/api";
import { signOut } from "./services/auth";
import { AppShell } from "./components/layout/AppShell";
import { LoadingBlock } from "./components/feedback/States";
import Landing from "./pages/Landing/Landing";
import { Auth } from "./pages/Auth/Auth";
import Overview from "./pages/Overview/Overview";
import Dashboard from "./pages/Dashboard/Dashboard";
import NewAutomation from "./pages/NewAutomation/NewAutomation";
import ProjectDetail from "./pages/ProjectDetail/ProjectDetail";
import Clips from "./pages/Clips/Clips";
import VideoEditor from "./pages/VideoEditor/VideoEditor";
import Publishing from "./pages/Publishing/Publishing";
import Analytics from "./pages/Analytics/Analytics";
import Automations from "./pages/Automations/Automations";
import Usage from "./pages/Usage/Usage";
import AiSettings from "./pages/AiSettings/AiSettings";
import CalendarPage from "./pages/Calendar/Calendar";
import SocialAccounts from "./pages/SocialAccounts/SocialAccounts";
import ApiIntegrations from "./pages/ApiIntegrations/ApiIntegrations";
import OwnerPanel from "./pages/OwnerPanel/OwnerPanel";
import AccountSettings from "./pages/AccountSettings/AccountSettings";

const PUBLIC = ["/", "/login", "/signup"];

export default function App() {
  const { email, loading, setEmail } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  // Global session-expiry recovery: when an authenticated request is rejected with 401
  // even after the API client's forced-refresh retry, sign out and go straight to the
  // login screen. This means an expired/invalid session is recovered gracefully instead
  // of surfacing the raw "Invalid or expired session" error on every page.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      void signOut().finally(() => navigate("/login", { replace: true }));
    });
    return () => setUnauthorizedHandler(() => {});
  }, [navigate]);

  if (loading) {
    return (
      <div className="app-loading">
        <LoadingBlock label="Loading workspace…" />
      </div>
    );
  }

  if (!email && !PUBLIC.includes(location.pathname)) {
    return <Navigate to="/login" replace />;
  }

  const shell = (node: React.ReactNode) => <AppShell email={email}>{node}</AppShell>;

  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<Auth mode="login" onAuth={setEmail} />} />
      <Route path="/signup" element={<Auth mode="signup" onAuth={setEmail} />} />

      <Route path="/overview" element={shell(<Overview />)} />
      <Route path="/dashboard" element={shell(<Dashboard />)} />
      <Route path="/new" element={shell(<NewAutomation />)} />
      <Route path="/automations" element={shell(<Automations />)} />
      <Route path="/ai-settings" element={shell(<AiSettings />)} />
      <Route path="/usage" element={shell(<Usage />)} />
      <Route path="/projects/:id" element={shell(<ProjectDetail />)} />
      <Route path="/clips" element={shell(<Clips />)} />
      <Route path="/publishing" element={shell(<Publishing />)} />
      <Route path="/calendar" element={shell(<CalendarPage />)} />
      <Route path="/analytics" element={shell(<Analytics />)} />
      <Route path="/social-accounts" element={shell(<SocialAccounts />)} />
      <Route path="/integrations" element={shell(<ApiIntegrations />)} />
      <Route path="/owner" element={shell(<OwnerPanel />)} />
      <Route path="/settings" element={shell(<AccountSettings />)} />

      {/* the editor is a full-screen dark workspace, outside the sidebar shell */}
      <Route path="/editor/:clipId" element={<VideoEditor />} />

      <Route path="*" element={<Navigate to={email ? "/overview" : "/"} replace />} />
    </Routes>
  );
}
