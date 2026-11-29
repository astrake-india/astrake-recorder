import { brandToCssVars } from "./brand.js";
import type {
  StudioAspect,
  StudioBrandTheme,
  StudioSceneSpec,
  StudioSceneVisual,
} from "./types.js";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const STAGE_CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--st-bg, #09090B);
  color: var(--st-text, #F8FAFC);
  font-family: var(--st-font, Inter, ui-sans-serif, system-ui, sans-serif);
  -webkit-font-smoothing: antialiased;
}
.st-stage {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  background: radial-gradient(circle at 20% 20%, color-mix(in srgb, var(--st-accent, #3B82F6) 18%, transparent), transparent 55%),
              radial-gradient(circle at 80% 75%, color-mix(in srgb, var(--st-accent-2, #38BDF8) 14%, transparent), transparent 55%),
              var(--st-bg, #09090B);
}
.st-grid {
  position: absolute;
  inset: -10%;
  background-image:
    linear-gradient(to right, rgba(255,255,255,0.04) 1px, transparent 1px),
    linear-gradient(to bottom, rgba(255,255,255,0.04) 1px, transparent 1px);
  background-size: 64px 64px;
  transform-origin: center;
  will-change: transform;
}
.st-orb {
  position: absolute;
  border-radius: 9999px;
  opacity: 0.42;
  pointer-events: none;
  will-change: transform;
}
.st-orb-a {
  width: 680px;
  height: 680px;
  left: -140px;
  top: -140px;
  background: radial-gradient(circle, var(--st-accent, #3B82F6) 0%, transparent 70%);
}
.st-orb-b {
  width: 580px;
  height: 580px;
  right: -120px;
  bottom: 20px;
  background: radial-gradient(circle, var(--st-accent-2, #38BDF8) 0%, transparent 70%);
}
.st-safe-frame {
  position: relative;
  z-index: 2;
  width: 86%;
  max-width: 1620px;
  max-height: 76%;
  margin-bottom: 8%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
}
.st-badge {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 10px 22px;
  border-radius: 9999px;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  background: color-mix(in srgb, var(--st-accent, #3B82F6) 20%, var(--st-surface, #15161B));
  border: 1px solid color-mix(in srgb, var(--st-accent, #3B82F6) 55%, transparent);
  color: var(--st-text, #F8FAFC);
  margin-bottom: 28px;
}
.st-hero-title {
  font-size: clamp(54px, 5.2vw, 98px);
  line-height: 1.04;
  font-weight: 800;
  letter-spacing: -0.03em;
  color: var(--st-text, #F8FAFC);
  max-width: 18ch;
}
.st-hero-sub {
  margin-top: 24px;
  font-size: clamp(28px, 2.2vw, 38px);
  line-height: 1.35;
  font-weight: 500;
  color: var(--st-muted, #94A3B8);
  max-width: 40ch;
}
.st-stat-card, .st-surface-card {
  width: 100%;
  background: color-mix(in srgb, var(--st-surface, #15161B) 92%, transparent);
  border: 1px solid var(--st-border, rgba(255,255,255,0.14));
  border-radius: var(--st-radius, 20px);
  padding: 52px 56px;
  box-shadow: 0 30px 90px rgba(0, 0, 0, 0.42);
}
.st-stat-value {
  font-size: clamp(92px, 8vw, 152px);
  font-weight: 900;
  letter-spacing: -0.04em;
  line-height: 1;
  color: var(--st-accent-2, #38BDF8);
}
.st-stat-label {
  margin-top: 16px;
  font-size: clamp(32px, 2.6vw, 46px);
  font-weight: 700;
  color: var(--st-text, #F8FAFC);
}
.st-compare-grid {
  width: 100%;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 28px;
  text-align: left;
}
.st-compare-col {
  background: var(--st-surface, #15161B);
  border: 1px solid var(--st-border, rgba(255,255,255,0.14));
  border-radius: var(--st-radius, 18px);
  padding: 40px;
}
.st-compare-col.after {
  border-color: var(--st-accent, #3B82F6);
  background: color-mix(in srgb, var(--st-accent, #3B82F6) 12%, var(--st-surface, #15161B));
}
.st-compare-col h3 {
  font-size: 32px;
  font-weight: 800;
  margin-bottom: 20px;
}
.st-compare-col ul {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 14px;
  font-size: 26px;
  color: var(--st-text, #F8FAFC);
}
.st-device-shell {
  width: min(1160px, 88vw);
  border-radius: 22px;
  background: var(--st-surface, #15161B);
  border: 1px solid var(--st-border, rgba(255,255,255,0.16));
  overflow: hidden;
  box-shadow: 0 36px 96px rgba(0, 0, 0, 0.52);
  transform-style: preserve-3d;
}
.st-device-chrome {
  height: 44px;
  padding: 0 18px;
  display: flex;
  align-items: center;
  gap: 9px;
  background: var(--st-surface-alt, #1E2028);
  border-bottom: 1px solid var(--st-border, rgba(255,255,255,0.12));
}
.st-dot { width: 12px; height: 12px; border-radius: 9999px; background: var(--st-muted, #64748B); }
.st-device-body {
  padding: 28px;
  min-height: 440px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
}
.st-device-body img {
  max-width: 100%;
  max-height: 500px;
  border-radius: 12px;
  object-fit: contain;
}
.st-code-block {
  width: 100%;
  text-align: left;
  background: #0D1117;
  color: #E6EDF3;
  border: 1px solid var(--st-border, rgba(255,255,255,0.16));
  border-radius: 18px;
  padding: 36px 42px;
  font-family: var(--st-mono, monospace);
  font-size: 28px;
  line-height: 1.55;
}
.st-code-title {
  font-size: 22px;
  font-weight: 700;
  color: var(--st-accent-2, #38BDF8);
  margin-bottom: 18px;
}
.st-progress-bar {
  position: absolute;
  left: 7%;
  right: 7%;
  bottom: 18%;
  height: 6px;
  border-radius: 9999px;
  background: rgba(255, 255, 255, 0.12);
  overflow: hidden;
}
.st-progress-fill {
  height: 100%;
  width: 0%;
  background: linear-gradient(90deg, var(--st-accent, #3B82F6), var(--st-accent-2, #38BDF8));
}
`;

export const STAGE_JS = `
(function () {
  function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const easings = {
    linear: function (t) { return t; },
    easeOutCubic: function (t) { return 1 - Math.pow(1 - t, 3); },
    easeInOutCubic: function (t) {
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    },
    easeOutBack: function (t) {
      const c1 = 1.70158;
      const c3 = c1 + 1;
      return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
    }
  };

  const listeners = [];
  let durationSec = 4;

  function create(opts) {
    const cfg = opts || {};
    durationSec = Number(cfg.durationSec || (window.__ASTRAKE_STUDIO__ && window.__ASTRAKE_STUDIO__.durationSec) || 4);
    const camState = { x: 0, y: 0, scale: 1, rot: 0 };
    const timelines = [];

    const api = {
      durationSec: durationSec,
      rng: mulberry32(Number(cfg.seed || 2026)),
      easings: easings,
      camInit: function (pose) {
        Object.assign(camState, pose || {});
        return api;
      },
      camTo: function (tStart, dur, target, easeName) {
        const from = Object.assign({}, camState);
        timelines.push(function (t) {
          if (t < tStart) return;
          const p = clamp01((t - tStart) / Math.max(0.01, dur));
          const e = (easings[easeName || "easeOutCubic"] || easings.easeOutCubic)(p);
          const cam = document.getElementById("cam");
          if (!cam) return;
          const x = (from.x || 0) + ((target.x ?? from.x ?? 0) - (from.x || 0)) * e;
          const y = (from.y || 0) + ((target.y ?? from.y ?? 0) - (from.y || 0)) * e;
          const s = (from.scale || 1) + ((target.scale ?? from.scale ?? 1) - (from.scale || 1)) * e;
          const r = (from.rot || 0) + ((target.rot ?? from.rot ?? 0) - (from.rot || 0)) * e;
          cam.style.transform = "translate3d(" + x.toFixed(2) + "px," + y.toFixed(2) + "px,0) scale(" + s.toFixed(4) + ") rotate(" + r.toFixed(2) + "deg)";
        });
        return api;
      },
      whipTo: function (tStart, target) {
        return api.camTo(tStart, 0.42, target, "easeInOutCubic");
      },
      cue: function (sceneId, keyword, fallbackSec) {
        const studio = window.__ASTRAKE_STUDIO__ || {};
        const words = Array.isArray(studio.words) ? studio.words : [];
        const match = words.find(function (w) {
          return (!sceneId || w.sceneId === sceneId) &&
            String(w.word || "").toLowerCase().includes(String(keyword || "").toLowerCase());
        });
        return match ? Number(match.startMs || 0) / 1000 : Number(fallbackSec || 0);
      },
      onTick: function (fn) {
        listeners.push(fn);
        return api;
      },
      finalize: function () {
        window.__astrakeSeek = function (tSec) {
          const t = Math.max(0, Math.min(durationSec, Number(tSec || 0)));
          const progress = durationSec > 0 ? clamp01(t / durationSec) : 0;
          for (let i = 0; i < timelines.length; i++) {
            timelines[i](t, progress);
          }
          for (let i = 0; i < listeners.length; i++) {
            listeners[i](t, progress, durationSec);
          }
        };
        window.__astrakeSeek(0);
        return api;
      }
    };
    return api;
  }

  window.AstrakeStage = { create: create, mulberry32: mulberry32, easings: easings };
  if (typeof window.__astrakeSeek !== "function") {
    window.__astrakeSeek = function (tSec) {
      for (let i = 0; i < listeners.length; i++) {
        listeners[i](Number(tSec || 0), durationSec > 0 ? clamp01(tSec / durationSec) : 0, durationSec);
      }
    };
  }
})();
`;

export function aspectToDimensions(aspect: StudioAspect): { width: number; height: number } {
  switch (aspect) {
    case "9:16":
      return { width: 1080, height: 1920 };
    case "1:1":
      return { width: 1080, height: 1080 };
    default:
      return { width: 1920, height: 1080 };
  }
}

export function renderBuiltInBeatHtml(options: {
  readonly scene: StudioSceneSpec;
  readonly brand: StudioBrandTheme;
  readonly aspect: StudioAspect;
  readonly durationSec: number;
  readonly mediaBaseUrl?: string;
}): string {
  const { scene, brand, aspect, durationSec, mediaBaseUrl } = options;
  const { width, height } = aspectToDimensions(aspect);
  const vars = Object.entries(brandToCssVars(brand))
    .map(([k, v]) => `${k}:${v};`)
    .join("");
  const v: StudioSceneVisual = scene.visual;

  const resolveMediaSrc = (src: string | undefined): string => {
    if (!src) return "";
    if (/^(https?:|data:)/i.test(src)) return src;
    const clean = src.replace(/\\/g, "/").replace(/^\.\//, "");
    return mediaBaseUrl ? `${mediaBaseUrl.replace(/\/$/, "")}/${clean}` : clean;
  };

  let heroHtml = "";
  if (v.kind === "stat") {
    const rawNumMatch = (v.value ?? "0").match(/(-?\d[\d.,]*)/);
    const suffix = v.value ? v.value.replace(rawNumMatch?.[1] ?? "", "") : "";
    const targetNum = rawNumMatch?.[1] ? Number(rawNumMatch[1].replace(/,/g, "")) : Number.NaN;
    heroHtml = `
      <div class="st-stat-card" id="hero-card">
        ${v.badge ? `<div class="st-badge">${escapeHtml(v.badge)}</div>` : ""}
        <div class="st-stat-value" id="stat-val" data-target="${Number.isFinite(targetNum) ? targetNum : ""}" data-suffix="${escapeHtml(suffix)}">${escapeHtml(v.value ?? "100%")}</div>
        <div class="st-stat-label">${escapeHtml(v.label ?? "Metric")}</div>
        ${v.subtext ? `<p class="st-hero-sub" style="margin-inline:auto">${escapeHtml(v.subtext)}</p>` : ""}
      </div>
    `;
  } else if (v.kind === "compare") {
    const leftItems = (v.leftItems ?? []).map((item) => `<li>• ${escapeHtml(item)}</li>`).join("");
    const rightItems = (v.rightItems ?? [])
      .map((item) => `<li>✓ ${escapeHtml(item)}</li>`)
      .join("");
    heroHtml = `
      ${v.headline ? `<h2 class="st-hero-sub" style="margin-bottom:26px;color:var(--st-text);font-weight:800">${escapeHtml(v.headline)}</h2>` : ""}
      <div class="st-compare-grid" id="hero-card">
        <div class="st-compare-col before" id="cmp-left">
          <h3>${escapeHtml(v.leftHeading ?? "Before")}</h3>
          <ul>${leftItems}</ul>
        </div>
        <div class="st-compare-col after" id="cmp-right">
          <h3>${escapeHtml(v.rightHeading ?? "After")}</h3>
          <ul>${rightItems}</ul>
        </div>
      </div>
    `;
  } else if (v.kind === "device" || v.kind === "media") {
    const imgSrc = resolveMediaSrc(v.source);
    const isVideo = /\.(mp4|webm|mov)$/i.test(imgSrc);
    const mediaTag = imgSrc
      ? isVideo
        ? `<div class="st-hero-sub" style="color:var(--st-text)">${escapeHtml(v.caption ?? v.headline ?? "Product Demo Clip")}</div>`
        : `<img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(v.caption ?? v.headline ?? "Product")}" />`
      : `<div class="st-hero-title" style="font-size:56px">${escapeHtml(v.headline ?? "Product Showcase")}</div>`;
    heroHtml = `
      <div class="st-device-shell" id="hero-card">
        <div class="st-device-chrome">
          <span class="st-dot" style="background:#EF4444"></span>
          <span class="st-dot" style="background:#F59E0B"></span>
          <span class="st-dot" style="background:#10B981"></span>
          <span style="margin-left:10px;font-size:15px;color:var(--st-muted)">${escapeHtml(v.headline ?? v.caption ?? "Product Preview")}</span>
        </div>
        <div class="st-device-body">${mediaTag}</div>
      </div>
      ${v.subtext || v.credit ? `<p class="st-hero-sub">${escapeHtml(v.subtext ?? v.credit ?? "")}</p>` : ""}
    `;
  } else if (v.kind === "code") {
    const codeBody = (v.codeLines ?? []).join("\n");
    heroHtml = `
      <div class="st-code-block" id="hero-card">
        <div class="st-code-title">${escapeHtml(v.codeTitle ?? "workflow.ts")}</div>
        <pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(codeBody)}</pre>
      </div>
    `;
  } else if (v.kind === "quote") {
    heroHtml = `
      <div class="st-surface-card" id="hero-card">
        <div class="st-badge">TESTIMONIAL</div>
        <h2 class="st-hero-title" style="font-size:clamp(42px,3.6vw,64px);max-width:26ch">“${escapeHtml(v.headline ?? "")}”</h2>
        <p class="st-hero-sub">${escapeHtml(v.author ?? "")}${v.role ? ` — ${escapeHtml(v.role)}` : ""}</p>
      </div>
    `;
  } else {
    // hook, callout, cta
    heroHtml = `
      <div id="hero-card" style="display:flex;flex-direction:column;align-items:center">
        ${v.badge ? `<div class="st-badge" id="hero-badge">${escapeHtml(v.badge)}</div>` : ""}
        <h1 class="st-hero-title">${escapeHtml(v.headline ?? scene.note ?? scene.id)}</h1>
        ${v.subtext ? `<p class="st-hero-sub">${escapeHtml(v.subtext)}</p>` : ""}
      </div>
    `;
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>:root { ${vars} } ${STAGE_CSS}</style>
</head>
<body data-width="${width}" data-height="${height}">
  <div class="st-stage">
    <div id="bg-grid" class="st-grid" data-layout-allow-overflow></div>
    <div id="orb-a" class="st-orb st-orb-a" data-layout-allow-overflow></div>
    <div id="orb-b" class="st-orb st-orb-b" data-layout-allow-overflow></div>
    <div id="cam" class="st-safe-frame">
      ${heroHtml}
    </div>
    <div class="st-progress-bar"><div id="st-progress-fill" class="st-progress-fill"></div></div>
  </div>
  <script>
    window.__ASTRAKE_STUDIO__ = ${JSON.stringify({ sceneId: scene.id, durationSec, width, height })};
  </script>
  <script>${STAGE_JS}</script>
  <script>
    (function () {
      const stage = window.AstrakeStage.create({ durationSec: ${durationSec} });
      const card = document.getElementById("hero-card");
      const grid = document.getElementById("bg-grid");
      const orbA = document.getElementById("orb-a");
      const orbB = document.getElementById("orb-b");
      const fill = document.getElementById("st-progress-fill");
      const statVal = document.getElementById("stat-val");
      const statTarget = statVal ? Number(statVal.getAttribute("data-target")) : NaN;
      const statSuffix = statVal ? (statVal.getAttribute("data-suffix") || "") : "";
      const cmpLeft = document.getElementById("cmp-left");
      const cmpRight = document.getElementById("cmp-right");

      stage.onTick(function (t, p) {
        const enter = stage.easings.easeOutCubic(Math.min(1, t / 0.65));
        const breathe = Math.sin(t * 2.1) * 8;
        const scale = 0.94 + 0.06 * enter + 0.015 * Math.sin(t * 1.4);
        if (card) {
          card.style.opacity = String(0.15 + 0.85 * enter);
          card.style.transform = "translate3d(0," + ((1 - enter) * 42 + breathe * 0.35).toFixed(2) + "px,0) scale(" + scale.toFixed(4) + ")";
        }
        if (cmpLeft && cmpRight) {
          cmpLeft.style.transform = "translate3d(" + ((1 - enter) * -36).toFixed(2) + "px,0,0)";
          cmpRight.style.transform = "translate3d(" + ((1 - enter) * 36).toFixed(2) + "px,0,0)";
        }
        if (grid) {
          grid.style.transform = "translate3d(" + (-p * 48).toFixed(2) + "px," + (-p * 32).toFixed(2) + "px,0) scale(1.06)";
        }
        if (orbA) {
          orbA.style.transform = "translate3d(" + (Math.sin(t * 1.1) * 70 + p * 80).toFixed(2) + "px," + (Math.cos(t * 0.9) * 50).toFixed(2) + "px,0)";
        }
        if (orbB) {
          orbB.style.transform = "translate3d(" + (-Math.cos(t * 1.0) * 65 - p * 70).toFixed(2) + "px," + (Math.sin(t * 1.2) * 45).toFixed(2) + "px,0)";
        }
        if (fill) {
          fill.style.width = (p * 100).toFixed(2) + "%";
        }
        if (statVal && Number.isFinite(statTarget)) {
          const countP = stage.easings.easeOutCubic(Math.min(1, t / Math.min(1.4, ${durationSec} * 0.55)));
          const val = statTarget * countP;
          const formatted = Number.isInteger(statTarget) ? Math.round(val).toString() : val.toFixed(1);
          statVal.textContent = formatted + statSuffix;
        }
      }).finalize();
    })();
  </script>
</body>
</html>`;
}
