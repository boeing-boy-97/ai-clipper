import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import Root from "./App";
import { MISSING_CONFIG } from "./services/api";
import ConfigError from "./pages/ConfigError/ConfigError";
import { ErrorBoundary } from "./components/feedback/ErrorBoundary";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <BrowserRouter>
        {MISSING_CONFIG ? <ConfigError /> : <Root />}
      </BrowserRouter>
    </ErrorBoundary>
  </React.StrictMode>,
);
