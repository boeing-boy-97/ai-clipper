/**
 * Minimal API used by `rate-limit-shared.test.mjs` to prove the real limiter shares state across
 * processes without the cost of driving a heavy production route.
 *
 * It mounts the compiled middleware — not a copy of it — behind an identity selected by the
 * `x-test-caller` header, so two processes can be shown to hold one budget per caller. Nothing here
 * is imported by the app.
 */
import express from "express";
import { rateLimit, rateLimitStore } from "../dist/middleware/rateLimit.js";

const app = express();
const port = Number(process.env.PORT ?? 0);

app.use(express.json());
app.get("/health", (_req, res) => res.json({ ok: true, store: rateLimitStore() }));

// 5 per minute per caller. Small enough to exhaust in a handful of calls, which is what makes the
// cross-process assertion meaningful rather than "the number went up".
app.post(
  "/limited",
  rateLimit({ windowMs: 60_000, max: 5, key: (req) => String(req.headers["x-test-caller"] ?? "anon") }),
  (req, res) => res.json({ ok: true, pid: process.pid }),
);

const server = app.listen(port, "127.0.0.1", () => {
  // The parent waits for the health endpoint, so the port is announced implicitly.
  process.stdout.write(`listening ${server.address().port}\n`);
});

for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
