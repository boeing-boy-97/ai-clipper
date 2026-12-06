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
});
