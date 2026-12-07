import { Router } from "express";
import { z } from "zod";
import { mapSupabaseErrorToHttp, supabaseAdmin } from "../config/supabase.js";

export const notificationRoutes = Router();

notificationRoutes.get("/", async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("ac_notifications")
      .select("id, kind, severity, title, body, link, read_at, created_at, job_id")
      .eq("user_id", req.user!.id)
      .eq("audience", "user")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw mapSupabaseErrorToHttp(error, "notifications.list");
    const unread = (data ?? []).filter((n) => !n.read_at).length;
    res.json({ success: true, data: data ?? [], unread });
  } catch (e) { next(e); }
});

notificationRoutes.patch("/:id/read", async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    const { error } = await supabaseAdmin
      .from("ac_notifications").update({ read_at: new Date().toISOString() })
      .eq("id", id).eq("user_id", req.user!.id);
    if (error) throw mapSupabaseErrorToHttp(error, "notifications.markRead");
    res.json({ success: true });
  } catch (e) { next(e); }
});

notificationRoutes.patch("/:id/unread", async (req, res, next) => {
  try {
    const id = z.string().uuid().parse(req.params.id);
    const { error } = await supabaseAdmin
      .from("ac_notifications").update({ read_at: null })
      .eq("id", id).eq("user_id", req.user!.id);
    if (error) throw mapSupabaseErrorToHttp(error, "notifications.markUnread");
    res.json({ success: true });
  } catch (e) { next(e); }
});

notificationRoutes.post("/read-all", async (req, res, next) => {
  try {
    const { error } = await supabaseAdmin
      .from("ac_notifications").update({ read_at: new Date().toISOString() })
      .eq("user_id", req.user!.id).is("read_at", null);
    if (error) throw mapSupabaseErrorToHttp(error, "notifications.readAll");
    res.json({ success: true });
  } catch (e) { next(e); }
});
