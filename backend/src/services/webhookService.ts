import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import { supabaseAdmin } from "../config/supabase.js";
import { env } from "../config/env.js";
import { decryptSecret, encryptSecret } from "../security/crypto.js";
import { badRequest, notFound, serverError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

export const WEBHOOK_EVENTS = [
  "job.completed",
  "job.failed",
  "clip.rendered",
  "publish.completed",
  "publish.failed",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

const MAX_WEBHOOKS_PER_USER = 10;
const DELIVERY_TIMEOUT_MS = 8_000;
const MAX_DELIVERY_ATTEMPTS = 2;
const RETRY_DELAY_MS = 750;

export function isPrivateOrReservedIp(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (clean === "localhost" || clean.endsWith(".localhost") || clean.endsWith(".local") || clean.endsWith(".internal")) {
    return true;
  }
  const ipKind = net.isIP(clean);
  if (ipKind === 4) {
    const parts = clean.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // cloud metadata & link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
  }
  if (ipKind === 6) {
    if (clean === "::1" || clean === "::" || clean.startsWith("fe80:") || clean.startsWith("fc") || clean.startsWith("fd")) {
      return true;
    }
    if (clean.startsWith("::ffff:")) {
      return isPrivateOrReservedIp(clean.slice(7));
    }
  }
  return false;
}

/** Validates webhook target URL to block SSRF to loopback, private, or cloud metadata addresses. */
export function validateWebhookUrl(raw: string, opts?: { allowHttp?: boolean }): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw badRequest("Invalid webhook URL");
  }
  const allowHttp = opts?.allowHttp ?? !env.isProd;
  if (u.protocol !== "https:" && !(allowHttp && u.protocol === "http:")) {
    throw badRequest("Webhook URL must use https://");
  }
  if (u.username || u.password) {
    throw badRequest("Webhook URL must not include embedded credentials");
  }
  if (isPrivateOrReservedIp(u.hostname)) {
    throw badRequest("Webhook URL cannot target localhost, private networks, or metadata endpoints");
  }
  return u.toString();
}

/**
 * Resolves DNS right before outbound delivery to defend against DNS rebinding SSRF
 * (where a public hostname resolves to loopback, RFC1918, or 169.254.169.254).
 */
export async function assertWebhookHostSafe(
  safeUrl: string,
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>> = (h) =>
    dns.lookup(h, { all: true }),
): Promise<void> {
  const u = new URL(safeUrl);
  const cleanHost = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(cleanHost)) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw badRequest("Webhook IP address is private or reserved");
    }
    return;
  }
  let records: Array<{ address: string }>;
  try {
    records = await lookupFn(cleanHost);
  } catch {
    throw badRequest("Webhook hostname could not be resolved");
  }
  if (!records.length) {
    throw badRequest("Webhook hostname resolved to no addresses");
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw badRequest("Webhook hostname resolves to a private, loopback, or metadata IP");
    }
  }
}

export function signWebhookPayload(secret: string, body: string, timestamp: number): string {
  const mac = crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

export function verifyWebhookSignature(secret: string, body: string, header: string): boolean {
  const match = header.match(/^t=(\d+),v1=([a-f0-9]{64})$/);
  if (!match) return false;
  const expected = signWebhookPayload(secret, body, Number(match[1]));
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function listWebhooks(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_webhooks")
    .select(
      "id, name, url, events, secret_prefix, enabled, last_status_code, last_delivered_at, last_error, failure_count, created_at, updated_at",
    )
    .eq("user_id", userId)
    .order("created_at", { ascending: false });
  if (error) throw serverError(error.message);
  return data ?? [];
}

export async function createWebhook(params: {
  userId: string;
  name: string;
  url: string;
  events?: WebhookEvent[];
}) {
  const name = params.name.trim().slice(0, 80);
  if (!name) throw badRequest("Webhook name is required");
  const safeUrl = validateWebhookUrl(params.url);

  const events = (params.events?.length ? params.events : [...WEBHOOK_EVENTS]).filter((e): e is WebhookEvent =>
    (WEBHOOK_EVENTS as readonly string[]).includes(e),
  );
  if (!events.length) throw badRequest("Select at least one webhook event");

  const { count, error: cErr } = await supabaseAdmin
    .from("ac_webhooks")
    .select("id", { count: "exact", head: true })
    .eq("user_id", params.userId);
  if (cErr) throw serverError(cErr.message);
  if ((count ?? 0) >= MAX_WEBHOOKS_PER_USER) {
    throw badRequest(`Maximum ${MAX_WEBHOOKS_PER_USER} webhooks per account`);
  }

  const signingSecret = `whsec_${crypto.randomBytes(24).toString("hex")}`;
  const { ciphertext } = encryptSecret(signingSecret);

  const { data, error } = await supabaseAdmin
    .from("ac_webhooks")
    .insert({
      user_id: params.userId,
      name,
      url: safeUrl,
      events,
      encrypted_secret: ciphertext,
      secret_prefix: signingSecret.slice(0, 14),
      enabled: true,
    })
    .select(
      "id, name, url, events, secret_prefix, enabled, last_status_code, last_delivered_at, last_error, failure_count, created_at, updated_at",
    )
    .single();
  if (error) throw serverError(error.message);

  // Return signing secret once on creation; stored encrypted at rest via AES-256-GCM.
  return { ...data, signing_secret: signingSecret };
}

export async function updateWebhook(
  webhookId: string,
  userId: string,
  patch: { name?: string; url?: string; events?: WebhookEvent[]; enabled?: boolean },
) {
  const { data: existing, error: fErr } = await supabaseAdmin
    .from("ac_webhooks")
    .select("id, user_id")
    .eq("id", webhookId)
    .maybeSingle();
  if (fErr) throw serverError(fErr.message);
  if (!existing || existing.user_id !== userId) throw notFound("Webhook not found");

  const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (patch.name !== undefined) update.name = patch.name.trim().slice(0, 80);
  if (patch.url !== undefined) update.url = validateWebhookUrl(patch.url);
  if (patch.events !== undefined) {
    const valid = patch.events.filter((e): e is WebhookEvent => (WEBHOOK_EVENTS as readonly string[]).includes(e));
    if (!valid.length) throw badRequest("Select at least one webhook event");
    update.events = valid;
  }
  if (patch.enabled !== undefined) {
    update.enabled = patch.enabled;
    if (patch.enabled) update.failure_count = 0;
  }

  const { data, error } = await supabaseAdmin
    .from("ac_webhooks")
    .update(update)
    .eq("id", webhookId)
    .eq("user_id", userId)
    .select(
      "id, name, url, events, secret_prefix, enabled, last_status_code, last_delivered_at, last_error, failure_count, created_at, updated_at",
    )
    .single();
  if (error) throw serverError(error.message);
  return data;
}

export async function deleteWebhook(webhookId: string, userId: string) {
  const { data: existing, error: fErr } = await supabaseAdmin
    .from("ac_webhooks")
    .select("id, user_id")
    .eq("id", webhookId)
    .maybeSingle();
  if (fErr) throw serverError(fErr.message);
  if (!existing || existing.user_id !== userId) throw notFound("Webhook not found");

  const { error } = await supabaseAdmin.from("ac_webhooks").delete().eq("id", webhookId).eq("user_id", userId);
  if (error) throw serverError(error.message);
}

export async function listWebhookDeliveries(webhookId: string, userId: string, limit = 25) {
  const { data: existing } = await supabaseAdmin
    .from("ac_webhooks")
    .select("id, user_id")
    .eq("id", webhookId)
    .maybeSingle();
  if (!existing || existing.user_id !== userId) throw notFound("Webhook not found");

  const { data, error } = await supabaseAdmin
    .from("ac_webhook_deliveries")
    .select("id, event, status_code, ok, attempt, duration_ms, error, created_at")
    .eq("webhook_id", webhookId)
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(100, limit)));
  if (error) throw serverError(error.message);
  return data ?? [];
}

async function deliverOne(
  hook: { id: string; user_id: string; url: string; encrypted_secret: string; failure_count: number },
  event: string,
  payloadData: Record<string, unknown>,
) {
  const deliveryId = crypto.randomUUID();
  const timestamp = Math.floor(Date.now() / 1000);
  const envelope = {
    id: deliveryId,
    event,
    created_at: new Date(timestamp * 1000).toISOString(),
    data: payloadData,
  };
  const body = JSON.stringify(envelope);

  let statusCode: number | null = null;
  let ok = false;
  let errMsg: string | null = null;
  let attempt = 1;
  const t0 = Date.now();

  try {
    const safeUrl = validateWebhookUrl(hook.url);
    await assertWebhookHostSafe(safeUrl);
    const secret = decryptSecret(hook.encrypted_secret);
    const signature = signWebhookPayload(secret, body, timestamp);

    for (attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
      statusCode = null;
      errMsg = null;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), DELIVERY_TIMEOUT_MS);
      let retryable = false;
      try {
        const res = await fetch(safeUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "ClipForgeAI-Webhooks/1.0",
            "x-clipforge-event": event,
            "x-clipforge-delivery": deliveryId,
            "x-clipforge-signature": signature,
          },
          body,
          redirect: "manual",
          signal: ctrl.signal,
        });
        statusCode = res.status;
        ok = res.status >= 200 && res.status < 300;
        if (ok) break;
        errMsg = `Endpoint responded with HTTP ${res.status}`;
        retryable = res.status >= 500 || res.status === 429;
      } catch (e) {
        errMsg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        retryable = true;
      } finally {
        clearTimeout(timer);
      }
      if (!retryable || attempt >= MAX_DELIVERY_ATTEMPTS) break;
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * attempt));
    }
  } catch (e) {
    errMsg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  }

  const durationMs = Date.now() - t0;

  await supabaseAdmin.from("ac_webhook_deliveries").insert({
    webhook_id: hook.id,
    user_id: hook.user_id,
    event,
    payload: envelope,
    status_code: statusCode,
    ok,
    attempt: Math.min(attempt, MAX_DELIVERY_ATTEMPTS),
    duration_ms: durationMs,
    error: errMsg,
  });

  await supabaseAdmin
    .from("ac_webhooks")
    .update({
      last_status_code: statusCode,
      last_delivered_at: new Date().toISOString(),
      last_error: ok ? null : errMsg,
      failure_count: ok ? 0 : Number(hook.failure_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq("id", hook.id);

  return { delivery_id: deliveryId, ok, status_code: statusCode, duration_ms: durationMs, error: errMsg };
}

export async function dispatchWebhookEvent(
  userId: string,
  event: WebhookEvent,
  data: Record<string, unknown>,
): Promise<{ attempted: number; delivered: number }> {
  const { data: hooks, error } = await supabaseAdmin
    .from("ac_webhooks")
    .select("id, user_id, url, encrypted_secret, events, failure_count")
    .eq("user_id", userId)
    .eq("enabled", true);
  if (error || !hooks?.length) return { attempted: 0, delivered: 0 };

  const matching = hooks.filter((h) => Array.isArray(h.events) && h.events.includes(event));
  if (!matching.length) return { attempted: 0, delivered: 0 };

  const results = await Promise.allSettled(matching.map((h) => deliverOne(h, event, data)));
  let delivered = 0;
  for (const r of results) {
    if (r.status === "fulfilled" && r.value.ok) delivered++;
    else if (r.status === "rejected") {
      logger.warn({ event, err: String(r.reason) }, "webhook delivery error");
    }
  }
  return { attempted: matching.length, delivered };
}

export async function sendTestWebhook(webhookId: string, userId: string) {
  const { data: hook, error } = await supabaseAdmin
    .from("ac_webhooks")
    .select("id, user_id, url, encrypted_secret, failure_count")
    .eq("id", webhookId)
    .maybeSingle();
  if (error) throw serverError(error.message);
  if (!hook || hook.user_id !== userId) throw notFound("Webhook not found");

  return deliverOne(hook, "webhook.test", {
    message: "Test delivery from ClipForge AI",
    webhook_id: hook.id,
  });
}
