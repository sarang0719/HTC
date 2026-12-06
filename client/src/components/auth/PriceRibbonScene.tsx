/**
 * Front-page 3D scene: a glossy chrome ribbon shaped like a price chart sweeps across the screen
 * and a gold HTC coin rolls along it, with light points running down the edges.
 * Pure SVG (no extra packages). Users who prefer reduced motion get a still frame.
 */
import React, { useEffect, useState } from "react";

// a smooth "price chart" wave from the top-left to the lower-right
const PATH = "M -120 170 C 140 150, 260 230, 420 300 S 640 470, 820 430 S 1060 300, 1220 470 S 1420 760, 1720 820";

export function PriceRibbonScene({ className = "", staticOnly = false, showCoin = true }: { className?: string; staticOnly?: boolean; showCoin?: boolean }) {
  const [reduced, setStill] = useState(false);
  const still = staticOnly || reduced;
  useEffect(() => {
    try {
      const m = window.matchMedia("(prefers-reduced-motion: reduce)");
      setStill(m.matches);
      const on = () => setStill(m.matches);
      m.addEventListener?.("change", on);
      return () => m.removeEventListener?.("change", on);
    } catch { /* old browsers: animate */ }
  }, []);

  return (
    <svg className={className} viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <defs>
        <linearGradient id="rb-body" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#1b1d2e" />
          <stop offset="0.35" stopColor="#5b5f86" />
          <stop offset="0.5" stopColor="#c9c6f2" />
          <stop offset="0.62" stopColor="#4a4d70" />
          <stop offset="1" stopColor="#141522" />
        </linearGradient>
        <linearGradient id="rb-edge" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#a78bfa" stopOpacity="0.15" />
          <stop offset="0.45" stopColor="#e9e5ff" stopOpacity="0.95" />
          <stop offset="1" stopColor="#a78bfa" stopOpacity="0.2" />
        </linearGradient>
        <radialGradient id="coin-face" cx="0.35" cy="0.3" r="0.8">
          <stop offset="0" stopColor="#fff4c2" />
          <stop offset="0.35" stopColor="#f7c948" />
          <stop offset="0.75" stopColor="#c27c0e" />
          <stop offset="1" stopColor="#7a4a06" />
        </radialGradient>
        <linearGradient id="coin-rim" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ffe9a3" />
          <stop offset="0.5" stopColor="#b7791f" />
          <stop offset="1" stopColor="#fff1b8" />
        </linearGradient>
        <radialGradient id="glow-violet" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#7c3aed" stopOpacity="0.35" />
          <stop offset="1" stopColor="#7c3aed" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="glow-gold" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#fbbf24" stopOpacity="0.45" />
          <stop offset="1" stopColor="#fbbf24" stopOpacity="0" />
        </radialGradient>
        <filter id="soft" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="14" /></filter>
        <filter id="spark" x="-200%" y="-200%" width="500%" height="500%"><feGaussianBlur stdDeviation="2.2" /></filter>
        <path id="rb-path" d={PATH} />
      </defs>

      {/* ambient light */}
      <ellipse cx="1180" cy="210" rx="520" ry="340" fill="url(#glow-violet)" />
      <ellipse cx="260" cy="760" rx="460" ry="300" fill="url(#glow-violet)" opacity="0.6" />

      {/* faint stars */}
      {Array.from({ length: 40 }).map((_, i) => {
        const x = (i * 397) % 1600, y = (i * 211) % 900, r = (i % 3) * 0.5 + 0.6;
        return <circle key={i} cx={x} cy={y} r={r} fill="#c4b5fd" opacity={0.15 + (i % 5) * 0.08} />;
      })}

      {/* the ribbon: shadow, body, reflections, bright edges */}
      <use href="#rb-path" stroke="#000" strokeOpacity="0.85" strokeWidth="190" fill="none" filter="url(#soft)" transform="translate(0 40)" />
      <use href="#rb-path" stroke="url(#rb-body)" strokeWidth="150" fill="none" strokeLinecap="round" />
      <use href="#rb-path" stroke="#0b0c14" strokeOpacity="0.55" strokeWidth="96" fill="none" strokeLinecap="round" transform="translate(0 16)" />
      <use href="#rb-path" stroke="url(#rb-edge)" strokeWidth="3" fill="none" transform="translate(0 -72)" />
      <use href="#rb-path" stroke="url(#rb-edge)" strokeWidth="2" fill="none" opacity="0.7" transform="translate(0 70)" />
      <use href="#rb-path" stroke="#ffffff" strokeOpacity="0.18" strokeWidth="10" fill="none" transform="translate(0 -40)" filter="url(#spark)" />

      {/* light points running along the edges */}
      {[0, 2.5, 5.5].map((d, i) => (
        <g key={i} transform={`translate(0 ${i === 1 ? 70 : -72})`}>
          <circle r="4" fill="#ffffff" filter="url(#spark)">
            {!still && <animateMotion dur={`${9 + i * 2}s`} begin={`${d}s`} repeatCount="indefinite" rotate="auto"><mpath href="#rb-path" /></animateMotion>}
          </circle>
        </g>
      ))}

      {/* gold coin rolling along the ribbon (riding on top of it) */}
      {showCoin && <g transform="translate(0 -118)">
        <g>
          {!still
            ? <animateMotion dur="16s" repeatCount="indefinite" keyPoints="0;0.32;0.5;0.82;1" keyTimes="0;0.45;0.6;0.9;1" calcMode="linear"><mpath href="#rb-path" /></animateMotion>
            : null}
          <g transform={still ? "translate(470 330)" : undefined}>
            <ellipse cx="0" cy="104" rx="70" ry="14" fill="#000" opacity="0.6" filter="url(#soft)" />
            <ellipse cx="0" cy="0" rx="150" ry="150" fill="url(#glow-gold)" />
            <g>
              {!still && <animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="5s" repeatCount="indefinite" />}
              <circle r="78" fill="url(#coin-rim)" />
              <circle r="68" fill="url(#coin-face)" />
              <circle r="56" fill="none" stroke="#fff3c4" strokeOpacity="0.55" strokeWidth="2" />
              <text x="0" y="13" textAnchor="middle" fontSize="38" fontWeight="800" fill="#6b3f05" style={{ fontFamily: "inherit", letterSpacing: "1px" }}>HTC</text>
              <ellipse cx="-24" cy="-34" rx="26" ry="11" fill="#ffffff" opacity="0.45" filter="url(#spark)" />
            </g>
          </g>
        </g>
      </g>}
    </svg>
  );
}

export default PriceRibbonScene;
