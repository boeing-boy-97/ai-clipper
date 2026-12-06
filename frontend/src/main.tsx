import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { MISSING_CONFIG } from "./services/api";
import ConfigError from "./pages/ConfigError/ConfigError";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      {MISSING_CONFIG ? <ConfigError /> : <App />}
    </BrowserRouter>
  </React.StrictMode>,
);
