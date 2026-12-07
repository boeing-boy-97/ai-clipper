import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { StatusBadge } from "../../components/feedback/StatusBadge";
import { SkipLink } from "../../components/feedback/SkipLink";
import { Logo } from "../../components/brand/Logo";
import "./Landing.css";

const NAV_LINKS = [
  { to: "#workflow", label: "Workflow" },
  { to: "#platform", label: "Platform" },
  { to: "#rights", label: "Rights" },
];

const STEPS = [
  ["Import", "Paste a YouTube link or upload the original file. We read the title, channel and duration so you can confirm the right source."],
  ["Analyse", "Speech is transcribed, moments are detected and scored, and the strongest candidates are ranked for length, hook and standalone clarity."],
  ["Edit", "Every clip opens in a timeline workspace: trim, reframe 9:16 / 1:1 / 16:9, restyle captions and re-render on the server."],
  ["Publish", "Per-platform metadata, a manual approval step, then delivery to YouTube and Instagram through their official APIs."],
];

const METRICS = [
  ["9:16 · 1:1 · 16:9", "Framing per clip, with burned-in captions"],
  ["Score-ranked", "Hook, clarity, standalone value, emotion"],
  ["Official APIs", "YouTube Data + Instagram Graph, no automation"],
  ["Auditable", "Rendered → uploaded → accepted → published"],
];

export default function Landing() {
  const [menuOpen, setMenuOpen] = useState(false);

  // Close the mobile menu on Escape so keyboard users can dismiss it.
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  return (
    <div className="landing">
      <SkipLink />
      <header className="landing__nav">
        <Link to="/" className="landing__brand" onClick={() => setMenuOpen(false)}>
          <Logo size={30} />
        </Link>
        <nav className="landing__nav-links" aria-label="Primary">
          {NAV_LINKS.map((l) => (
            <a key={l.to} href={l.to}>{l.label}</a>
          ))}
          <Link className="btn btn--secondary btn--sm" to="/login">Sign in</Link>
          <Link className="btn btn--primary btn--sm" to="/signup">Start free</Link>
        </nav>
        <button
          className="landing__menu-btn"
          type="button"
          aria-label="Toggle navigation menu"
          aria-expanded={menuOpen}
          aria-controls="landing-mobile-menu"
          onClick={() => setMenuOpen((v) => !v)}
        >
          <span aria-hidden>☰</span>
        </button>
      </header>
      {menuOpen && (
        <div className="landing__mobile-menu" id="landing-mobile-menu">
          <nav aria-label="Primary mobile">
            {NAV_LINKS.map((l) => (
              <a key={l.to} href={l.to} onClick={() => setMenuOpen(false)}>{l.label}</a>
            ))}
            <Link className="btn btn--secondary btn--sm" to="/login" onClick={() => setMenuOpen(false)}>Sign in</Link>
            <Link className="btn btn--primary btn--sm" to="/signup" onClick={() => setMenuOpen(false)}>Start free</Link>
          </nav>
        </div>
      )}

      <main id="main-content">
      <section className="landing__hero">
        <div className="landing__hero-text">
          <span className="landing__eyebrow">Content repurposing platform</span>
          <h1 className="landing__h1">
            One long video in.<br />
            <em>A month of short-form out.</em>
          </h1>
          <p className="landing__lede">
            ClipForge AI is the production layer between your recordings and your channels:
            transcription, moment detection, vertical rendering with captions, and scheduled
            publishing you approve before anything goes live.
          </p>
          <div className="landing__cta">
            <Link className="btn btn--primary btn--md" to="/signup">Start creating clips</Link>
            <Link className="btn btn--secondary btn--md" to="/login">Sign in to your workspace</Link>
          </div>
          <p className="landing__note">Free plan includes 20 clips and 120 processed minutes. No card required.</p>
        </div>

        <div className="landing__mock" aria-hidden>
          <div className="mock-bar">
            <span className="mock-dot" /><span className="mock-dot" /><span className="mock-dot" />
            <span className="mock-title">Projects</span>
          </div>
          <div className="mock-body">
            <div className="mock-side">
              <span className="mock-line mock-line--w60" />
              <span className="mock-line mock-line--w80" />
              <span className="mock-line mock-line--w50 mock-line--active" />
              <span className="mock-line mock-line--w70" />
              <span className="mock-line mock-line--w40" />
            </div>
            <div className="mock-main">
              <div className="mock-cards">
                {[1, 2, 3].map((i) => <div key={i} className="mock-card" />)}
              </div>
              <div className="mock-rows">
                {[1, 2, 3, 4].map((i) => (
                  <div key={i} className="mock-row">
                    <span className="mock-thumb" />
                    <span className="mock-line mock-line--w70" />
                    <span className="mock-pill" />
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="landing__metrics">
        {METRICS.map(([title, body]) => (
          <div key={title} className="landing__metric">
            <strong>{title}</strong>
            <span>{body}</span>
          </div>
        ))}
      </section>

      <section id="workflow" className="landing__section">
        <h2 className="landing__h2">A workflow built for production, not demos</h2>
        <p className="landing__sub">
          Four stages, each inspectable. Nothing is published without your approval and every
          platform call is made server-side with credentials you can revoke.
        </p>
        <ol className="landing__steps">
          {STEPS.map(([title, body], i) => (
            <li key={title} className="landing__step">
              <span className="landing__step-n">{String(i + 1).padStart(2, "0")}</span>
              <h3>{title}</h3>
              <p>{body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section id="platform" className="landing__section landing__section--split">
        <div>
          <h2 className="landing__h2">Publishing you can audit</h2>
          <p className="landing__sub">
            We keep the difference between <em>rendered</em>, <em>uploaded</em>,
            <em> platform-accepted</em> and <em>actually published</em> visible, storing each
            platform's raw response separately. Retries are bounded, duplicates are prevented with
            idempotency keys, and every account shows its own status.
          </p>
          <ul className="landing__checks">
            <li>Manual approval by default; auto-publish needs a separate opt-in per account and platform.</li>
            <li>YouTube uploads use the <code className="mono">youtube.upload</code> scope only; Instagram requires a Business or Creator account.</li>
            <li>Pause or cancel any queued post before its time slot.</li>
          </ul>
        </div>
        <div className="landing__panel">
          <div className="landing__panel-row">
            <span>Approval mode</span><StatusBadge status="pending_approval" label="Manual" />
          </div>
          <div className="landing__panel-row">
            <span>YouTube account</span><StatusBadge status="connected" />
          </div>
          <div className="landing__panel-row">
            <span>Instagram account</span><StatusBadge status="needs_reconnect" />
          </div>
          <div className="landing__panel-row">
            <span>Last post</span><StatusBadge status="published" />
          </div>
          <div className="landing__panel-row">
            <span>Retry budget</span><span className="mono landing__panel-value">4 attempts · backoff</span>
          </div>
        </div>
      </section>

      <section id="rights" className="landing__rights">
        <h2 className="landing__h3">Only process media you have the rights to use</h2>
        <p>
          A YouTube link identifies and previews a video — it is never a way around a creator's
          rights. Every YouTube job records an explicit rights attestation, and for client work we
          recommend the upload path so you keep the original file. ClipForge AI does not operate
          downloader workarounds or browser automation for publishing.
        </p>
      </section>
      </main>

      <footer className="landing__footer">
        <span>© {new Date().getFullYear()} ClipForge AI</span>
        <span className="landing__footer-links">
          <Link to="/login">Sign in</Link>
          <Link to="/signup">Create account</Link>
        </span>
      </footer>
    </div>
  );
}
