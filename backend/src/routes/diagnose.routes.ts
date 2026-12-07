import { Router } from "express";
import { env } from "../config/env.js";
import { diagnoseFirebase, logDiagnosis } from "../services/firebaseDiagnose.js";
import { badRequest } from "../utils/errors.js";

/**
 * Firebase Auth diagnostics.
 *
 * `auth/internal-error` is a catch-all on the client; the real cause (expired
 * API key, usage limit, disabled provider) is only visible from the Identity
 * Toolkit API, which the browser cannot call cross-origin. This endpoint performs
 * the probe server-side and returns a precise, actionable diagnosis so the
 * frontend can show the user the actual root cause instead of a generic message.
 *
 * The Firebase web API key is a PUBLIC key (it ships in the frontend bundle), so
 * accepting it as a query parameter leaks nothing. The probe is read-only: the
 * fake sign-in attempt uses deliberately-invalid credentials and creates no user.
 */
export const diagnoseRoutes = Router();

diagnoseRoutes.get("/firebase", async (req, res, next) => {
  try {
    const key = typeof req.query.key === "string" ? req.query.key.trim() : "";
    if (!key || !key.startsWith("AIza")) {
      throw badRequest(
        "Provide the Firebase web API key (starts with 'AIza') as the 'key' query parameter.",
      );
    }

    const diag = await diagnoseFirebase(key, env.firebaseProjectId);
    logDiagnosis(diag);
    res.json({ success: true, data: diag });
  } catch (e) {
    next(e);
  }
});
