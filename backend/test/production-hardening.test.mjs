/**
 * Targeted tests for production hardening fixes:
 *  - Webhook DNS-rebinding SSRF guard (`assertWebhookHostSafe` + `isPrivateOrReservedIp`)
 *  - Publishing lifecycle webhook dispatch (`publish.completed` / `publish.failed`)
 *  - Retry backoff on transient webhook delivery failures
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

test("assertWebhookHostSafe blocks DNS rebinding to loopback, RFC1918, and cloud metadata IPs", async () => {
  const { assertWebhookHostSafe, isPrivateOrReservedIp } = await import(
    "../dist/services/webhookService.js"
  );

  // Direct helper assertions
  assert.equal(isPrivateOrReservedIp("127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("10.0.0.5"), true);
  assert.equal(isPrivateOrReservedIp("172.16.0.1"), true);
  assert.equal(isPrivateOrReservedIp("192.168.1.10"), true);
  assert.equal(isPrivateOrReservedIp("169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("100.64.0.1"), true);
  assert.equal(isPrivateOrReservedIp("::1"), true);
  assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);

  // Public domain resolving to metadata IP MUST be rejected
  await assert.rejects(
    () =>
      assertWebhookHostSafe("https://hooks.example.com/cb", async () => [
        { address: "169.254.169.254" },
      ]),
    /private, loopback, or metadata/i,
  );

  // Mixed A records (one public + one private) MUST be rejected
  await assert.rejects(
    () =>
      assertWebhookHostSafe("https://dual.example.com/cb", async () => [
        { address: "93.184.216.34" },
        { address: "10.20.30.40" },
      ]),
    /private, loopback, or metadata/i,
  );

  // IPv6 loopback resolution MUST be rejected
  await assert.rejects(
    () =>
      assertWebhookHostSafe("https://v6.example.com/cb", async () => [
        { address: "::1" },
      ]),
    /private, loopback, or metadata/i,
  );

  // Empty DNS response or NXDOMAIN MUST be rejected
  await assert.rejects(
    () => assertWebhookHostSafe("https://empty.example.com/cb", async () => []),
    /no addresses/i,
  );
  await assert.rejects(
    () =>
      assertWebhookHostSafe("https://missing.example.com/cb", async () => {
        throw new Error("ENOTFOUND");
      }),
    /could not be resolved/i,
  );

  // Strictly public IPv4 resolution MUST pass
  await assert.doesNotReject(() =>
    assertWebhookHostSafe("https://hooks.example.com/cb", async () => [
      { address: "93.184.216.34" },
    ]),
  );
});

test("publisherService wires publish.completed and publish.failed webhook events", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "src/services/publisherService.ts"),
    "utf8",
  );
  assert.match(src, /dispatchWebhookEvent\([^)]*"publish\.completed"/);
  assert.match(src, /dispatchWebhookEvent\([^)]*"publish\.failed"/);
});

test("webhookService applies DNS check and bounded retry on transient 5xx/429 failures", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "src/services/webhookService.ts"),
    "utf8",
  );
  assert.match(src, /await assertWebhookHostSafe\(safeUrl\)/);
  assert.match(src, /MAX_DELIVERY_ATTEMPTS\s*=\s*2/);
  assert.match(src, /res\.status\s*>=\s*500\s*\|\|\s*res\.status\s*===\s*429/);
});
