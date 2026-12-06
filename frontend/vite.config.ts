import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: 3000,
    strictPort: false,
    // allow Arena/Railway/ngrok style preview hosts
    allowedHosts: true,
    proxy: {
      "/api": { target: process.env.VITE_PROXY_TARGET ?? "http://localhost:8080", changeOrigin: true },
    },
  },
  preview: { host: "0.0.0.0", port: 3000, allowedHosts: true },
  build: {
    // Route-level code splitting keeps the public landing/login entry chunk small.
    // Split the React runtime into its own long-cacheable vendor chunk so app
    // updates don't force browsers to re-download React.
    // Disable the modulepreload polyfill so the built HTML contains no inline
    // script — this lets a strict CSP use `script-src 'self'` (all modern
    // browsers support modulepreload natively).
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        manualChunks: {
          "react-vendor": ["react", "react-dom", "react-router-dom"],
        },
      },
    },
    chunkSizeWarningLimit: 900,
  },
});
