import type { NextFunction, Request, Response } from "express";
import { getUserFromToken } from "../config/supabase.js";
import { unauthorized } from "../utils/errors.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: { id: string; email?: string };
    }
  }
}

export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) throw unauthorized("Missing bearer token");
    const user = await getUserFromToken(token);
    if (!user) throw unauthorized("Invalid or expired session");
    req.user = { id: user.id, email: user.email };
    next();
  } catch (e) {
    next(e);
  }
}
