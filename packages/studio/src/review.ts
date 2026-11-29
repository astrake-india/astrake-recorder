import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { loadStudioProject } from "./script.js";
import type { ReviewFeedbackItem } from "./types.js";

export interface ReviewSceneItem {
  readonly id: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly visual: string;
  readonly spoken: string;
}

export interface ReviewFeedbackStore {
  readonly approved: boolean;
  readonly approvedAt?: string;
  readonly items: ReviewFeedbackItem[];
}

function feedbackJsonPath(workDir: string): string {
  return path.join(path.resolve(workDir), "feedback.json");
}

function feedbackMarkdownPath(workDir: string): string {
  return path.join(path.resolve(workDir), "feedback.md");
}

export function readReviewStore(workDir: string): ReviewFeedbackStore {
  const jsonPath = feedbackJsonPath(workDir);
  if (!fs.existsSync(jsonPath)) {
    return { approved: false, items: [] };
  }
  try {
    return JSON.parse(fs.readFileSync(jsonPath, "utf8")) as ReviewFeedbackStore;
  } catch {
    return { approved: false, items: [] };
  }
}

export function writeReviewStore(workDir: string, store: ReviewFeedbackStore): void {
  const absWork = path.resolve(workDir);
  fs.mkdirSync(absWork, { recursive: true });
  fs.writeFileSync(feedbackJsonPath(absWork), `${JSON.stringify(store, null, 2)}\n`, "utf8");

  const lines = [
    "# Studio Review Feedback",
    "",
    `- Approved: ${store.approved ? `YES (${store.approvedAt ?? ""})` : "PENDING"}`,
    "",
    "| Status | Batch | Time | Scene | Comment |",
    "|---|---|---|---|---|",
    ...store.items.map(
      (it) =>
        `| ${it.acknowledged ? "ACK" : "OPEN"} | ${it.batchId} | ${it.timeSec.toFixed(2)}s | ${it.sceneId ?? "-"} | ${it.comment.replace(/\|/g, "\\|")} |`,
    ),
    "",
  ];
  fs.writeFileSync(feedbackMarkdownPath(absWork), lines.join("\n"), "utf8");
}

export function pollReviewFeedback(workDir: string): {
  readonly approved: boolean;
  readonly pendingItems: ReviewFeedbackItem[];
  readonly pendingBatchIds: string[];
} {
  const store = readReviewStore(workDir);
  const pendingItems = store.items.filter((it) => !it.acknowledged);
  const pendingBatchIds = [...new Set(pendingItems.map((it) => it.batchId))];
  return { approved: store.approved, pendingItems, pendingBatchIds };
}

export function ackReviewFeedback(workDir: string, batchId: string): number {
  const store = readReviewStore(workDir);
  let ackCount = 0;
  const updated: ReviewFeedbackStore = {
    ...store,
    items: store.items.map((it) => {
      if (it.batchId === batchId || batchId === "ALL") {
        if (!it.acknowledged) ackCount++;
        return { ...it, acknowledged: true };
      }
      return it;
    }),
  };
  writeReviewStore(workDir, updated);
  return ackCount;
}

export function renderReviewPageHtml(options: {
  readonly title: string;
  readonly scenes: readonly ReviewSceneItem[];
}): string {
  const scenesJson = JSON.stringify(options.scenes);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Review: ${options.title}</title>
<style>
  :root { color-scheme: dark light; --bg: #0b0c10; --panel: #15171e; --border: rgba(255,255,255,0.12); --text: #f8fafc; --muted: #94a3b8; --accent: #3b82f6; --good: #10b981; }
  @media (prefers-color-scheme: light) {
    :root { --bg: #f8fafc; --panel: #ffffff; --border: rgba(15,23,42,0.12); --text: #0f172a; --muted: #475569; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Inter, ui-sans-serif, system-ui, sans-serif; background: var(--bg); color: var(--text); }
  .layout { display: grid; grid-template-columns: 1.45fr 1fr; gap: 20px; padding: 20px; min-height: 100vh; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
  video { width: 100%; border-radius: 10px; background: #000; max-height: 68vh; }
  .scenes { display: flex; flex-direction: column; gap: 8px; max-height: 28vh; overflow: auto; }
  .scene-btn { text-align: left; background: transparent; border: 1px solid var(--border); color: var(--text); border-radius: 10px; padding: 10px 12px; cursor: pointer; }
  .scene-btn:hover { border-color: var(--accent); }
  textarea, input { width: 100%; border: 1px solid var(--border); background: transparent; color: var(--text); border-radius: 8px; padding: 10px; font: inherit; }
  button.primary { background: var(--accent); color: #fff; border: 0; border-radius: 8px; padding: 10px 14px; font-weight: 600; cursor: pointer; }
  button.good { background: var(--good); color: #fff; border: 0; border-radius: 8px; padding: 10px 14px; font-weight: 600; cursor: pointer; }
  .feedback-list { display: flex; flex-direction: column; gap: 8px; overflow: auto; flex: 1; }
  .fb-item { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; font-size: 14px; }
  .muted { color: var(--muted); font-size: 13px; }
  @media (max-width: 960px) { .layout { grid-template-columns: 1fr; } }
</style>
</head>
<body>
  <div class="layout">
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong>${options.title}</strong>
        <span class="muted" id="timecode">0.00s</span>
      </div>
      <video id="player" controls src="/video.mp4"></video>
      <div class="scenes" id="sceneList"></div>
    </div>
    <div class="card">
      <strong>Frame-Pinned Feedback</strong>
      <div class="muted">Pause at any frame to pin a review note or approve the draft.</div>
      <textarea id="commentInput" rows="3" placeholder="e.g., Zoom tighter on the CTA button around this frame..."></textarea>
      <div style="display:flex;gap:8px">
        <button class="primary" id="pinBtn">Pin Comment at Current Frame</button>
        <button class="good" id="approveBtn">Approve Render</button>
      </div>
      <div class="feedback-list" id="feedbackList"></div>
    </div>
  </div>
  <script>
    const scenes = ${scenesJson};
    const player = document.getElementById("player");
    const timecode = document.getElementById("timecode");
    const sceneList = document.getElementById("sceneList");
    const feedbackList = document.getElementById("feedbackList");

    function findSceneAt(t) {
      return scenes.find((s) => t >= s.startSec && t <= s.endSec) || scenes[0];
    }

    player.addEventListener("timeupdate", () => {
      timecode.textContent = player.currentTime.toFixed(2) + "s";
    });

    scenes.forEach((s) => {
      const btn = document.createElement("button");
      btn.className = "scene-btn";
      btn.innerHTML = "<strong>" + s.id + "</strong> <span class='muted'>" + s.startSec.toFixed(2) + "s - " + s.endSec.toFixed(2) + "s</span><div class='muted'>" + s.visual + "</div>";
      btn.onclick = () => { player.currentTime = s.startSec; player.pause(); };
      sceneList.appendChild(btn);
    });

    async function refreshFeedback() {
      const res = await fetch("/api/feedback");
      const data = await res.json();
      feedbackList.innerHTML = (data.items || []).map((it) =>
        "<div class='fb-item'><strong>" + it.timeSec.toFixed(2) + "s</strong> (" + (it.sceneId || "-") + ") [" + (it.acknowledged ? "ACK" : "OPEN") + "]<div>" + it.comment + "</div></div>"
      ).join("") || "<div class='muted'>No pinned comments yet.</div>";
    }

    document.getElementById("pinBtn").onclick = async () => {
      const comment = document.getElementById("commentInput").value.trim();
      if (!comment) return;
      const t = player.currentTime || 0;
      const sc = findSceneAt(t);
      await fetch("/api/feedback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ timeSec: t, sceneId: sc ? sc.id : undefined, comment }),
      });
      document.getElementById("commentInput").value = "";
      await refreshFeedback();
    };

    document.getElementById("approveBtn").onclick = async () => {
      await fetch("/api/approve", { method: "POST" });
      await refreshFeedback();
    };

    refreshFeedback();
  </script>
</body>
</html>`;
}

export interface ReviewServerHandle {
  readonly url: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

export async function startReviewServer(options: {
  readonly projectDir: string;
  readonly videoPath?: string;
  readonly port?: number;
}): Promise<ReviewServerHandle> {
  const projectDir = path.resolve(options.projectDir);
  const workDir = path.join(projectDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const spec = loadStudioProject(projectDir);

  let resolvedVideo = options.videoPath ? path.resolve(options.videoPath) : "";
  if (!resolvedVideo) {
    const rendersDir = path.join(projectDir, "renders");
    const newest = fs.existsSync(rendersDir)
      ? fs
          .readdirSync(rendersDir)
          .filter((f) => f.endsWith(".mp4"))
          .map((f) => path.join(rendersDir, f))
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
      : undefined;
    if (!newest) {
      throw new Error(`No .mp4 render found in ${rendersDir}. Run studio render first.`);
    }
    resolvedVideo = newest;
  }

  let cursor = 0;
  const scenes: ReviewSceneItem[] = spec.scenes.map((sc) => {
    const startSec = sc.startSec ?? cursor;
    const endSec = sc.endSec ?? startSec + (sc.autoDurationSec ?? 3.5);
    cursor = endSec;
    return {
      id: sc.id,
      startSec,
      endSec,
      visual: sc.visual.raw,
      spoken: sc.narrationText,
    };
  });

  const html = renderReviewPageHtml({ title: spec.title, scenes });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && url.pathname === "/video.mp4") {
      if (!fs.existsSync(resolvedVideo)) {
        res.writeHead(404);
        res.end("Video not found");
        return;
      }
      const stat = fs.statSync(resolvedVideo);
      const range = req.headers.range;
      if (range) {
        const match = range.match(/bytes=(\d+)-(\d*)/);
        const start = match?.[1] ? Number(match[1]) : 0;
        const end = match?.[2] ? Math.min(stat.size - 1, Number(match[2])) : stat.size - 1;
        res.writeHead(206, {
          "content-type": "video/mp4",
          "accept-ranges": "bytes",
          "content-length": String(end - start + 1),
          "content-range": `bytes ${start}-${end}/${stat.size}`,
        });
        fs.createReadStream(resolvedVideo, { start, end }).pipe(res);
      } else {
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(stat.size),
          "accept-ranges": "bytes",
        });
        fs.createReadStream(resolvedVideo).pipe(res);
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/feedback") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(readReviewStore(workDir)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/feedback") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        timeSec?: number;
        sceneId?: string;
        comment?: string;
        author?: string;
      };
      if (!body.comment?.trim()) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "comment is required" }));
        return;
      }
      const store = readReviewStore(workDir);
      const batchId = `batch-${Date.now()}`;
      const item: ReviewFeedbackItem = {
        id: crypto.randomUUID(),
        batchId,
        timeSec: Number.isFinite(body.timeSec) ? Number(body.timeSec) : 0,
        sceneId: body.sceneId,
        comment: body.comment.trim(),
        author: body.author,
        createdAt: new Date().toISOString(),
        acknowledged: false,
      };
      const nextStore: ReviewFeedbackStore = {
        ...store,
        approved: false,
        items: [...store.items, item],
      };
      writeReviewStore(workDir, nextStore);
      res.writeHead(201, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(item));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/approve") {
      const store = readReviewStore(workDir);
      const nextStore: ReviewFeedbackStore = {
        ...store,
        approved: true,
        approvedAt: new Date().toISOString(),
      };
      writeReviewStore(workDir, nextStore);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(nextStore));
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port ?? 8791, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : (options.port ?? 8791);
  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
