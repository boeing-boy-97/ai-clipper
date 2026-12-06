import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { useAuth } from "./hooks/useAuth";
import { Layout } from "./components/Layout";
import Landing from "./pages/Landing";
import Login from "./pages/Login";
import Signup from "./pages/Signup";
import Dashboard from "./pages/Dashboard";
import NewProject from "./pages/NewProject";
import ProjectDetails from "./pages/ProjectDetails";
import Settings from "./pages/Settings";
import Overview from "./pages/Overview";
import SocialAccounts from "./pages/SocialAccounts";
import ApiIntegrations from "./pages/ApiIntegrations";
import PublishingQueue from "./pages/PublishingQueue";
import Calendar from "./pages/Calendar";
import OwnerControlCenter from "./pages/OwnerControlCenter";

export default function App() {
  const { email, loading, setEmail } = useAuth();
  const location = useLocation();

  if (loading) {
    return <div style={{ display: "grid", placeItems: "center", height: "100vh", color: "var(--muted)" }}>Loading…</div>;
  }

  const publicRoutes = ["/", "/login", "/signup"];
  if (!email && !publicRoutes.includes(location.pathname)) {
    return <Navigate to="/login" replace />;
  }

  const shell = (node: React.ReactNode) => <Layout email={email}>{node}</Layout>;

  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<Login onAuth={setEmail} />} />
      <Route path="/signup" element={<Signup onAuth={setEmail} />} />
      <Route path="/overview" element={shell(<Overview />)} />
      <Route path="/dashboard" element={shell(<Dashboard />)} />
      <Route path="/publishing" element={shell(<PublishingQueue />)} />
      <Route path="/calendar" element={shell(<Calendar />)} />
      <Route path="/social-accounts" element={shell(<SocialAccounts />)} />
      <Route path="/integrations" element={shell(<ApiIntegrations />)} />
      <Route path="/owner" element={shell(<OwnerControlCenter />)} />
      <Route path="/new" element={shell(<NewProject />)} />
      <Route path="/projects/:id" element={shell(<ProjectDetails />)} />
      <Route path="/settings" element={shell(<Settings />)} />
      <Route path="*" element={<Navigate to={email ? "/overview" : "/"} replace />} />
    </Routes>
  );
}
