import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";
import { PRODUCT_VERSION } from "@astrake/recorder-shared";

export const DEMO_APP_FIXTURE_INFO = {
  name: "demo-app",
  productVersion: PRODUCT_VERSION,
} as const;

export interface DemoAppStartOptions {
  host?: string;
  port?: number;
}

export interface DemoAppServer {
  url: string;
  host: string;
  port: number;
  close: () => Promise<void>;
}

const AUTOCOMPLETE_ITEMS = [
  { id: "alpha", label: "Alpha Studio", category: "Workspace" },
  { id: "beta", label: "Beta Analytics", category: "Reporting" },
  { id: "gamma", label: "Gamma Capture", category: "Recording" },
  { id: "delta", label: "Delta Pipeline", category: "Automation" },
];

function renderDemoAppHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Astrake Recorder Demo App</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0f172a;
      --panel: #1e293b;
      --border: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --danger: #f87171;
      --success: #34d399;
    }
    html:not(.dark) {
      --bg: #f8fafc;
      --panel: #ffffff;
      --border: #cbd5e1;
      --text: #0f172a;
      --muted: #475569;
      --accent: #0284c7;
      --danger: #dc2626;
      --success: #059669;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 24px;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
    }
    nav { display: flex; gap: 10px; }
    nav button, button {
      background: var(--accent);
      color: #082f49;
      border: none;
      border-radius: 6px;
      padding: 8px 14px;
      font-weight: 600;
      cursor: pointer;
    }
    button.secondary {
      background: transparent;
      color: var(--text);
      border: 1px solid var(--border);
    }
    button.danger {
      background: var(--danger);
      color: #ffffff;
    }
    main {
      max-width: 960px;
      margin: 24px auto;
      padding: 0 20px 80px;
      display: grid;
      gap: 20px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 20px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 16px;
    }
    label {
      display: block;
      font-size: 13px;
      color: var(--muted);
      margin-bottom: 6px;
    }
    input, textarea, select {
      width: 100%;
      padding: 9px 11px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
    }
    .row { display: flex; gap: 10px; align-items: center; }
    .popover {
      margin-top: 6px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--panel);
      padding: 8px;
      display: none;
      flex-direction: column;
      gap: 4px;
    }
    .popover.open { display: flex; }
    .option-item {
      text-align: left;
      background: transparent;
      color: var(--text);
      padding: 7px 10px;
      border-radius: 5px;
    }
    .option-item:hover { background: rgba(56, 189, 248, 0.16); }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(2, 6, 23, 0.7);
      display: none;
      align-items: center;
      justify-content: center;
      z-index: 100;
    }
    .modal-backdrop.open { display: flex; }
    .modal-card {
      width: 420px;
      max-width: calc(100vw - 32px);
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 20px;
    }
    .cal-grid {
      display: grid;
      grid-template-columns: repeat(7, 1fr);
      gap: 4px;
      margin-top: 8px;
    }
    .cal-day {
      padding: 6px 0;
      font-size: 12px;
      background: transparent;
      color: var(--text);
      border: 1px solid var(--border);
    }
    .keypad {
      display: grid;
      grid-template-columns: repeat(5, 42px);
      gap: 6px;
      margin-top: 8px;
    }
    .status {
      margin-top: 10px;
      font-size: 13px;
      color: var(--success);
    }
    .hidden { display: none; }
    .spacer { height: 420px; }
  </style>
</head>
<body>
  <div id="app">
    <header>
      <strong>Astrake Demo App</strong>
      <nav aria-label="Main navigation">
        <button id="nav-home" type="button" class="secondary" data-route="/">Workspace</button>
        <button id="nav-settings" type="button" class="secondary" data-route="/settings">Settings</button>
        <button id="nav-errors" type="button" class="secondary" data-route="/errors">Diagnostics</button>
      </nav>
    </header>

    <main>
      <section id="view-home" data-view="/">
        <div class="card" data-slot="card">
          <h1 id="page-heading">Capture Fixture Workspace</h1>
          <p id="active-route-label">Route: /</p>

          <form id="demo-form" class="grid">
            <div>
              <label for="full-name-input">Full Name</label>
              <input id="full-name-input" name="fullName" type="text" placeholder="Enter full name" />
            </div>

            <div>
              <label for="notes-input">Notes</label>
              <textarea id="notes-input" name="notes" rows="2" placeholder="Session notes"></textarea>
            </div>

            <div>
              <label for="native-role-select">Native Role Select</label>
              <select id="native-role-select" name="nativeRole">
                <option value="viewer">Viewer</option>
                <option value="editor">Editor</option>
                <option value="admin">Administrator</option>
              </select>
            </div>

            <div>
              <label for="custom-role-trigger">Custom Select</label>
              <button id="custom-role-trigger" type="button" role="combobox" aria-expanded="false" class="secondary" style="width:100%;text-align:left;">
                <span id="custom-role-value">Choose department</span>
              </button>
              <div id="custom-role-list" class="popover" role="listbox">
                <button type="button" class="option-item" role="option" data-value="engineering">Engineering</button>
                <button type="button" class="option-item" role="option" data-value="design">Design</button>
                <button type="button" class="option-item" role="option" data-value="operations">Operations</button>
              </div>
            </div>

            <div>
              <label for="autocomplete-trigger">Autocomplete Combobox</label>
              <button id="autocomplete-trigger" type="button" class="secondary" style="width:100%;text-align:left;">
                <span id="autocomplete-value">Select project...</span>
              </button>
              <div id="autocomplete-popover" class="popover">
                <input id="autocomplete-input" data-slot="command-input" type="text" placeholder="Search projects..." />
                <div id="autocomplete-options"></div>
              </div>
            </div>

            <div>
              <label for="pin-input">6-Digit Security PIN</label>
              <input id="pin-input" type="password" inputmode="numeric" maxlength="6" placeholder="000000" />
              <div class="keypad" aria-label="PIN Keypad">
                <button type="button" class="au-pin-key secondary" aria-label="Digit 1">1</button>
                <button type="button" class="au-pin-key secondary" aria-label="Digit 2">2</button>
                <button type="button" class="au-pin-key secondary" aria-label="Digit 3">3</button>
                <button type="button" class="au-pin-key secondary" aria-label="Digit 4">4</button>
                <button type="button" class="au-pin-key secondary" aria-label="Digit 5">5</button>
                <button type="button" class="au-pin-key secondary" aria-label="Digit 6">6</button>
                <button type="button" class="au-pin-key secondary" aria-label="Digit 7">7</button>
                <button type="button" class="au-pin-key secondary" aria-label="Digit 8">8</button>
                <button type="button" class="au-pin-key secondary" aria-label="Digit 9">9</button>
                <button type="button" class="au-pin-key secondary" aria-label="Digit 0">0</button>
              </div>
            </div>

            <div id="date-picker-root">
              <label for="date-input">Scheduled Date</label>
              <div class="row">
                <input id="date-input" type="text" inputmode="numeric" placeholder="DD/MM/YYYY" />
                <button id="open-calendar-btn" type="button" class="secondary" aria-label="Open Calendar">Cal</button>
              </div>
              <div id="calendar-popover" class="popover" data-slot="calendar">
                <div class="row">
                  <select id="cal-month" data-slot="native-select" aria-label="Month"></select>
                  <select id="cal-year" data-slot="native-select" aria-label="Year"></select>
                </div>
                <div id="cal-days" class="cal-grid"></div>
              </div>
            </div>

            <div>
              <label for="attachment-input">Attachment Upload</label>
              <input id="attachment-input" type="file" />
              <div id="upload-status" class="status"></div>
            </div>

            <div style="grid-column: 1 / -1;" class="row">
              <button id="submit-form-btn" type="submit">Submit</button>
              <button id="open-modal-btn" type="button" class="secondary">Open Modal</button>
              <button id="hover-target" type="button" class="secondary">Hover Target</button>
              <span id="hover-tooltip" class="hidden" style="color:var(--accent);font-size:13px;">Tooltip active</span>
            </div>
          </form>
          <div id="form-status" class="status"></div>
        </div>

        <div class="spacer"></div>
        <div id="scroll-target" class="card">
          <h2>Bottom Section</h2>
          <p id="bottom-text">Reached bottom scroll target.</p>
        </div>
      </section>

      <section id="view-settings" data-view="/settings" class="card hidden">
        <h2>Settings View</h2>
        <p id="settings-copy">Workspace preferences configured.</p>
      </section>

      <section id="view-errors" data-view="/errors" class="card hidden">
        <h2>Error Trigger Diagnostics</h2>
        <div class="row">
          <button id="btn-trigger-http-error" type="button" class="danger">Trigger HTTP 500</button>
          <button id="btn-trigger-console-error" type="button" class="danger">Trigger Console Error</button>
          <button id="btn-trigger-page-error" type="button" class="danger">Trigger Page Error</button>
        </div>
        <div id="error-status" class="status"></div>
      </section>
    </main>
  </div>

  <div id="demo-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="modal-title">
    <div class="modal-card">
      <h3 id="modal-title">Confirm Action</h3>
      <label for="modal-note-input">Modal Note</label>
      <input id="modal-note-input" type="text" placeholder="Optional note" />
      <div class="row" style="margin-top:14px;justify-content:flex-end;">
        <button id="close-modal-btn" type="button" class="secondary">Cancel</button>
        <button id="confirm-modal-btn" type="button">Confirm</button>
      </div>
    </div>
  </div>

  <script>
    (function () {
      const items = ${JSON.stringify(AUTOCOMPLETE_ITEMS)};

      function setRoute(path, push = true) {
        if (push && window.location.pathname !== path) {
          window.history.pushState({}, "", path);
        }
        document.querySelectorAll("[data-view]").forEach((el) => {
          el.classList.toggle("hidden", el.getAttribute("data-view") !== path);
        });
        const lbl = document.getElementById("active-route-label");
        if (lbl) lbl.textContent = "Route: " + path;
      }

      document.querySelectorAll("nav button[data-route]").forEach((btn) => {
        btn.addEventListener("click", () => {
          setRoute(btn.getAttribute("data-route") || "/", true);
        });
      });
      window.addEventListener("popstate", () => setRoute(window.location.pathname || "/", false));

      // Custom select
      const customTrigger = document.getElementById("custom-role-trigger");
      const customList = document.getElementById("custom-role-list");
      const customValue = document.getElementById("custom-role-value");
      customTrigger.addEventListener("click", () => {
        const open = customList.classList.toggle("open");
        customTrigger.setAttribute("aria-expanded", String(open));
      });
      customList.querySelectorAll("[role='option']").forEach((opt) => {
        opt.addEventListener("click", () => {
          customValue.textContent = opt.textContent || "";
          customList.classList.remove("open");
          customTrigger.setAttribute("aria-expanded", "false");
        });
      });

      // Autocomplete combobox
      const acTrigger = document.getElementById("autocomplete-trigger");
      const acPopover = document.getElementById("autocomplete-popover");
      const acInput = document.getElementById("autocomplete-input");
      const acOptions = document.getElementById("autocomplete-options");
      const acValue = document.getElementById("autocomplete-value");

      function renderAcOptions(query) {
        const q = String(query || "").trim().toLowerCase();
        acOptions.innerHTML = "";
        const filtered = items.filter((item) => !q || item.label.toLowerCase().includes(q));
        for (const item of filtered) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "option-item";
          btn.setAttribute("role", "option");
          btn.setAttribute("data-slot", "command-item");
          btn.textContent = item.label;
          btn.addEventListener("click", () => {
            acValue.textContent = item.label;
            acPopover.classList.remove("open");
          });
          acOptions.appendChild(btn);
        }
      }

      acTrigger.addEventListener("click", () => {
        const isOpen = acPopover.classList.toggle("open");
        if (isOpen) {
          renderAcOptions("");
          acInput.focus();
        }
      });
      acInput.addEventListener("input", () => renderAcOptions(acInput.value));

      // PIN keypad
      const pinInput = document.getElementById("pin-input");
      document.querySelectorAll(".au-pin-key").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (pinInput.value.length < 6) {
            pinInput.value += btn.textContent.trim();
          }
        });
      });

      // DatePicker (typed DDMMYYYY -> DD/MM/YYYY + calendar popover)
      const dateInput = document.getElementById("date-input");
      const calBtn = document.getElementById("open-calendar-btn");
      const calPopover = document.getElementById("calendar-popover");
      const calMonth = document.getElementById("cal-month");
      const calYear = document.getElementById("cal-year");
      const calDays = document.getElementById("cal-days");

      dateInput.addEventListener("input", () => {
        const digits = dateInput.value.replace(/\\D/g, "").slice(0, 8);
        let formatted = digits;
        if (digits.length > 4) {
          formatted = digits.slice(0, 2) + "/" + digits.slice(2, 4) + "/" + digits.slice(4);
        } else if (digits.length > 2) {
          formatted = digits.slice(0, 2) + "/" + digits.slice(2);
        }
        dateInput.value = formatted;
      });

      for (let m = 1; m <= 12; m++) {
        const opt = document.createElement("option");
        opt.value = String(m);
        opt.textContent = String(m).padStart(2, "0");
        calMonth.appendChild(opt);
      }
      const now = new Date();
      for (let y = now.getUTCFullYear() - 5; y <= now.getUTCFullYear() + 5; y++) {
        const opt = document.createElement("option");
        opt.value = String(y);
        opt.textContent = String(y);
        calYear.appendChild(opt);
      }
      calMonth.value = String(now.getUTCMonth() + 1);
      calYear.value = String(now.getUTCFullYear());

      function renderCalendarDays() {
        const y = Number(calYear.value);
        const m = Number(calMonth.value);
        const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
        calDays.innerHTML = "";
        for (let d = 1; d <= daysInMonth; d++) {
          const mm = String(m).padStart(2, "0");
          const dd = String(d).padStart(2, "0");
          const iso = y + "-" + mm + "-" + dd;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "cal-day";
          btn.setAttribute("data-slot", "calendar-cell-trigger");
          btn.setAttribute("data-value", iso);
          btn.textContent = String(d);
          btn.addEventListener("click", () => {
            dateInput.value = dd + "/" + mm + "/" + y;
            calPopover.classList.remove("open");
          });
          calDays.appendChild(btn);
        }
      }
      calMonth.addEventListener("change", renderCalendarDays);
      calYear.addEventListener("change", renderCalendarDays);
      calBtn.addEventListener("click", () => {
        const open = calPopover.classList.toggle("open");
        if (open) renderCalendarDays();
      });

      // File upload
      const fileInput = document.getElementById("attachment-input");
      const uploadStatus = document.getElementById("upload-status");
      fileInput.addEventListener("change", () => {
        const names = Array.from(fileInput.files || []).map((f) => f.name);
        uploadStatus.textContent = names.length ? "Uploaded: " + names.join(", ") : "";
      });

      // Modal
      const modal = document.getElementById("demo-modal");
      document.getElementById("open-modal-btn").addEventListener("click", () => modal.classList.add("open"));
      document.getElementById("close-modal-btn").addEventListener("click", () => modal.classList.remove("open"));
      document.getElementById("confirm-modal-btn").addEventListener("click", () => {
        modal.classList.remove("open");
        document.getElementById("form-status").textContent = "Modal confirmed";
      });

      // Hover
      const hoverTarget = document.getElementById("hover-target");
      const hoverTooltip = document.getElementById("hover-tooltip");
      hoverTarget.addEventListener("mouseenter", () => hoverTooltip.classList.remove("hidden"));
      hoverTarget.addEventListener("mouseleave", () => hoverTooltip.classList.add("hidden"));

      // Submit
      document.getElementById("demo-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const payload = {
          fullName: document.getElementById("full-name-input").value,
          notes: document.getElementById("notes-input").value,
          nativeRole: document.getElementById("native-role-select").value,
          customRole: customValue.textContent,
          project: acValue.textContent,
          pinLength: pinInput.value.length,
          date: dateInput.value,
        };
        const res = await fetch("/api/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        document.getElementById("form-status").textContent = "Submitted: " + (data.received?.fullName || "ok");
      });

      // Deliberate error triggers
      document.getElementById("btn-trigger-http-error").addEventListener("click", async () => {
        const res = await fetch("/api/error-500");
        document.getElementById("error-status").textContent = "HTTP " + res.status;
      });
      document.getElementById("btn-trigger-console-error").addEventListener("click", () => {
        console.error("Deliberate demo-app console error");
        document.getElementById("error-status").textContent = "Console error emitted";
      });
      document.getElementById("btn-trigger-page-error").addEventListener("click", () => {
        setTimeout(() => {
          throw new Error("Deliberate demo-app uncaught pageerror");
        }, 0);
      });

      // Query param deliberate triggers (for initial-load gate tests)
      const params = new URLSearchParams(window.location.search);
      if (params.get("triggerConsoleError") === "1") {
        console.error("Deliberate query console error");
      }
      if (params.get("triggerPageError") === "1") {
        setTimeout(() => {
          throw new Error("Deliberate query uncaught pageerror");
        }, 0);
      }
      if (params.get("triggerHttpError") === "1") {
        void fetch("/api/error-500");
      }

      const initialPath = window.location.pathname;
      if (initialPath === "/settings" || initialPath === "/errors") {
        setRoute(initialPath, false);
      } else {
        setRoute("/", false);
      }
    })();
  </script>
</body>
</html>`;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Starts a self-contained local HTTP demo-app server on an ephemeral loopback port (`127.0.0.1:0` by default).
 */
export async function startDemoAppServer(
  options: DemoAppStartOptions = {},
): Promise<DemoAppServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const html = renderDemoAppHtml();
  const sockets = new Set<Socket>();

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const parsed = new URL(req.url ?? "/", `http://${host}`);
    const pathname = parsed.pathname;

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true, version: PRODUCT_VERSION });
      return;
    }

    if (method === "GET" && pathname === "/api/items") {
      const q = (parsed.searchParams.get("q") ?? "").trim().toLowerCase();
      const filtered = AUTOCOMPLETE_ITEMS.filter(
        (item) => !q || item.label.toLowerCase().includes(q),
      );
      sendJson(res, 200, { items: filtered });
      return;
    }

    if (method === "POST" && pathname === "/api/submit") {
      const raw = await readRequestBody(req);
      let received: unknown = null;
      try {
        received = raw ? JSON.parse(raw) : null;
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid JSON payload" });
        return;
      }
      sendJson(res, 200, { ok: true, received });
      return;
    }

    if (pathname === "/api/error-500" || pathname === "/error-trigger") {
      sendJson(res, 500, { ok: false, error: "Deliberate HTTP 500 error route" });
      return;
    }

    if (
      method === "GET" &&
      (pathname === "/" || pathname === "/settings" || pathname === "/errors")
    ) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(html),
      });
      res.end(html);
      return;
    }

    sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo | null;
  if (!addr) {
    throw new Error("Demo app server failed to bind an address");
  }

  return {
    host,
    port: addr.port,
    url: `http://${host}:${addr.port}`,
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
