import pino from "pino";
import { env } from "../config/env.js";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: {
    paths: [
      "req.headers.authorization",
      "*.access_token",
      "*.refresh_token",
      "*.apiKey",
      "*.service_role",
      "*.SUPABASE_SERVICE_ROLE_KEY",
    ],
    censor: "[redacted]",
  },
  base: { service: "api", env: env.nodeEnv },
});
