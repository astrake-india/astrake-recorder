import fs from "node:fs/promises";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import {
  findFrameAtTimestamp,
  formatCaptionsToVtt,
  formatLocalizedActionDescription,
  isInteractiveStepAction,
  loadFSceneBundle,
  resolveActionCoordinates,
} from "./bundle-loader.js";
import type {
  LoadedFSceneBundle,
  ScormChapterInput,
  ScormPackageOptions,
  ScormPackageResult,
  ScormQuizQuestion,
  ScormStandard,
} from "./types.js";

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

interface ResolvedChapter {
  id: string;
  title: string;
  description: string;
  startMs: number;
  endMs: number;
  videoRelPath?: string;
}

function buildDefaultChapters(
  bundle: LoadedFSceneBundle,
  opts: ScormPackageOptions,
): ResolvedChapter[] {
  if (opts.chapters && opts.chapters.length > 0) {
    return opts.chapters.map((ch, idx) => ({
      id: ch.id ?? `chapter_${idx + 1}`,
      title: ch.title,
      description: ch.description ?? ch.title,
      startMs: ch.startMs ?? 0,
      endMs: ch.endMs ?? bundle.manifest.durationMs,
      videoRelPath: ch.videoPath
        ? `chapters/chapter-${String(idx + 1).padStart(2, "0")}.mp4`
        : undefined,
    }));
  }

  const chapterEvents = bundle.timeline.actionEvents.filter((a) => a.type === "chapter");
  if (chapterEvents.length > 0) {
    return chapterEvents.map((ev, idx) => {
      const next = chapterEvents[idx + 1];
      return {
        id: `chapter_${idx + 1}`,
        title: ev.label ?? `Chapter ${idx + 1}`,
        description: ev.label ?? `Chapter ${idx + 1}`,
        startMs: ev.timestampMs,
        endMs: next ? next.timestampMs : bundle.manifest.durationMs,
        videoRelPath: idx === 0 && opts.videoPath ? "chapters/chapter-01.mp4" : undefined,
      };
    });
  }

  return [
    {
      id: "chapter_1",
      title: opts.title ?? bundle.manifest.target.title ?? "Walkthrough Lesson",
      description: opts.description ?? "Interactive lesson generated from .fscene capture",
      startMs: 0,
      endMs: bundle.manifest.durationMs,
      videoRelPath: opts.videoPath ? "chapters/chapter-01.mp4" : undefined,
    },
  ];
}

function buildDefaultQuizQuestions(
  bundle: LoadedFSceneBundle,
  locale: string,
): ScormQuizQuestion[] {
  const interactive = bundle.timeline.actionEvents.filter(isInteractiveStepAction);
  if (interactive.length === 0) {
    return [
      {
        id: "q_1",
        prompt: "Did you complete reviewing the walkthrough steps?",
        choices: ["Yes, completed all steps", "No, still reviewing"],
        correctIndex: 0,
        explanation: "Completing the walkthrough marks the module complete.",
      },
    ];
  }

  const questions: ScormQuizQuestion[] = [];
  const sampleActions = interactive.slice(0, 3);
  for (let i = 0; i < sampleActions.length; i++) {
    const act = sampleActions[i];
    if (!act) continue;
    const desc = formatLocalizedActionDescription(act, locale);
    const distractors = [
      "Close the browser tab immediately",
      "Clear all workspace settings",
      "Skip directly to logout",
    ];
    questions.push({
      id: `q_${i + 1}`,
      prompt: `Knowledge Check ${i + 1}: Which action occurs at step ${i + 1}?`,
      choices: [desc, ...distractors.slice(0, 2)],
      correctIndex: 0,
      explanation: `Step ${i + 1} performs: ${desc}.`,
    });
  }
  return questions;
}

function buildImsManifestXml(params: {
  courseId: string;
  title: string;
  standard: ScormStandard;
  masteryScore: number;
  chapters: ResolvedChapter[];
  resourceFiles: string[];
}): string {
  const { courseId, title, standard, masteryScore, chapters, resourceFiles } = params;
  const orgId = `${courseId}_org`;
  const mainResId = "res_sco_main";
  const isScorm12 = standard === "scorm-1.2";

  const itemXml = chapters
    .map((ch, idx) => {
      const itemId = `item_${idx + 1}`;
      const paramsAttr = ` parameters="?chapter=${encodeURIComponent(ch.id)}"`;
      const masteryNode = isScorm12
        ? `\n        <adlcp:masteryscore>${masteryScore}</adlcp:masteryscore>`
        : `\n        <imsss:sequencing><imsss:objectives><imsss:primaryObjective objectiveID="obj_${idx + 1}" satisfiedByMeasure="true"><imsss:minNormalizedMeasure>${(masteryScore / 100).toFixed(2)}</imsss:minNormalizedMeasure></imsss:primaryObjective></imsss:objectives></imsss:sequencing>`;
      return `      <item identifier="${escapeXml(itemId)}" identifierref="${mainResId}" isvisible="true"${idx === 0 ? "" : paramsAttr}>
        <title>${escapeXml(ch.title)}</title>${masteryNode}
      </item>`;
    })
    .join("\n");

  const fileNodes = resourceFiles.map((f) => `      <file href="${escapeXml(f)}" />`).join("\n");

  if (isScorm12) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="${escapeXml(courseId)}" version="1.0"
  xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2"
  xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xsi:schemaLocation="http://www.imsproject.org/xsd/imscp_rootv1p1p2 imscp_rootv1p1p2.xsd http://www.adlnet.org/xsd/adlcp_rootv1p2 adlcp_rootv1p2.xsd">
  <metadata>
    <schema>ADL SCORM</schema>
    <schemaversion>1.2</schemaversion>
  </metadata>
  <organizations default="${escapeXml(orgId)}">
    <organization identifier="${escapeXml(orgId)}">
      <title>${escapeXml(title)}</title>
${itemXml}
    </organization>
  </organizations>
  <resources>
    <resource identifier="${mainResId}" type="webcontent" adlcp:scormtype="sco" href="index.html">
${fileNodes}
    </resource>
  </resources>
</manifest>
`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="${escapeXml(courseId)}" version="1.0"
  xmlns="http://www.imsglobal.org/xsd/imscp_v1p1"
  xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_v1p3"
  xmlns:adlseq="http://www.adlseq.org/xsd/adlseq_v1p3"
  xmlns:adlnav="http://www.adlnav.org/xsd/adlnav_v1p3"
  xmlns:imsss="http://www.imsglobal.org/xsd/imsss"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xsi:schemaLocation="http://www.imsglobal.org/xsd/imscp_v1p1 imscp_v1p1.xsd http://www.adlnet.org/xsd/adlcp_v1p3 adlcp_v1p3.xsd http://www.imsglobal.org/xsd/imsss imsss_v1p0.xsd">
  <metadata>
    <schema>ADL SCORM</schema>
    <schemaversion>2004 4th Edition</schemaversion>
  </metadata>
  <organizations default="${escapeXml(orgId)}">
    <organization identifier="${escapeXml(orgId)}">
      <title>${escapeXml(title)}</title>
${itemXml}
    </organization>
  </organizations>
  <resources>
    <resource identifier="${mainResId}" type="webcontent" adlcp:scormType="sco" href="index.html">
${fileNodes}
    </resource>
  </resources>
</manifest>
`;
}

function buildTinCanXml(params: {
  courseId: string;
  title: string;
  description: string;
  locale: string;
}): string {
  const { courseId, title, description, locale } = params;
  return `<?xml version="1.0" encoding="utf-8"?>
<tincan xmlns="http://projecttincan.com/tincan.xsd">
  <activities>
    <activity id="https://astrake.dev/courses/${escapeXml(courseId)}" type="http://adlnet.gov/expapi/activities/course">
      <name lang="${escapeXml(locale)}">${escapeXml(title)}</name>
      <description lang="${escapeXml(locale)}">${escapeXml(description)}</description>
      <launch lang="${escapeXml(locale)}">index.html</launch>
    </activity>
  </activities>
</tincan>
`;
}

const SCORM_RUNTIME_JS = `(function (global) {
  function findApi(win, name) {
    var tries = 0;
    var cur = win;
    while (cur && tries < 15) {
      try {
        if (cur[name]) return cur[name];
        if (cur.parent && cur.parent !== cur) {
          cur = cur.parent;
        } else {
          break;
        }
      } catch (_e) {
        break;
      }
      tries++;
    }
    try {
      if (win.opener && win.opener[name]) return win.opener[name];
    } catch (_e2) {}
    return null;
  }

  function createRuntime(config) {
    var api12 = findApi(global, "API");
    var api2004 = findApi(global, "API_1484_11");
    var startedAt = Date.now();
    var initialized = false;
    var statements = [];

    function formatIsoDuration(ms) {
      var totalSec = Math.max(1, Math.round(ms / 1000));
      var h = Math.floor(totalSec / 3600);
      var m = Math.floor((totalSec % 3600) / 60);
      var s = totalSec % 60;
      return "PT" + h + "H" + m + "M" + s + "S";
    }

    function format12Time(ms) {
      var totalSec = Math.max(1, Math.round(ms / 1000));
      var h = String(Math.floor(totalSec / 3600)).padStart(4, "0");
      var m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
      var s = String(totalSec % 60).padStart(2, "0");
      return h + ":" + m + ":" + s;
    }

    function sendXapiStatement(verbId, verbDisplay, extra) {
      var stmt = {
        id: "stmt_" + Date.now() + "_" + statements.length,
        timestamp: new Date().toISOString(),
        actor: { objectType: "Agent", name: "Learner", mbox: "mailto:learner@astrake.local" },
        verb: { id: verbId, display: { "en-US": verbDisplay } },
        object: {
          objectType: "Activity",
          id: "https://astrake.dev/courses/" + config.courseId,
          definition: { name: { "en-US": config.title } }
        },
        result: extra || undefined
      };
      statements.push(stmt);
      try {
        var params = new URLSearchParams(global.location.search);
        var endpoint = params.get("endpoint");
        var auth = params.get("auth");
        if (endpoint && typeof fetch === "function") {
          fetch(endpoint.replace(/\\/$/, "") + "/statements", {
            method: "POST",
            headers: Object.assign(
              { "Content-Type": "application/json", "X-Experience-API-Version": "1.0.3" },
              auth ? { Authorization: auth } : {}
            ),
            body: JSON.stringify(stmt)
          }).catch(function () {});
        } else if (global.parent && global.parent !== global) {
          global.parent.postMessage({ type: "astrake-xapi-statement", statement: stmt }, "*");
        }
      } catch (_e) {}
      return stmt;
    }

    function init() {
      if (initialized) return true;
      initialized = true;
      if (api2004 && typeof api2004.Initialize === "function") {
        api2004.Initialize("");
        api2004.SetValue("cmi.completion_status", "incomplete");
      }
      if (api12 && typeof api12.LMSInitialize === "function") {
        api12.LMSInitialize("");
        api12.LMSSetValue("cmi.core.lesson_status", "incomplete");
      }
      sendXapiStatement("http://adlnet.gov/expapi/verbs/initialized", "initialized");
      return true;
    }

    function setProgress(ratio) {
      var clamped = Math.max(0, Math.min(1, ratio));
      if (api2004 && typeof api2004.SetValue === "function") {
        api2004.SetValue("cmi.progress_measure", clamped.toFixed(2));
        api2004.Commit("");
      }
    }

    function complete(scorePercent, passed) {
      var elapsed = Date.now() - startedAt;
      var score = Math.max(0, Math.min(100, Math.round(scorePercent)));
      if (api2004 && typeof api2004.SetValue === "function") {
        api2004.SetValue("cmi.score.min", "0");
        api2004.SetValue("cmi.score.max", "100");
        api2004.SetValue("cmi.score.raw", String(score));
        api2004.SetValue("cmi.score.scaled", (score / 100).toFixed(2));
        api2004.SetValue("cmi.completion_status", "completed");
        api2004.SetValue("cmi.success_status", passed ? "passed" : "failed");
        api2004.SetValue("cmi.session_time", formatIsoDuration(elapsed));
        api2004.Commit("");
        if (typeof api2004.Terminate === "function") api2004.Terminate("");
      }
      if (api12 && typeof api12.LMSSetValue === "function") {
        api12.LMSSetValue("cmi.core.score.min", "0");
        api12.LMSSetValue("cmi.core.score.max", "100");
        api12.LMSSetValue("cmi.core.score.raw", String(score));
        api12.LMSSetValue("cmi.core.lesson_status", passed ? "passed" : "completed");
        api12.LMSSetValue("cmi.core.session_time", format12Time(elapsed));
        api12.LMSCommit("");
        if (typeof api12.LMSFinish === "function") api12.LMSFinish("");
      }
      sendXapiStatement(
        passed ? "http://adlnet.gov/expapi/verbs/passed" : "http://adlnet.gov/expapi/verbs/completed",
        passed ? "passed" : "completed",
        { completion: true, success: Boolean(passed), score: { scaled: score / 100, raw: score, min: 0, max: 100 } }
      );
    }

    return {
      init: init,
      setProgress: setProgress,
      complete: complete,
      sendXapiStatement: sendXapiStatement,
      getStatements: function () { return statements.slice(); },
      hasScorm12: Boolean(api12),
      hasScorm2004: Boolean(api2004)
    };
  }

  global.AstrakeScormRuntime = { createRuntime: createRuntime };
})(window);
`;

const PLAYER_CSS = `:root {
  --bg: #0f172a;
  --panel: #1e293b;
  --border: #334155;
  --text: #f8fafc;
  --muted: #94a3b8;
  --accent: #38bdf8;
  --success: #34d399;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
}
.lms-layout {
  max-width: 1120px;
  margin: 0 auto;
  padding: 20px;
  display: grid;
  grid-template-columns: 260px 1fr;
  gap: 20px;
}
@media (max-width: 820px) { .lms-layout { grid-template-columns: 1fr; } }
.panel {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px;
}
.chapter-btn {
  width: 100%;
  text-align: left;
  background: transparent;
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 8px;
  cursor: pointer;
}
.chapter-btn.active { border-color: var(--accent); background: rgba(56, 189, 248, 0.14); }
.stage { position: relative; border-radius: 10px; overflow: hidden; background: #020617; }
.stage img, .stage video { width: 100%; display: block; }
.hotspot {
  position: absolute;
  transform: translate(-50%, -50%);
  width: 30px;
  height: 30px;
  border-radius: 50%;
  border: 2px solid #fff;
  background: var(--accent);
  color: #082f49;
  font-weight: 800;
  cursor: pointer;
}
.btn {
  background: var(--accent);
  color: #082f49;
  border: none;
  border-radius: 8px;
  padding: 8px 14px;
  font-weight: 700;
  cursor: pointer;
}
.quiz-q { margin-bottom: 16px; padding-bottom: 12px; border-bottom: 1px solid var(--border); }
.quiz-choice { display: flex; gap: 8px; align-items: center; margin: 6px 0; cursor: pointer; }
.status-ok { color: var(--success); font-weight: 700; }
`;

const PLAYER_JS = `(function () {
  var DATA = window.__ASTRAKE_LMS_COURSE__;
  var runtime = window.AstrakeScormRuntime.createRuntime({
    courseId: DATA.courseId,
    title: DATA.title
  });
  runtime.init();

  var chapterIdx = 0;
  var stepIdx = 0;
  var chapterListEl = document.getElementById("chapter-list");
  var stageEl = document.getElementById("player-stage");
  var stepCaptionEl = document.getElementById("step-caption");
  var quizFormEl = document.getElementById("quiz-form");
  var quizResultEl = document.getElementById("quiz-result");
  var lmsBadgeEl = document.getElementById("lms-status-badge");

  lmsBadgeEl.textContent = runtime.hasScorm2004
    ? "SCORM 2004 Connected"
    : runtime.hasScorm12
      ? "SCORM 1.2 Connected"
      : "xAPI / Standalone Mode";

  function renderChapters() {
    chapterListEl.innerHTML = "";
    DATA.chapters.forEach(function (ch, idx) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chapter-btn" + (idx === chapterIdx ? " active" : "");
      btn.textContent = (idx + 1) + ". " + ch.title;
      btn.addEventListener("click", function () {
        chapterIdx = idx;
        renderStage();
        renderChapters();
      });
      chapterListEl.appendChild(btn);
    });
  }

  function renderStage() {
    var ch = DATA.chapters[chapterIdx] || DATA.chapters[0];
    stageEl.innerHTML = "";
    if (ch && ch.videoRelPath) {
      var video = document.createElement("video");
      video.controls = true;
      video.src = ch.videoRelPath;
      DATA.captionTracks.forEach(function (t, i) {
        var track = document.createElement("track");
        track.kind = "captions";
        track.label = t.locale;
        track.srclang = t.locale;
        track.src = t.vttRelPath;
        if (i === 0) track.default = true;
        video.appendChild(track);
      });
      stageEl.appendChild(video);
      stepCaptionEl.textContent = ch.description;
      return;
    }

    var step = DATA.steps[stepIdx];
    if (!step) {
      stepCaptionEl.textContent = ch ? ch.description : DATA.description;
      return;
    }
    var img = document.createElement("img");
    img.src = step.imageRelPath;
    img.alt = step.description;
    stageEl.appendChild(img);

    var hs = document.createElement("button");
    hs.type = "button";
    hs.className = "hotspot";
    hs.style.left = step.xPercent + "%";
    hs.style.top = step.yPercent + "%";
    hs.textContent = String(step.stepNumber);
    hs.addEventListener("click", function () {
      stepIdx = (stepIdx + 1) % DATA.steps.length;
      runtime.setProgress((stepIdx + 1) / Math.max(1, DATA.steps.length));
      renderStage();
    });
    stageEl.appendChild(hs);
    stepCaptionEl.textContent = "Step " + step.stepNumber + ": " + step.description;
  }

  function renderQuiz() {
    quizFormEl.innerHTML = "";
    DATA.quizQuestions.forEach(function (q, qIdx) {
      var wrap = document.createElement("div");
      wrap.className = "quiz-q";
      var prompt = document.createElement("div");
      prompt.textContent = q.prompt;
      prompt.style.fontWeight = "600";
      wrap.appendChild(prompt);

      q.choices.forEach(function (choice, cIdx) {
        var lbl = document.createElement("label");
        lbl.className = "quiz-choice";
        var radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "q_" + qIdx;
        radio.value = String(cIdx);
        if (cIdx === 0) radio.checked = true;
        lbl.appendChild(radio);
        var span = document.createElement("span");
        span.textContent = choice;
        lbl.appendChild(span);
        wrap.appendChild(lbl);
      });
      quizFormEl.appendChild(wrap);
    });

    var submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "btn";
    submit.textContent = "Submit Knowledge Check";
    quizFormEl.appendChild(submit);
  }

  quizFormEl.addEventListener("submit", function (e) {
    e.preventDefault();
    var correct = 0;
    DATA.quizQuestions.forEach(function (q, idx) {
      var selected = quizFormEl.querySelector('input[name="q_' + idx + '"]:checked');
      if (selected && Number(selected.value) === q.correctIndex) correct++;
    });
    var score = DATA.quizQuestions.length
      ? Math.round((correct / DATA.quizQuestions.length) * 100)
      : 100;
    var passed = score >= DATA.masteryScore;
    runtime.complete(score, passed);
    quizResultEl.textContent = "Score: " + score + "% (" + (passed ? "Passed" : "Completed") + ")";
  });

  renderChapters();
  renderStage();
  renderQuiz();
})();
`;

function buildPlayerHtml(payload: unknown, title: string, locale: string): string {
  const safeJson = JSON.stringify(payload).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html lang="${escapeXml(locale)}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeXml(title)}</title>
  <link rel="stylesheet" href="assets/player.css" />
</head>
<body>
  <div class="lms-layout">
    <aside class="panel">
      <h2 style="margin-top:0;font-size:16px;">Chapters</h2>
      <div id="chapter-list"></div>
      <div id="lms-status-badge" style="margin-top:12px;font-size:12px;color:var(--muted);"></div>
    </aside>
    <main style="display:grid;gap:16px;">
      <section class="panel">
        <h1 style="margin:0 0 12px;font-size:20px;">${escapeXml(title)}</h1>
        <div id="player-stage" class="stage"></div>
        <p id="step-caption" style="margin:12px 0 0;color:var(--muted);"></p>
      </section>
      <section class="panel">
        <h2 style="margin:0 0 12px;font-size:16px;">Knowledge Check</h2>
        <form id="quiz-form"></form>
        <div id="quiz-result" class="status-ok" style="margin-top:10px;"></div>
      </section>
    </main>
  </div>
  <script>window.__ASTRAKE_LMS_COURSE__ = ${safeJson};</script>
  <script src="assets/scorm-runtime.js"></script>
  <script src="assets/player.js"></script>
</body>
</html>
`;
}

/**
 * Packages an `.fscene` v1 bundle into an LMS-ready SCORM 1.2 / SCORM 2004 / xAPI `.zip`
 * archive using `fflate` (`imsmanifest.xml`, segmented chapter assets, captions, hotspot/quiz player,
 * and `API` / `API_1484_11` runtime shim).
 */
export async function emitScormPackage(
  sceneDir: string,
  outputPath: string,
  opts: ScormPackageOptions = {},
): Promise<ScormPackageResult> {
  const bundle = await loadFSceneBundle(sceneDir);
  const resolvedZipPath = path.resolve(outputPath);
  await fs.mkdir(path.dirname(resolvedZipPath), { recursive: true });

  const standard: ScormStandard = opts.standard ?? "scorm-2004";
  const locale = opts.locale ?? "en-US";
  const courseId =
    opts.courseId ?? bundle.manifest.sessionId.replace(/[^a-zA-Z0-9_-]/g, "_") ?? "astrake_course";
  const title = opts.title ?? bundle.manifest.target.title ?? "Astrake Interactive Course";
  const description =
    opts.description ?? "Interactive training course generated by Astrake Recorder";
  const masteryScore = Math.max(0, Math.min(100, opts.masteryScore ?? 80));

  const chapters = buildDefaultChapters(bundle, opts);
  const quizQuestions =
    opts.quizQuestions && opts.quizQuestions.length > 0
      ? opts.quizQuestions
      : buildDefaultQuizQuestions(bundle, locale);

  const zipFiles: Record<string, Uint8Array> = {};

  // 1. Bundle supplied chapter/main videos
  if (opts.chapters && opts.chapters.length > 0) {
    for (let i = 0; i < opts.chapters.length; i++) {
      const src = opts.chapters[i] as ScormChapterInput;
      const dest = chapters[i]?.videoRelPath;
      if (src.videoPath && dest) {
        zipFiles[dest] = new Uint8Array(await fs.readFile(path.resolve(src.videoPath)));
      }
    }
  } else if (opts.videoPath && chapters[0]?.videoRelPath) {
    zipFiles[chapters[0].videoRelPath] = new Uint8Array(
      await fs.readFile(path.resolve(opts.videoPath)),
    );
  }

  // 2. Bundle interactive walkthrough steps + frame images
  const steps: Array<{
    stepNumber: number;
    description: string;
    xPercent: number;
    yPercent: number;
    imageRelPath: string;
  }> = [];
  const copiedFrames = new Set<string>();
  let stepNum = 0;

  for (const action of bundle.timeline.actionEvents) {
    if (!isInteractiveStepAction(action)) continue;
    stepNum++;
    const frame = findFrameAtTimestamp(bundle.manifest.frames, action.timestampMs);
    if (!frame) continue;

    const frameRel = `assets/frames/${path.basename(frame.path)}`;
    if (!copiedFrames.has(frameRel)) {
      zipFiles[frameRel] = new Uint8Array(
        await fs.readFile(path.join(bundle.sceneDir, frame.path)),
      );
      copiedFrames.add(frameRel);
    }

    const coords = resolveActionCoordinates(action, bundle);
    steps.push({
      stepNumber: stepNum,
      description: formatLocalizedActionDescription(action, locale),
      xPercent: Math.round((coords.x / frame.width) * 10000) / 100,
      yPercent: Math.round((coords.y / frame.height) * 10000) / 100,
      imageRelPath: frameRel,
    });
  }

  // Ensure at least frame 0 is included even if there were no action events
  if (copiedFrames.size === 0 && bundle.manifest.frames[0]) {
    const f0 = bundle.manifest.frames[0];
    const rel = `assets/frames/${path.basename(f0.path)}`;
    zipFiles[rel] = new Uint8Array(await fs.readFile(path.join(bundle.sceneDir, f0.path)));
  }

  // 3. Bundle WebVTT captions from timeline.captions or manifest.tracks.captions
  const captionTracks: Array<{ locale: string; vttRelPath: string }> = [];
  for (const [capLocale, segments] of Object.entries(bundle.timeline.captions)) {
    if (segments.length === 0) continue;
    const vttRel = `captions/captions-${capLocale}.vtt`;
    zipFiles[vttRel] = strToU8(formatCaptionsToVtt(segments));
    captionTracks.push({ locale: capLocale, vttRelPath: vttRel });
  }
  for (const track of bundle.manifest.tracks.captions) {
    if (track.vttPath && !captionTracks.some((c) => c.locale === track.locale)) {
      const absVtt = path.join(bundle.sceneDir, track.vttPath);
      const vttRel = `captions/captions-${track.locale}.vtt`;
      const rawVtt = await fs.readFile(absVtt).catch(() => null);
      if (rawVtt) {
        zipFiles[vttRel] = new Uint8Array(rawVtt);
        captionTracks.push({ locale: track.locale, vttRelPath: vttRel });
      }
    }
  }

  // 4. Player HTML/CSS/JS + SCORM/xAPI runtime
  zipFiles["assets/scorm-runtime.js"] = strToU8(SCORM_RUNTIME_JS);
  zipFiles["assets/player.css"] = strToU8(PLAYER_CSS);
  zipFiles["assets/player.js"] = strToU8(PLAYER_JS);
  zipFiles["index.html"] = strToU8(
    buildPlayerHtml(
      {
        courseId,
        title,
        description,
        masteryScore,
        chapters,
        steps,
        captionTracks,
        quizQuestions,
      },
      title,
      locale,
    ),
  );

  // 5. Manifests (`imsmanifest.xml` and optional `tincan.xml`)
  const resourceFiles = Object.keys(zipFiles).sort();
  zipFiles["imsmanifest.xml"] = strToU8(
    buildImsManifestXml({
      courseId,
      title,
      standard,
      masteryScore,
      chapters,
      resourceFiles,
    }),
  );

  if (standard === "xapi" || opts.includeTinCanXml) {
    zipFiles["tincan.xml"] = strToU8(
      buildTinCanXml({
        courseId,
        title,
        description,
        locale,
      }),
    );
  }

  const zipped = zipSync(zipFiles, { level: 6 });
  await fs.writeFile(resolvedZipPath, zipped);

  const entries = Object.keys(zipFiles).sort();
  return {
    zipPath: resolvedZipPath,
    standard,
    courseId,
    entryCount: entries.length,
    entries,
    chapterCount: chapters.length,
    quizCount: quizQuestions.length,
  };
}
