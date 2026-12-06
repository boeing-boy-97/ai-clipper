import { buildApp } from "./app.js";
import { env } from "./config/env.js";
import { logger } from "./utils/logger.js";

const app = buildApp();
const server = app.listen(env.port, "0.0.0.0", () => {
  logger.info({ port: env.port, storage: env.storageDriver, youtube: env.youtubeDownloadEnabled }, "API listening");
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    logger.info({ sig }, "shutting down");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
