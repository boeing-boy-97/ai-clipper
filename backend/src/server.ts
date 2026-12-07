import { buildApp } from "./app.js";
import { env, supabaseConfigDiagnostics } from "./config/env.js";
import { isSupabaseConfigured, nonSecretSupabaseMeta } from "./config/supabase.js";
import { evaluateReadiness } from "./services/readiness.js";
import { logger } from "./utils/logger.js";
import { runDueWorkflows } from "./services/automationService.js";
import { runPublisherTick } from "./services/publisherService.js";

const app = buildApp();
const server = app.listen(env.port, "0.0.0.0", () => {
  logger.info(
    {
      port: env.port,
      storage: env.storageDriver,
      youtube: env.youtubeDownloadEnabled,
      drive: env.driveDownloadEnabled,
      inProcessPublisher: env.inProcessPublisher,
      internalScheduler: env.internalSchedulerEnabled,
      firebaseProjectId: env.firebaseProjectId,
      firebaseProjectIdExplicit: env.firebaseProjectIdExplicit,
      supabase: nonSecretSupabaseMeta(),
    },
    "API listening",
  );

  for (const warning of supabaseConfigDiagnostics.warnings) {
    logger.warn({ supabase: nonSecretSupabaseMeta() }, warning);
  }

  if (env.isProd && !env.firebaseProjectIdExplicit) {
    logger.warn(
      { firebaseProjectId: env.firebaseProjectId },
      "FIREBASE_PROJECT_ID is not set explicitly; using built-in default project ID",
    );
  }

  // Non-blocking startup dependency verification so Render deploy logs immediately
  // show if Supabase rejects SUPABASE_SERVICE_ROLE_KEY or is unreachable.
  if (isSupabaseConfigured) {
    void evaluateReadiness()
      .then(({ ready, checks, worker }) => {
        if (ready) {
          logger.info({ supabase: nonSecretSupabaseMeta(), worker }, "Startup readiness probe passed (DB + Auth Admin)");
          if (worker.warning) {
            logger.warn({ worker }, worker.warning);
          }
        } else {
          logger.error(
            { checks, supabase: nonSecretSupabaseMeta() },
            "Startup readiness probe FAILED — authenticated requests will return 503 until Supabase credentials are fixed",
          );
        }
      })
      .catch((err: unknown) => {
        logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          "Startup readiness probe threw",
        );
      });
  }
});

// Optional built-in scheduler loop for production deployments without an external cron or
// standalone publisher worker. Both calls use atomic compare-and-set claims and lease fencing,
// so running this alongside the Python publisher container cannot double-start or double-publish.
let schedulerTimer: NodeJS.Timeout | null = null;
let schedulerBusy = false;

if (env.internalSchedulerEnabled && isSupabaseConfigured) {
  const intervalMs = env.schedulerPollSeconds * 1000;
  schedulerTimer = setInterval(async () => {
    if (schedulerBusy) return;
    schedulerBusy = true;
    try {
      const auto = await runDueWorkflows({ limit: 5 });
      if (auto.started.length > 0) {
        logger.info({ started: auto.started.length }, "internal scheduler started due workflows");
      }
      if (env.inProcessPublisher) {
        const pub = await runPublisherTick(`api-scheduler:${process.pid}`);
        if (pub.claimed > 0 || pub.released > 0 || pub.recovered > 0) {
          logger.info(
            { released: pub.released, claimed: pub.claimed, recovered: pub.recovered },
            "internal scheduler ran publishing tick",
          );
        }
      }
    } catch (e) {
      logger.debug({ err: e instanceof Error ? e.message : e }, "internal scheduler tick skipped");
    } finally {
      schedulerBusy = false;
    }
  }, intervalMs);
  schedulerTimer.unref();
}

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    logger.info({ sig }, "shutting down");
    if (schedulerTimer) clearInterval(schedulerTimer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
