/**
 * Human-readable job progress log sanitizer (inspired by OpenShorts `log_view.py`).
 *
 * Strips internal filesystem paths, tokens, and encoder/container internals before
 * surfacing stage updates to browsers, webhooks, CLI clients, or MCP agents.
 */

const PATH_TOKEN_RE = /(?:[A-Za-z]:\\(?:[\w .-]+\\)*[\w.-]+|(?:\/[\w.-]+){2,})/g;

const STAGE_LABELS: Record<string, string> = {
  queued: "Waiting for worker",
  validating: "Checking video rights and source",
  importing: "Downloading source media",
  inspecting: "Inspecting resolution and audio",
  extracting_audio: "Extracting audio track",
  transcribing: "Transcribing speech to timestamps",
  detecting_moments: "Finding high-retention moments",
  scoring: "Scoring and ranking candidate clips",
  rendering: "Reframing and rendering vertical clips",
  uploading: "Uploading clips and thumbnails",
  completed: "Ready to review & publish",
  failed: "Processing failed",
  cancelled: "Cancelled",
};

export function stripInternalPaths(line: string): string {
  return String(line ?? "")
    .replace(PATH_TOKEN_RE, "[file]")
    .replace(/\s+/g, " ")
    .trim();
}

export function friendlyStageLabel(stage: string | null | undefined): string {
  const key = String(stage ?? "").trim().toLowerCase();
  return STAGE_LABELS[key] ?? (key ? key.replace(/_/g, " ") : "Processing");
}

export function friendlyLogMessage(message: string | null | undefined, stage?: string | null): string {
  const raw = stripInternalPaths(message ?? "");
  if (!raw) return friendlyStageLabel(stage);
  const dlMatch = raw.match(/\[download\]\s+(\d+(?:\.\d+)?)%/i);
  if (dlMatch) return `Downloading source media (${Math.round(Number(dlMatch[1]))}%)`;
  if (/reusing stored transcript/i.test(raw)) return raw;
  if (/heuristic_fallback/i.test(raw)) return "AI key unavailable — using free offline moment scorer";
  return raw.slice(0, 220);
}
