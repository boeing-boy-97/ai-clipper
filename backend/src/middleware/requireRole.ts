import type { NextFunction, Request, Response } from "express";
import { supabaseAdmin } from "../config/supabase.js";
import { forbidden, serverError } from "../utils/errors.js";

/** Role gate backed by ac_profiles.role — never trusted from the client. */
export function requireRole(...roles: Array<"user" | "owner" | "admin">) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const { data, error } = await supabaseAdmin
        .from("ac_profiles").select("role, byok_allowed").eq("id", req.user!.id).maybeSingle();
      if (error) throw serverError(error.message);
      if (!data || !roles.includes(data.role)) throw forbidden("Owner access required");
      (req as Request & { profile?: { role: string; byok_allowed: boolean } }).profile = data;
      next();
    } catch (e) { next(e); }
  };
}
