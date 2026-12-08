---
name: clipforgeai
version: 1.1.0
description: Turn long videos (podcasts, screencasts, panels, tutorials, streams) into vertical 9:16 clips with active-word captions, Pro silence jump-cuts, color grades, translated subtitles, YouTube Studio packaging, and scheduled publishing via MCP or REST — runnable 100% free of cost.
---

# ClipForgeAI Agent Skill

ClipForgeAI converts long-form videos into ready-to-publish vertical clips (`9:16`, `1:1`, `16:9`) using FFmpeg reframing (`crop`, `auto`, `blur_bg`, `split`, `screencast`, `panel`, `fit`), 11 active-word caption presets (`clean`, `bold_keyword`, `minimal`, `large_social`, `word_pop`, `hormozi`, `pill`, `one_word`, `lime`, `cinema_serif`, `cine`), beat-synced punch-in zoom, Pro dead-air jump-cuts, color grades, and brand watermarks.

## Connect via MCP (16 Tools)

### Streamable HTTP (Claude Desktop / ChatGPT / Cursor / n8n)
```json
{
  "mcpServers": {
    "clipforgeai": {
      "url": "https://ai-clipper-nye3.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer cf_live_YOUR_API_KEY"
      }
    }
  }
}
```

### Local Stdio Bridge (Claude Code / Cursor)
```bash
export CLIPFORGE_API_URL="https://ai-clipper-nye3.onrender.com"
export CLIPFORGE_API_KEY="cf_live_YOUR_API_KEY"
claude mcp add clipforgeai -- python3 cli/mcp_stdio.py
```

## Available MCP Tools & Required API Key Scopes

| Tool | Scope | Purpose |
|---|---|---|
| `list_projects` | `read` | List projects for the authenticated workspace |
| `create_project` | `write` | Create a new video project |
| `get_project` | `read` | Fetch project metadata, media sources & jobs |
| `list_jobs` | `read` | List background processing / re-render jobs |
| `get_job` | `read` | Inspect a job's live stage, progress & message |
| `retry_job` | `write` | Re-queue a failed or cancelled job |
| `cancel_job` | `write` | Cancel a queued/processing job |
| `list_clips` | `read` | List generated clips (filterable by `project_id` / `status`) |
| `get_clip` | `read` | Get clip signed URLs, transcript segments & style settings |
| `export_clip_captions` | `read` | Export clip-rebased subtitles (`srt`, `vtt`, `txt`, `json`) |
| `translate_clip_captions` | `read` | Translate clip subtitles into 20+ languages (free via Gemini/Ollama) |
| `auto_trim_clip_silences` | `write` | Compute Pro Mode dead-air jump-cut EDL (`edit_segments`) |
| `generate_studio_titles` | `read` | Brainstorm 10 YouTube titles + 1–4 word thumbnail hooks |
| `generate_studio_chapters` | `read` | Generate `00:00` YouTube chapter markers from transcript |
| `generate_studio_description` | `read` | Generate full SEO YouTube description + takeaways + hashtags |
| `schedule_week_batch` | `publish` | Spread completed clips across upcoming open UTC calendar slots |

Read-only `cf_live_*` API keys are accepted on `POST /mcp` for `initialize`, `ping`, `tools/list`, and all `read`-scoped tools. Mutating and publishing tools fail closed unless the key includes `write` / `publish`.

## Free Public Tools (No API Key Required)
- `GET /api/v1/tools/free-stack` — inspect active free-mode capabilities
- `POST /api/v1/tools/youtube-check` — validate single-video URL & fetch HD thumbnail links
- `POST /api/v1/tools/youtube-metadata` — generate 10 titles + thumbnail hooks + hashtags
- `POST /api/v1/tools/short-script` — build a timed 15–90s vertical short-form beat script
