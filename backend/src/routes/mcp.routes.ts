import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { authenticateMcp } from "../middleware/authenticate.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { assertProjectOwner, createProject, getProjectDetail, listProjects } from "../services/projectService.js";
import { cancelJob, getJob, listJobs, retryJob } from "../services/jobService.js";
import { getClip, getDownloadUrl, listUserClips, updateClip } from "../services/clipService.js";
import { formatCaptions, rebaseCuesForClip, type CaptionFormat } from "../services/captionExportService.js";
import {
  generateStudioChapters,
  generateStudioDescription,
  generateStudioTitles,
  translateCaptionCues,
} from "../services/studioService.js";
import { computeAutoTrimEdl, type TranscriptSegment } from "../services/silenceTrimService.js";
import { scheduleWeekBatch } from "../services/scheduleWeekService.js";
import { supabaseAdmin } from "../config/supabase.js";

/**
 * Zero-dependency Streamable-HTTP Model Context Protocol (MCP) server (`POST /mcp`).
 *
 * Inspired by OpenShorts `mcp_server.py`: exposes ClipForgeAI's core video-clipping,
 * Studio, caption-export, and batch-scheduling tools to Claude Desktop, ChatGPT, Cursor,
 * and n8n agents over standard JSON-RPC 2.0.
 *
 * Security invariants:
 * - Every `POST /mcp` call passes through `authenticate` (Firebase session JWT OR scoped
 *   `cf_live_*` API key). Unauthenticated requests return 401.
 * - Mutating tools require `"write"` scope (and `"publish"` scope for scheduling posts)
 *   when invoked with an API key — read-only keys cannot mutate or publish.
 * - Every tool enforces tenant ownership via the same service layer as REST routes.
 */

const PROTOCOL_VERSION = "2025-03-26";

export type McpToolSpec = {
  name: string;
  description: string;
  requiredScope: "read" | "write" | "publish";
  inputSchema: Record<string, unknown>;
};

export const MCP_TOOLS: McpToolSpec[] = [
  {
    name: "list_projects",
    description: "List all ClipForgeAI video projects belonging to the authenticated user.",
    requiredScope: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_project",
    description: "Get a project's metadata, media sources, and processing jobs.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: { project_id: { type: "string", format: "uuid" } },
      required: ["project_id"],
    },
  },
  {
    name: "list_jobs",
    description: "List background video processing & re-render jobs with optional status filter.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["queued", "processing", "retrying", "completed", "failed", "cancelled"] },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "get_job",
    description: "Inspect a single job's live stage, progress percent, and error details.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string", format: "uuid" } },
      required: ["job_id"],
    },
  },
  {
    name: "retry_job",
    description: "Re-queue a failed or cancelled processing/render job with fresh attempts.",
    requiredScope: "write",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string", format: "uuid" } },
      required: ["job_id"],
    },
  },
  {
    name: "cancel_job",
    description: "Cancel a queued, processing, or retrying job.",
    requiredScope: "write",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string", format: "uuid" } },
      required: ["job_id"],
    },
  },
  {
    name: "list_clips",
    description: "List generated vertical clips across all projects or filtered by project_id/status.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", format: "uuid" },
        status: { type: "string", enum: ["queued", "rendering", "completed", "failed"] },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "get_clip",
    description: "Fetch a single clip with signed preview URL, download URL, transcript segments, and style settings.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: { clip_id: { type: "string", format: "uuid" } },
      required: ["clip_id"],
    },
  },
  {
    name: "export_clip_captions",
    description: "Export a clip's captions in srt, vtt, txt, or word-timestamped json format.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string", format: "uuid" },
        format: { type: "string", enum: ["srt", "vtt", "txt", "json"], default: "srt" },
      },
      required: ["clip_id"],
    },
  },
  {
    name: "generate_studio_titles",
    description: "Generate up to 10 YouTube title options paired with 1-4 word thumbnail text and mobile 50-char checks.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", format: "uuid" },
        clip_id: { type: "string", format: "uuid" },
        refinement_prompt: { type: "string", maxLength: 300 },
      },
    },
  },
  {
    name: "generate_studio_chapters",
    description: "Generate YouTube timestamped chapter markers from a project's transcript.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", format: "uuid" },
        max_chapters: { type: "integer", minimum: 3, maximum: 20 },
      },
      required: ["project_id"],
    },
  },
  {
    name: "schedule_week_batch",
    description: "Spread completed clips across upcoming days on connected social accounts, skipping occupied slots.",
    requiredScope: "publish",
    inputSchema: {
      type: "object",
      properties: {
        clip_ids: { type: "array", items: { type: "string", format: "uuid" }, minItems: 1, maxItems: 20 },
        social_account_ids: { type: "array", items: { type: "string", format: "uuid" }, minItems: 1, maxItems: 10 },
        start_date: { type: "string" },
        preferred_hour_utc: { type: "integer", minimum: 0, maximum: 23, default: 15 },
        days_interval: { type: "integer", minimum: 1, maximum: 14, default: 1 },
        privacy: { type: "string", enum: ["private", "unlisted", "public"], default: "private" },
      },
      required: ["clip_ids", "social_account_ids"],
    },
  },
  {
    name: "create_project",
    description: "Create a new ClipForgeAI video project ready for upload or authorized YouTube import.",
    requiredScope: "write",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 120 },
        youtube_url: { type: "string" },
      },
      required: ["name"],
    },
  },
  {
    name: "generate_studio_description",
    description: "Generate a full SEO-ready YouTube description with summary, takeaways, chapters & hashtags.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", format: "uuid" },
        language: { type: "string", maxLength: 16 },
      },
      required: ["project_id"],
    },
  },
  {
    name: "translate_clip_captions",
    description: "Translate a clip's subtitles into 20+ languages (free via BYOK Gemini or local Ollama/Groq) in srt/vtt/txt/json.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string", format: "uuid" },
        target_language: { type: "string", minLength: 2, maxLength: 16 },
        format: { type: "string", enum: ["srt", "vtt", "txt", "json"], default: "srt" },
      },
      required: ["clip_id", "target_language"],
    },
  },
  {
    name: "auto_trim_clip_silences",
    description: "Pro Mode: calculate dead-air jump-cut edit_segments from transcript word gaps (optionally saving to the clip).",
    requiredScope: "write",
    inputSchema: {
      type: "object",
      properties: {
        clip_id: { type: "string", format: "uuid" },
        min_gap_seconds: { type: "number", minimum: 0.35, maximum: 3.0, default: 0.65 },
        apply: { type: "boolean", default: false },
      },
      required: ["clip_id"],
    },
  },
];

export function hasMcpScope(
  user: { authMethod?: "session" | "api_key"; scopes?: string[] },
  needed: "read" | "write" | "publish",
): boolean {
  if (user.authMethod !== "api_key") return true;
  const scopes = user.scopes ?? ["read"];
  return scopes.includes(needed);
}

async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
  user: { id: string; authMethod?: "session" | "api_key"; scopes?: string[] },
): Promise<unknown> {
  const spec = MCP_TOOLS.find((t) => t.name === name);
  if (!spec) {
    const err = new Error(`Unknown MCP tool: ${name}`) as Error & { code?: number };
    err.code = -32601;
    throw err;
  }
  if (!hasMcpScope(user, spec.requiredScope)) {
    const err = new Error(`API key lacks required scope '${spec.requiredScope}' for tool '${name}'`) as Error & {
      code?: number;
    };
    err.code = -32003;
    throw err;
  }

  switch (name) {
    case "list_projects":
      return listProjects(user.id);
    case "get_project": {
      const id = z.string().uuid().parse(args.project_id);
      return getProjectDetail(id, user.id);
    }
    case "list_jobs": {
      const status = typeof args.status === "string" ? args.status : undefined;
      const limit = typeof args.limit === "number" ? args.limit : 25;
      return listJobs(user.id, { status, limit });
    }
    case "get_job": {
      const id = z.string().uuid().parse(args.job_id);
      return getJob(id, user.id);
    }
    case "retry_job": {
      const id = z.string().uuid().parse(args.job_id);
      return retryJob(id, user.id);
    }
    case "cancel_job": {
      const id = z.string().uuid().parse(args.job_id);
      return cancelJob(id, user.id);
    }
    case "list_clips": {
      const projectId = typeof args.project_id === "string" ? z.string().uuid().parse(args.project_id) : undefined;
      const status = typeof args.status === "string" ? args.status : undefined;
      const limit = typeof args.limit === "number" ? args.limit : 50;
      return listUserClips(user.id, { projectId, status, limit });
    }
    case "get_clip": {
      const id = z.string().uuid().parse(args.clip_id);
      const clip = await getClip(id, user.id);
      const download = clip.status === "completed" ? await getDownloadUrl(id, user.id).catch(() => null) : null;
      return { ...clip, download };
    }
    case "export_clip_captions": {
      const id = z.string().uuid().parse(args.clip_id);
      const fmt = z.enum(["srt", "vtt", "txt", "json"]).default("srt").parse(args.format);
      const clip = await getClip(id, user.id);
      const cues = rebaseCuesForClip(
        (clip.segments ?? []) as Array<{ start_seconds: number; end_seconds: number; text: string; words?: null }>,
        Number(clip.start_seconds ?? 0),
        Number(clip.end_seconds ?? 0),
        clip.caption_text,
      );
      const formatted = formatCaptions(cues, fmt as CaptionFormat, { clipId: clip.id, title: clip.title });
      return { format: fmt, cue_count: cues.length, content: formatted.body };
    }
    case "generate_studio_titles": {
      const projectId = typeof args.project_id === "string" ? z.string().uuid().parse(args.project_id) : undefined;
      const clipId = typeof args.clip_id === "string" ? z.string().uuid().parse(args.clip_id) : undefined;
      let projectTitle = "Untitled video";
      let transcript = "";
      if (clipId) {
        const clip = await getClip(clipId, user.id);
        projectTitle = clip.title || projectTitle;
        transcript = clip.caption_text || "";
      } else if (projectId) {
        const project = await assertProjectOwner(projectId, user.id);
        projectTitle = project.youtube_title || project.name || projectTitle;
        const { data: tr } = await supabaseAdmin
          .from("ac_transcripts")
          .select("full_text")
          .eq("project_id", projectId)
          .eq("user_id", user.id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        transcript = tr?.full_text ?? "";
      }
      return generateStudioTitles({
        userId: user.id,
        projectTitle,
        transcript,
        refinementPrompt: typeof args.refinement_prompt === "string" ? args.refinement_prompt : undefined,
      });
    }
    case "generate_studio_chapters": {
      const projectId = z.string().uuid().parse(args.project_id);
      const project = await assertProjectOwner(projectId, user.id);
      const { data: tr } = await supabaseAdmin
        .from("ac_transcripts")
        .select("id")
        .eq("project_id", projectId)
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (!tr) return { chapters: [], formatted: "", note: "Transcript not available yet" };
      const { data: segs } = await supabaseAdmin
        .from("ac_transcript_segments")
        .select("start_seconds, end_seconds, text")
        .eq("transcript_id", tr.id)
        .order("idx", { ascending: true });
      return generateStudioChapters({
        userId: user.id,
        projectTitle: project.youtube_title || project.name || "Untitled video",
        segments: (segs ?? []) as Array<{ start_seconds: number; end_seconds: number; text: string }>,
        maxChapters: typeof args.max_chapters === "number" ? args.max_chapters : undefined,
      });
    }
    case "schedule_week_batch": {
      const parsed = z
        .object({
          clip_ids: z.array(z.string().uuid()).min(1).max(20),
          social_account_ids: z.array(z.string().uuid()).min(1).max(10),
          start_date: z.string().optional(),
          preferred_hour_utc: z.number().int().min(0).max(23).optional(),
          days_interval: z.number().int().min(1).max(14).optional(),
          privacy: z.enum(["private", "unlisted", "public"]).optional(),
        })
        .parse(args);
      return scheduleWeekBatch({
        userId: user.id,
        clipIds: parsed.clip_ids,
        socialAccountIds: parsed.social_account_ids,
        startDateIso: parsed.start_date,
        preferredHourUtc: parsed.preferred_hour_utc,
        daysInterval: parsed.days_interval,
        privacy: parsed.privacy ?? "private",
      });
    }
    case "create_project": {
      const parsed = z
        .object({
          name: z.string().trim().min(1).max(120),
          youtube_url: z.string().url().optional(),
        })
        .parse(args);
      return createProject(user.id, { name: parsed.name, youtube_url: parsed.youtube_url ?? null });
    }
    case "generate_studio_description": {
      const parsed = z
        .object({ project_id: z.string().uuid(), language: z.string().max(16).optional() })
        .parse(args);
      const project = await assertProjectOwner(parsed.project_id, user.id);
      const { data: tr } = await supabaseAdmin
        .from("ac_transcripts")
        .select("id, language")
        .eq("project_id", parsed.project_id)
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (!tr) throw new Error("Transcript not available for this project yet");
      const { data: segs } = await supabaseAdmin
        .from("ac_transcript_segments")
        .select("start_seconds, end_seconds, text")
        .eq("transcript_id", tr.id)
        .order("idx", { ascending: true });
      return generateStudioDescription({
        userId: user.id,
        projectTitle: project.youtube_title || project.name || "Untitled video",
        segments: (segs ?? []) as Array<{ start_seconds: number; end_seconds: number; text: string }>,
        language: parsed.language ?? tr.language ?? "auto",
      });
    }
    case "translate_clip_captions": {
      const parsed = z
        .object({
          clip_id: z.string().uuid(),
          target_language: z.string().trim().min(2).max(16),
          format: z.enum(["srt", "vtt", "txt", "json"]).default("srt"),
        })
        .parse(args);
      const clip = await getClip(parsed.clip_id, user.id);
      const cues = rebaseCuesForClip(
        (clip.segments ?? []) as Array<{ start_seconds: number; end_seconds: number; text: string; words?: null }>,
        Number(clip.start_seconds ?? 0),
        Number(clip.end_seconds ?? 0),
        clip.caption_text,
      );
      const translated = await translateCaptionCues({
        userId: user.id,
        targetLanguage: parsed.target_language,
        cues,
      });
      const formatted = formatCaptions(translated.cues, parsed.format as CaptionFormat, {
        clipId: clip.id,
        title: `${clip.title || "clip"}_${translated.target_language}`,
      });
      return { ...translated, format: parsed.format, body: formatted.body };
    }
    case "auto_trim_clip_silences": {
      const parsed = z
        .object({
          clip_id: z.string().uuid(),
          min_gap_seconds: z.number().min(0.35).max(3.0).optional(),
          apply: z.boolean().optional(),
        })
        .parse(args);
      const clip = await getClip(parsed.clip_id, user.id);
      const result = computeAutoTrimEdl({
        clipStart: Number(clip.start_seconds ?? 0),
        clipEnd: Number(clip.end_seconds ?? 0),
        segments: (clip.segments ?? []) as TranscriptSegment[],
        minGapSeconds: parsed.min_gap_seconds,
      });
      if (parsed.apply && result.pauses_removed > 0) {
        await updateClip(parsed.clip_id, user.id, { edit_segments: result.edit_segments });
      }
      return result;
    }
    default:
      throw new Error(`Unhandled tool ${name}`);
  }
}

export const mcpRoutes = Router();

/** Public discovery descriptor (no user data, no secrets). */
mcpRoutes.get("/", (_req, res) => {
  res.json({
    name: "clipforgeai-mcp",
    version: "1.1.0",
    protocol: "model-context-protocol",
    protocolVersion: PROTOCOL_VERSION,
    transport: "streamable-http",
    endpoint: `${env.apiPublicUrl}/mcp`,
    auth: "Bearer cf_live_... (or x-api-key header / Firebase session JWT)",
    tools: MCP_TOOLS.map((t) => ({ name: t.name, scope: t.requiredScope, description: t.description })),
  });
});

/** JSON-RPC 2.0 Streamable-HTTP MCP endpoint (read-only keys permitted; per-tool scope checked inside). */
mcpRoutes.post("/", authenticateMcp, rateLimit({ windowMs: 60_000, max: 60 }), async (req, res) => {
  const body = req.body as { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
  const id = body?.id ?? null;

  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return res.status(400).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    });
  }

  if (body.method === "initialize") {
    return res.json({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "clipforgeai-mcp", version: "1.1.0" },
      },
    });
  }

  if (body.method === "notifications/initialized" || body.method === "ping") {
    return res.json({ jsonrpc: "2.0", id, result: {} });
  }

  if (body.method === "tools/list") {
    return res.json({
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOLS.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      },
    });
  }

  if (body.method === "tools/call") {
    const toolName = String(body.params?.name ?? "");
    const toolArgs = (body.params?.arguments ?? {}) as Record<string, unknown>;
    try {
      const output = await executeMcpTool(toolName, toolArgs, req.user!);
      return res.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
          structuredContent: typeof output === "object" && output !== null ? output : { value: output },
        },
      });
    } catch (e) {
      const err = e as Error & { code?: number };
      const code = typeof err.code === "number" ? err.code : -32603;
      return res.json({
        jsonrpc: "2.0",
        id,
        error: { code, message: (err.message || "Tool execution failed").slice(0, 400) },
      });
    }
  }

  return res.json({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${body.method}` },
  });
});
