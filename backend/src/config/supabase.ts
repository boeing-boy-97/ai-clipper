import { createClient } from "@supabase/supabase-js";
import { env } from "./env.js";

/**
 * Node 20 has no native WebSocket, which supabase-js touches when it initialises the
 * realtime client. We never use realtime on the server, so polyfill it once to avoid a
 * hard crash on older Node runtimes (Railway images < Node 22).
 */
if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === "undefined") {
  const ws = await import("ws");
  (globalThis as { WebSocket?: unknown }).WebSocket = ws.default ?? ws.WebSocket;
}

/** Service-role client — backend only. Bypasses RLS; never expose to the browser. */
export const supabaseAdmin = createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

/** Verifies a Supabase access token and returns the user, or null. */
export async function getUserFromToken(token: string) {
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data.user) return null;
  return data.user;
}
