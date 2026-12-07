/**
 * ClipForge AI brand identity.
 *
 * A scalable vector "clip + play" mark: a rounded-square badge in the brand
 * terracotta holding a white play triangle clamped by a vertical clip bar. It
 * reads as "video playback being clipped" — the product's whole purpose — and
 * stays crisp at every size because it is pure SVG (no raster, no dependency).
 *
 * `Logo` renders the mark + wordmark ("ClipForge" in ink, "AI" in the amber
 * accent). `LogoMark` renders just the badge for tight spaces (favicon,
 * avatar, small inline use).
 */
import { useId } from "react";
import "./Logo.css";

export function LogoMark({ size = 32, className }: { size?: number; className?: string }) {
  const gradId = useId();
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      role="img"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop stopColor="#a94b38" />
          <stop offset="0.5" stopColor="#b85940" />
          <stop offset="1" stopColor="#d6a24a" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="9" fill={`url(#${gradId})`} />
      {/* play triangle */}
      <path d="M12.2 10.6 L22.4 16 L12.2 21.4 Z" fill="#ffffff" />
      {/* clip / clamp bar on the right of the triangle */}
      <rect x="24.2" y="9.4" width="2.6" height="13.2" rx="1.3" fill="#ffffff" opacity="0.92" />
    </svg>
  );
}

export function Logo({
  size = 32,
  showWord = true,
  className,
}: {
  size?: number;
  showWord?: boolean;
  className?: string;
}) {
  return (
    <span className={`brand ${className ?? ""}`}>
      <LogoMark size={size} className="brand__mark" />
      {showWord && (
        <span className="brand__word">
          ClipForge<span className="brand__ai">AI</span>
        </span>
      )}
    </span>
  );
}
