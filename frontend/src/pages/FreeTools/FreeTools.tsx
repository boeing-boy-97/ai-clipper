import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../services/api";
import { Card } from "../../components/layout/Card";
import { Button } from "../../components/forms/Button";
import { Field } from "../../components/forms/Field";
import { Badge } from "../../components/feedback/StatusBadge";
import { InlineError, InlineNote } from "../../components/feedback/States";

/**
 * Zero-cost public creator toolkit (`/tools`, no login required).
 * Inspired by OpenShorts `/tools` — 100% free of paid SaaS dependencies:
 * 1. YouTube single-video validator & HD thumbnail downloader
 * 2. Free 10-title + thumbnail text + hashtag brainstormer
 * 3. Free short-form UGC / Reels / Shorts script builder
 * 4. 100% in-browser 1280×720 Canvas Thumbnail Text Burner
 */
export default function FreeTools() {
  const [ytUrl, setYtUrl] = useState("");
  const [ytBusy, setYtBusy] = useState(false);
  const [ytErr, setYtErr] = useState<string | null>(null);
  const [ytRes, setYtRes] = useState<Awaited<ReturnType<typeof api.publicTools.checkYoutube>> | null>(null);

  const [topic, setTopic] = useState("");
  const [brief, setBrief] = useState("");
  const [metaBusy, setMetaBusy] = useState(false);
  const [metaErr, setMetaErr] = useState<string | null>(null);
  const [metaRes, setMetaRes] = useState<Awaited<ReturnType<typeof api.publicTools.youtubeMetadata>> | null>(null);

  const [scriptTopic, setScriptTopic] = useState("");
  const [scriptAudience, setScriptAudience] = useState("");
  const [scriptTone, setScriptTone] = useState<"energetic" | "educational" | "story" | "contrarian" | "minimal">("energetic");
  const [scriptDur, setScriptDur] = useState(30);
  const [scriptBusy, setScriptBusy] = useState(false);
  const [scriptErr, setScriptErr] = useState<string | null>(null);
  const [scriptRes, setScriptRes] = useState<Awaited<ReturnType<typeof api.publicTools.shortScript>> | null>(null);

  // In-browser 1280x720 PNG Thumbnail Burner (0 server cost)
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [bgDataUrl, setBgDataUrl] = useState<string | null>(null);
  const [thumbText, setThumbText] = useState("STOP DOING THIS");
  const [thumbColor, setThumbColor] = useState("#FFE500");
  const [thumbAlign, setThumbAlign] = useState<"left" | "center" | "bottom">("center");
  const [copiedMsg, setCopiedMsg] = useState<string | null>(null);

  function renderThumbnailCanvas(imgSrc: string | null, text: string, color: string, align: "left" | "center" | "bottom") {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const w = 1280;
    const h = 720;
    canvas.width = w;
    canvas.height = h;

    const drawOverlay = () => {
      const grad = ctx.createLinearGradient(0, h * 0.25, 0, h);
      grad.addColorStop(0, "rgba(0,0,0,0.08)");
      grad.addColorStop(1, "rgba(0,0,0,0.78)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      const words = text.trim().toUpperCase().split(/\s+/).filter(Boolean);
      const lines: string[] = [];
      let cur = "";
      for (const word of words) {
        if ((cur + " " + word).trim().length > 13 && cur) {
          lines.push(cur);
          cur = word;
        } else {
          cur = (cur + " " + word).trim();
        }
      }
      if (cur) lines.push(cur);
      const topLines = lines.slice(0, 3);

      const fontSize = topLines.length >= 3 ? 108 : 132;
      ctx.font = `900 ${fontSize}px system-ui, -apple-system, sans-serif`;
      ctx.lineJoin = "round";
      ctx.lineWidth = Math.round(fontSize * 0.16);
      ctx.strokeStyle = "#0A0A0D";
      ctx.fillStyle = color;
      ctx.shadowColor = "rgba(0,0,0,0.65)";
      ctx.shadowBlur = 18;
      ctx.shadowOffsetY = 8;

      const x = align === "left" ? 72 : w / 2;
      ctx.textAlign = align === "left" ? "left" : "center";
      const lineH = fontSize * 1.1;
      const baseY = align === "bottom" ? h - 72 - (topLines.length - 1) * lineH : h / 2 - ((topLines.length - 1) * lineH) / 2 + fontSize * 0.32;
      topLines.forEach((ln, idx) => {
        const y = baseY + idx * lineH;
        ctx.strokeText(ln, x, y, w - 144);
        ctx.fillText(ln, x, y, w - 144);
      });
    };

    if (imgSrc) {
      const img = new Image();
      img.onload = () => {
        const scale = Math.max(w / img.width, h / img.height);
        const dw = img.width * scale;
        const dh = img.height * scale;
        ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
        drawOverlay();
      };
      img.src = imgSrc;
    } else {
      const bg = ctx.createLinearGradient(0, 0, w, h);
      bg.addColorStop(0, "#191c24");
      bg.addColorStop(0.55, "#26324d");
      bg.addColorStop(1, "#0f1117");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);
      drawOverlay();
    }
  }

  function handleThumbFile(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result : null;
      setBgDataUrl(data);
      renderThumbnailCanvas(data, thumbText, thumbColor, thumbAlign);
    };
    reader.readAsDataURL(file);
  }

  function downloadCanvasPng() {
    renderThumbnailCanvas(bgDataUrl, thumbText, thumbColor, thumbAlign);
    const canvas = canvasRef.current;
    if (!canvas) return;
    const a = document.createElement("a");
    a.href = canvas.toDataURL("image/png");
    a.download = "clipforge-thumbnail-1280x720.png";
    a.click();
  }

  return (
    <div style={{ maxWidth: 1080, margin: "0 auto", padding: "32px 20px 64px" }}>
      <header className="row row--between row--wrap gap-3 mb-6">
        <div>
          <Badge tone="success">100% Free · No Login Required</Badge>
          <h1 style={{ margin: "8px 0 4px" }}>Free Creator Studio Tools</h1>
          <p className="text-sm text-muted" style={{ margin: 0 }}>
            Zero-cost YouTube tools built into ClipForgeAI — works with free local Ollama, BYOK Gemini, or instant offline fallbacks.
          </p>
        </div>
        <div className="row gap-2">
          <Link to="/"><Button variant="secondary" size="sm">Home</Button></Link>
          <Link to="/overview"><Button variant="primary" size="sm">Open Workspace</Button></Link>
        </div>
      </header>

      {copiedMsg && <div className="mb-4"><InlineNote>{copiedMsg}</InlineNote></div>}

      <div className="grid grid--2" style={{ gap: 20 }}>
        <Card
          title="1. YouTube URL Check &amp; HD Thumbnails"
          description="Validates single-video links (rejects playlists/channels/search pages up front) and fetches direct thumbnail sizes."
        >
          <div className="row gap-2">
            <input
              className="input grow"
              placeholder="https://www.youtube.com/watch?v=..."
              value={ytUrl}
              onChange={(e) => setYtUrl(e.target.value)}
            />
            <Button
              variant="primary"
              loading={ytBusy}
              disabled={!ytUrl.trim()}
              onClick={async () => {
                setYtBusy(true); setYtErr(null);
                try {
                  setYtRes(await api.publicTools.checkYoutube(ytUrl));
                } catch (e) {
                  setYtRes(null);
                  setYtErr(e instanceof Error ? e.message : "Could not check URL");
                } finally {
                  setYtBusy(false);
                }
              }}
            >
              Check
            </Button>
          </div>
          {ytErr && <div className="mt-2"><InlineError>{ytErr}</InlineError></div>}
          {ytRes && (
            <div className="mt-4">
              <img
                src={ytRes.thumbnail}
                alt={ytRes.title}
                style={{ width: "100%", borderRadius: 8, border: "1px solid var(--border)" }}
              />
              <p className="text-sm" style={{ margin: "8px 0 4px", fontWeight: 600 }}>{ytRes.title}</p>
              {ytRes.channel && <p className="text-xs text-muted" style={{ margin: "0 0 8px" }}>{ytRes.channel}</p>}
              <div className="row gap-2 row--wrap">
                {(["maxres", "sd", "hq"] as const).map((sz) => (
                  <a key={sz} href={ytRes.thumbnails[sz]} target="_blank" rel="noreferrer">
                    <Button size="sm" variant="secondary">Open {sz.toUpperCase()}</Button>
                  </a>
                ))}
              </div>
            </div>
          )}
        </Card>

        <Card
          title="2. Free 1280×720 Thumbnail Text Burner"
          description="Runs 100% inside your browser canvas — upload any frame or use a dark studio backdrop and export crisp PNG."
        >
          <Field label="Background image (optional)" htmlFor="ft-bg">
            <input id="ft-bg" type="file" accept="image/*" onChange={(e) => handleThumbFile(e.target.files?.[0])} />
          </Field>
          <Field label="Thumbnail hook text (2–4 words)" htmlFor="ft-text">
            <input
              id="ft-text"
              className="input"
              maxLength={42}
              value={thumbText}
              onChange={(e) => {
                setThumbText(e.target.value);
                renderThumbnailCanvas(bgDataUrl, e.target.value, thumbColor, thumbAlign);
              }}
            />
          </Field>
          <div className="grid grid--2" style={{ gap: 10 }}>
            <Field label="Text color" htmlFor="ft-color">
              <input
                id="ft-color"
                className="input"
                type="color"
                value={thumbColor}
                onChange={(e) => {
                  setThumbColor(e.target.value);
                  renderThumbnailCanvas(bgDataUrl, thumbText, e.target.value, thumbAlign);
                }}
              />
            </Field>
            <Field label="Placement" htmlFor="ft-align">
              <select
                id="ft-align"
                className="select"
                value={thumbAlign}
                onChange={(e) => {
                  const v = e.target.value as "left" | "center" | "bottom";
                  setThumbAlign(v);
                  renderThumbnailCanvas(bgDataUrl, thumbText, thumbColor, v);
                }}
              >
                <option value="center">Centered punch</option>
                <option value="left">Left third</option>
                <option value="bottom">Bottom safe band</option>
              </select>
            </Field>
          </div>
          <canvas
            ref={canvasRef}
            width={1280}
            height={720}
            style={{ width: "100%", borderRadius: 8, marginTop: 10, background: "#141821", border: "1px solid var(--border)" }}
          />
          <div className="row gap-2 mt-2">
            <Button size="sm" variant="secondary" onClick={() => renderThumbnailCanvas(bgDataUrl, thumbText, thumbColor, thumbAlign)}>
              Preview
            </Button>
            <Button size="sm" variant="primary" onClick={downloadCanvasPng}>
              Download 1280×720 PNG
            </Button>
          </div>
        </Card>

        <Card
          title="3. Free Title, Thumbnail Text &amp; Hashtags"
          description="Generates 10 deduplicated YouTube titles paired with complementary 1–4 word thumbnail hooks and mobile 50-char checks."
        >
          <Field label="Video topic / working title" htmlFor="ft-topic">
            <input
              id="ft-topic"
              className="input"
              placeholder="e.g. How to run AI video clipping for $0/month"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
            />
          </Field>
          <Field label="Short notes or transcript excerpt (optional)" htmlFor="ft-brief">
            <textarea
              id="ft-brief"
              className="input"
              rows={3}
              placeholder="Paste key points or a snippet of what you say in the video…"
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
            />
          </Field>
          <Button
            variant="primary"
            size="sm"
            loading={metaBusy}
            disabled={topic.trim().length < 3}
            onClick={async () => {
              setMetaBusy(true); setMetaErr(null);
              try {
                setMetaRes(await api.publicTools.youtubeMetadata(topic, brief || undefined));
              } catch (e) {
                setMetaErr(e instanceof Error ? e.message : "Failed to generate titles");
              } finally {
                setMetaBusy(false);
              }
            }}
          >
            Generate 10 titles
          </Button>
          {metaErr && <div className="mt-2"><InlineError>{metaErr}</InlineError></div>}
          {metaRes && (
            <div className="mt-4">
              <div className="row gap-2 mb-2">
                <Badge tone={metaRes.source === "ai" ? "success" : "warning"}>
                  {metaRes.source === "ai" ? "AI generated" : "Instant free fallback"}
                </Badge>
                <span className="text-xs text-muted">{metaRes.hashtags.join(" ")}</span>
              </div>
              <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 8 }}>
                {metaRes.options.slice(0, 6).map((opt, idx) => (
                  <li key={idx} style={{ padding: 10, borderRadius: 8, border: "1px solid var(--border)" }}>
                    <div className="row row--between gap-2">
                      <strong className="text-sm">{opt.title}</strong>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          void navigator.clipboard?.writeText(opt.title);
                          setCopiedMsg(`Copied: "${opt.title}"`);
                        }}
                      >
                        Copy
                      </Button>
                    </div>
                    <div className="text-xs text-muted" style={{ marginTop: 4 }}>
                      Thumb: <code>{opt.thumbnail_text}</code> · {opt.angle} · {opt.char_count} chars {opt.mobile_safe ? "✓ mobile-safe" : ""}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>

        <Card
          title="4. Free Short-Form / UGC Script Builder"
          description="Creates timed Hook → Problem → Demo → Payoff → CTA beat sheets for Shorts, Reels, or TikTok."
        >
          <Field label="Product or topic" htmlFor="ft-st">
            <input
              id="ft-st"
              className="input"
              placeholder="e.g. Open-source podcast clipper with auto captions"
              value={scriptTopic}
              onChange={(e) => setScriptTopic(e.target.value)}
            />
          </Field>
          <div className="grid grid--3" style={{ gap: 8 }}>
            <Field label="Audience" htmlFor="ft-sa">
              <input id="ft-sa" className="input" placeholder="podcasters" value={scriptAudience} onChange={(e) => setScriptAudience(e.target.value)} />
            </Field>
            <Field label="Tone" htmlFor="ft-stone">
              <select id="ft-stone" className="select" value={scriptTone} onChange={(e) => setScriptTone(e.target.value as typeof scriptTone)}>
                <option value="energetic">Energetic</option>
                <option value="educational">Educational</option>
                <option value="story">Story</option>
                <option value="contrarian">Contrarian</option>
                <option value="minimal">Minimal</option>
              </select>
            </Field>
            <Field label="Length (s)" htmlFor="ft-sdur">
              <input id="ft-sdur" className="input" type="number" min={15} max={90} value={scriptDur} onChange={(e) => setScriptDur(Number(e.target.value))} />
            </Field>
          </div>
          <Button
            variant="primary"
            size="sm"
            loading={scriptBusy}
            disabled={scriptTopic.trim().length < 3}
            onClick={async () => {
              setScriptBusy(true); setScriptErr(null);
              try {
                setScriptRes(
                  await api.publicTools.shortScript({
                    product_or_topic: scriptTopic,
                    audience: scriptAudience || undefined,
                    tone: scriptTone,
                    duration_seconds: scriptDur,
                  }),
                );
              } catch (e) {
                setScriptErr(e instanceof Error ? e.message : "Failed to build script");
              } finally {
                setScriptBusy(false);
              }
            }}
          >
            Build beat script
          </Button>
          {scriptErr && <div className="mt-2"><InlineError>{scriptErr}</InlineError></div>}
          {scriptRes && (
            <div className="mt-4">
              <div className="row row--between mb-2">
                <strong className="text-sm">{scriptRes.title}</strong>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    void navigator.clipboard?.writeText(scriptRes.full_voiceover);
                    setCopiedMsg("Copied full voiceover script.");
                  }}
                >
                  Copy voiceover
                </Button>
              </div>
              <div style={{ display: "grid", gap: 6 }}>
                {scriptRes.beats.map((b, i) => (
                  <div key={i} style={{ padding: 8, borderRadius: 6, border: "1px solid var(--border)" }}>
                    <div className="text-xs text-muted">
                      <strong>{b.section}</strong> ({b.start_seconds}s–{b.end_seconds}s) · Overlay: <code>{b.on_screen_text}</code>
                    </div>
                    <div className="text-sm" style={{ marginTop: 2 }}>{b.spoken_line}</div>
                    <div className="text-xs text-muted" style={{ marginTop: 2 }}>Shot: {b.visual_note}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
