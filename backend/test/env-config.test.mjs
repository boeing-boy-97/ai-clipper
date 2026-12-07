/**
 * Production env validation — run with `npm test` (node:test, no new dependencies).
 *
 * Regression test for the Render deploy loop where the API crashed on the
 * first missing variable (SUPABASE_URL), restarted, and only then named the
 * next one. Production boot must list every missing/invalid required
 * variable in a single error. The module is imported in a child process with
 * a scrubbed environment (and an empty cwd, so no local .env leaks in via
 * dotenv) because env.ts validates at import time.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const envModuleUrl = new URL("../dist/config/env.js", import.meta.url).href;

async function importEnvInProduction(extraEnv = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "env-config-test-"));
  try {
    await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(envModuleUrl)})`],
      { cwd, env: { NODE_ENV: "production", PATH: process.env.PATH ?? "", ...extraEnv } },
    );
    return { code: 0, output: "" };
  } catch (err) {
    return { code: err.code ?? 1, output: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

test("production boot lists every missing required variable at once", async () => {
  const { code, output } = await importEnvInProduction();
  assert.notEqual(code, 0, "importing env.ts without required vars must fail in production");
  for (const name of ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "JWT_SECRET", "WORKER_TOKEN", "CREDENTIAL_ENCRYPTION_KEY"]) {
    assert.match(output, new RegExp(name), `error should name ${name}`);
  }
});

test("production boot passes with all required variables set", async () => {
  const { code, output } = await importEnvInProduction({
    SUPABASE_URL: "https://unit-test.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "unit-test-service-role-key",
    JWT_SECRET: "unit-test-jwt-secret-0123456789",
    WORKER_TOKEN: "unit-test-worker-token-0123456789",
    CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  });
  assert.equal(code, 0, output);
});

test("production boot rejects a malformed SUPABASE_URL", async () => {
  const { code, output } = await importEnvInProduction({
    SUPABASE_URL: "not-a-valid-url",
    SUPABASE_SERVICE_ROLE_KEY: "unit-test-service-role-key",
    JWT_SECRET: "unit-test-jwt-secret-0123456789",
    WORKER_TOKEN: "unit-test-worker-token-0123456789",
    CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  });
  assert.notEqual(code, 0, "malformed SUPABASE_URL must fail in production");
  assert.match(output, /SUPABASE_URL/);
});

test("development boot survives missing or malformed SUPABASE_URL without crashing", async () => {
  const supabaseModuleUrl = new URL("../dist/config/supabase.js", import.meta.url).href;
  const cwd = mkdtempSync(join(tmpdir(), "env-config-dev-test-"));
  await execFileAsync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const m = await import(${JSON.stringify(supabaseModuleUrl)}); if (m.isSupabaseConfigured !== false) throw new Error("expected false");`,
    ],
    {
      cwd,
      env: {
        NODE_ENV: "development",
        SUPABASE_URL: "not-a-valid-url",
        PATH: process.env.PATH ?? "",
      },
    },
  );
});
