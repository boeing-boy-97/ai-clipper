import pino from "pino";
import { env } from "../config/env.js";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.apikey",
      "req.headers['x-worker-token']",
      "*.authorization",
      "*.apikey",
      "*.apiKey",
      "*.api_key",
      "*.access_token",
      "*.refresh_token",
      "*.idToken",
      "*.id_token",
      "*.token",
      "*.secret",
      "*.client_secret",
      "*.encrypted_secret",
      "*.private_key",
      "*.password",
      "*.service_role",
      "*.jwtSecret",
      "*.workerToken",
      "*.credentialEncryptionKey",
      "*.supabaseServiceRoleKey",
      "*.SUPABASE_SERVICE_ROLE_KEY",
    ],
    censor: "[redacted]",
  },
  base: { service: "api", env: env.nodeEnv },
});
