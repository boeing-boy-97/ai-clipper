import { Link } from "react-router-dom";

const steps = [
  ["Paste a video link", "Drop in a YouTube URL — we read the title, channel and thumbnail instantly."],
  ["AI does the work", "Transcription, moment detection, scoring, vertical cropping and captions run in the cloud."],
  ["Download your shorts", "Review scored clips, nudge a timestamp, re-render and export in one click."],
];

export default function Landing() {
  return (
    <div style={{ maxWidth: 1120, margin: "0 auto", padding: "28px 22px 80px" }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong style={{ fontSize: 18, letterSpacing: "-0.02em" }}>
          <span style={{ color: "var(--accent)" }}>◆</span> ClipForge<span style={{ color: "var(--accent)" }}>AI</span>
        </strong>
        <div style={{ display: "flex", gap: 10 }}>
          <Link to="/login" style={linkBtn}>Log in</Link>
          <Link to="/signup" style={{ ...linkBtn, background: "linear-gradient(135deg,#7c5cff,#4ad6c3)", color: "#08090d", border: "none" }}>
            Start creating clips
          </Link>
        </div>
      </header>

      <section style={{ padding: "90px 0 66px", maxWidth: 780 }}>
        <div style={eyebrow}>AI video clipper · 60-minute VOD → 5–10 vertical shorts</div>
        <h1 style={{ fontSize: "clamp(34px,5.4vw,62px)", lineHeight: 1.04, letterSpacing: "-0.035em", margin: "18px 0 18px" }}>
          Turn long videos into <span style={{ background: "linear-gradient(120deg,#7c5cff,#4ad6c3)", WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}>captioned vertical clips</span> while you sleep.
        </h1>
        <p style={{ color: "var(--muted)", fontSize: 17.5, lineHeight: 1.62, maxWidth: 640 }}>
          Paste a link. Our pipeline imports the video, transcribes it, scores the most
          shareable moments, cuts them to 9:16 with burned-in subtitles, and drops the
          finished files in your dashboard.
        </p>
        <div style={{ display: "flex", gap: 12, marginTop: 30, flexWrap: "wrap" }}>
          <Link to="/signup" style={{ ...linkBtn, background: "linear-gradient(135deg,#7c5cff,#4ad6c3)", color: "#08090d", border: "none", padding: "13px 22px" }}>
            Start creating clips
          </Link>
          <Link to="/login" style={{ ...linkBtn, padding: "13px 22px" }}>I already have an account</Link>
        </div>
      </section>

      <section style={{ display: "grid", gap: 14, gridTemplateColumns: "repeat(auto-fit,minmax(250px,1fr))" }}>
        {steps.map(([title, body], i) => (
          <div key={title} style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 16, padding: 22 }}>
            <div style={{ fontSize: 12, fontWeight: 800, color: "var(--accent-2)", marginBottom: 10 }}>STEP {i + 1}</div>
            <h3 style={{ margin: "0 0 8px", fontSize: 17 }}>{title}</h3>
            <p style={{ margin: 0, color: "var(--muted)", fontSize: 14, lineHeight: 1.6 }}>{body}</p>
          </div>
        ))}
      </section>

      <section style={{ marginTop: 46, padding: 24, borderRadius: 16, border: "1px solid var(--border)", background: "rgba(124,92,255,.06)" }}>
        <h3 style={{ margin: "0 0 8px", fontSize: 16 }}>Only clip media you have the rights to process</h3>
        <p style={{ margin: 0, color: "var(--muted)", fontSize: 14, lineHeight: 1.65, maxWidth: 820 }}>
          YouTube import exists for creators processing their own uploads or licensed content.
          Every YouTube job records an explicit rights attestation. Prefer the upload path for
          client work — you always keep the original file.
        </p>
      </section>
    </div>
  );
}

const linkBtn: React.CSSProperties = {
  textDecoration: "none", color: "var(--text)", border: "1px solid var(--border)",
  borderRadius: 11, padding: "10px 16px", fontSize: 14, fontWeight: 600,
};
const eyebrow: React.CSSProperties = {
  display: "inline-block", fontSize: 12, fontWeight: 700, letterSpacing: ".08em",
  textTransform: "uppercase", color: "var(--accent-2)", border: "1px solid rgba(74,214,195,.3)",
  borderRadius: 99, padding: "5px 12px",
};
