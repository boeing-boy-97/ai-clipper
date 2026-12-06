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
      <Route path="/dashboard" element={shell(<Dashboard />)} />
      <Route path="/new" element={shell(<NewProject />)} />
      <Route path="/projects/:id" element={shell(<ProjectDetails />)} />
      <Route path="/settings" element={shell(<Settings />)} />
      <Route path="*" element={<Navigate to={email ? "/dashboard" : "/"} replace />} />
    </Routes>
  );
}
