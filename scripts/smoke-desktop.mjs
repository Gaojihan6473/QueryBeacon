import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

const ROOT = process.cwd();
const EXE_PATH = process.env.QB_SMOKE_EXE
  ? path.resolve(process.env.QB_SMOKE_EXE)
  : path.join(ROOT, "src-tauri", "target", "release", "querybeacon.exe");
const CDP_PORT = Number(process.env.QB_SMOKE_PORT || 19222);

function parseScreenshotDir() {
  const arg = process.argv.find((a) => a.startsWith("--screenshots="));
  return arg ? arg.slice("--screenshots=".length) : null;
}

const SCREENSHOT_DIR = parseScreenshotDir();
const DOCK_COMPOSITOR_STATE = process.argv.find((arg) => arg.startsWith("--dock-compositor="))?.split("=")[1];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, { timeoutMs = 10_000, intervalMs = 150, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  const detail = lastErr ? ` (${String(lastErr)})` : "";
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${detail}`);
}

async function listTargets() {
  const resp = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  if (!resp.ok) throw new Error(`CDP HTTP ${resp.status}`);
  return await resp.json();
}

function findWindowTarget(targets, windowName) {
  return targets.find(
    (t) =>
      t.type === "page" &&
      typeof t.url === "string" &&
      t.url.includes(`window=${windowName}`),
  );
}

function verifyDesktopDock({ scale, frames, pointerError }) {
  if (pointerError) throw new Error(pointerError);
  const firstEdge = frames.findIndex((frame) => frame.edgeVisible);
  const width = 26 * scale;
  const before = frames[firstEdge - 1];
  const after = frames[firstEdge];
  const maxColorChange = (a, b) => Math.max(...a.map((value, index) => Math.abs(value - b[index])));
  if (!before?.splashVisible || !after || after.splashVisible ||
      Math.abs(before.width - width) > 3 || Math.abs(after.width - width) > 3 ||
      maxColorChange(before.core, after.core) > 3 || maxColorChange(before.shadow, after.shadow) > 7 ||
      frames.slice(firstEdge, firstEdge + 4).some((frame) => maxColorChange(frame.core, after.core) > 16)) {
    throw new Error(`Desktop handoff changed the silhouette or shadow: ${JSON.stringify({
      scale, before, after, next: frames.slice(firstEdge + 1, firstEdge + 4),
    })}`);
  }
  return { scale, beforeWidth: before.width, afterWidth: after.width, frames: frames.length };
}

class CdpSession {
  constructor(wsUrl, label) {
    this.wsUrl = wsUrl;
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
    this.errors = [];
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`WS connect timeout: ${this.label}`)), 5000);
      this.ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`WS error (${this.label}): ${err?.message || "unknown"}`));
      });
    });

    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
        return;
      }

      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails;
        const text =
          details?.exception?.description ||
          details?.exception?.value ||
          details?.text ||
          "Uncaught JS exception";
        this.errors.push(`[${this.label}] exception: ${String(text)}`);
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const text = (msg.params.args || [])
          .map((a) => a.value ?? a.description ?? "")
          .join(" ");
        this.errors.push(`[${this.label}] console.error: ${text}`);
      }
    });

    await this.send("Runtime.enable");
    await this.send("Page.enable");
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timeout: ${method} (${this.label})`));
      }, 8000);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression: `(async () => { return (${expression}); })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Eval exception in ${this.label}: ${
          res.exceptionDetails.exception?.description || res.exceptionDetails.text
        }`,
      );
    }
    return res.result?.value;
  }

  async screenshot(outFile) {
    if (!SCREENSHOT_DIR) return;
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const res = await this.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SCREENSHOT_DIR, outFile), Buffer.from(res.data, "base64"));
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function run() {
  if (!fs.existsSync(EXE_PATH)) {
    const hint = process.env.QB_SMOKE_EXE
      ? "Check the QB_SMOKE_EXE path."
      : 'Run "pnpm build:desktop" first.';
    throw new Error(`Release binary not found: ${EXE_PATH}. ${hint}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qb-smoke-"));
  const webviewDir = path.join(tmpDir, "webview2");
  fs.mkdirSync(webviewDir, { recursive: true });

  let child;
  let compositorFixture;
  const sessions = [];
  const allErrors = [];
  const dbPath = path.join(tmpDir, "querybeacon.db");
  const staleDraftText = "14 天前未动待沉降草稿";

  const launchApp = (browserArgs = `--remote-debugging-port=${CDP_PORT}`) => spawn(EXE_PATH, [], {
    cwd: ROOT,
    stdio: "ignore",
    env: {
      ...process.env,
      QUERYBEACON_TEST_DATA_DIR: tmpDir,
      WEBVIEW2_USER_DATA_FOLDER: webviewDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: browserArgs,
    },
  });

  const stopApp = () => {
    if (!child?.pid) return;
    try {
      execFileSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" });
    } catch {
      // The process may already have exited.
    }
    child = undefined;
  };

  const attach = async (target, label) => {
    const s = new CdpSession(target.webSocketDebuggerUrl, label);
    await s.connect();
    sessions.push(s);
    return s;
  };

  const withNativeCaptureFixture = async ({ name, doubleAlt = false, noSelection = false }, check) => {
    const readyPath = path.join(tmpDir, `${name}-fixture.ready`);
    const fixture = spawn("powershell.exe", [
      "-NoProfile", "-STA", "-File", path.join(ROOT, "scripts", "smoke-l1-fixture.ps1"),
      "-ReadyPath", readyPath, ...(doubleAlt ? ["-DoubleAlt"] : []),
      ...(noSelection ? ["-NoSelection"] : []),
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let fixtureError = "";
    fixture.stderr.setEncoding("utf8");
    fixture.stderr.on("data", (chunk) => { fixtureError += chunk; });
    fixture.on("error", (error) => { fixtureError += error.message; });
    try {
      await waitFor(() => fs.existsSync(readyPath), {
        timeoutMs: 9_000, label: "foreground native text selection fixture",
      });
      await check();
    } catch (error) {
      throw new Error(`${error.message}${fixtureError ? `\n${fixtureError}` : ""}`, { cause: error });
    } finally {
      fixture.kill();
    }
  };

  try {
    if (!process.argv.includes("--dock-only")) {
      // Initialize the database before inserting the draft the startup sweep should settle.
      child = launchApp("");
      await waitFor(() => {
        if (!fs.existsSync(dbPath)) return false;
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          db.prepare("SELECT pre_trash_status FROM beacons LIMIT 0").all();
          return true;
        } finally {
          db.close();
        }
      }, { timeoutMs: 15_000, label: "isolated database schema for startup settlement fixture" });
      stopApp();
      const db = new DatabaseSync(dbPath);
      try {
        const now = Date.now();
        db.prepare(`INSERT INTO beacons (uuid, raw_input, input_mode, context_source, source_app,
          source_title, status, created_at, reviewed_at, expires_at)
          VALUES ('smoke-stale-draft', ?, 'normal', 'None', '', '', 'ready', ?, ?, ?)`)
          .run(staleDraftText, now - 15 * 86_400_000, now - 14 * 86_400_000, now - 60_000);
      } finally {
        db.close();
      }
    }

    const compositorResult = path.join(tmpDir, "dock-compositor.json");
    let compositorError = "";
    if (DOCK_COMPOSITOR_STATE) {
      const readyPath = path.join(tmpDir, "dock-compositor.ready");
      compositorFixture = spawn("powershell.exe", [
        "-NoProfile", "-STA", "-File", path.join(ROOT, "scripts", "smoke-dock-compositor.ps1"),
        "-ReadyPath", readyPath, "-ResultPath", compositorResult,
      ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      compositorFixture.stderr.setEncoding("utf8");
      compositorFixture.stderr.on("data", (chunk) => { compositorError += chunk; });
      await waitFor(() => fs.existsSync(readyPath), {
        timeoutMs: 9_000, label: "synthetic Windows desktop background for the dock",
      }).catch((error) => { throw new Error(`${error.message}\n${compositorError}`, { cause: error }); });
    }

    console.log(`[smoke] Launching isolated Release binary (CDP port ${CDP_PORT})...`);
    child = launchApp();

    // 1. 等待基础常驻窗口就绪
    const { edgeTarget, captureTarget } = await waitFor(
      async () => {
        const targets = await listTargets();
        const e = findWindowTarget(targets, "edge");
        const c = findWindowTarget(targets, "capture");
        if (e && c) return { edgeTarget: e, captureTarget: c };
        return null;
      },
      { timeoutMs: 15_000, label: "edge & capture CDP targets" },
    );
    console.log("[smoke] Core windows detected (beacon-edge, beacon-capture).");

    const edge = await attach(edgeTarget, "edge");
    const capture = await attach(captureTarget, "capture");
    const emitEdge = (event, payload) => edge.evalJson(`window.__TAURI_INTERNALS__.invoke('plugin:event|emit_to', ${JSON.stringify({
      target: { kind: "AnyLabel", label: "beacon-edge" }, event, payload,
    })})`);
    if (DOCK_COMPOSITOR_STATE === "lit" || DOCK_COMPOSITOR_STATE === "hovered") {
      const willHover = DOCK_COMPOSITOR_STATE === "hovered";
      await waitFor(() => edge.evalJson(`Boolean(document.querySelector('.qb-dock-tab[data-docked="false"]'))`), {
        timeoutMs: 1_500, label: "stationary edge pose before the startup handoff",
      });
      await emitEdge("beacon:edge-state", { visualState: "revealed", readyCount: 2, estimatedMinutes: 1, capturePaused: false });
      await emitEdge("beacon:edge-hover", willHover);
    }
    const startupMotion = await waitFor(
      () => edge.evalJson(`document.querySelector('.qb-dock-tab') && {
        reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      }`),
      { timeoutMs: 4_000, intervalMs: 25, label: "edge document is ready for the startup animation check" },
    );
    if (!startupMotion.reduced) {
      const splashTarget = await waitFor(
        async () => findWindowTarget(await listTargets(), "splash"),
        { timeoutMs: 4_000, intervalMs: 25, label: "splash animation target" },
      );
      const splash = await attach(splashTarget, "splash");
      await waitFor(
        () => splash.evalJson(`Boolean(document.querySelector('.qb-splash-carrier'))`),
        { timeoutMs: 3_000, intervalMs: 25, label: "splash document is ready for animation sampling" },
      );
      const landing = await splash.evalJson(`(async () => {
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        let flight;
        while (!flight) {
          await frame();
          flight = document.querySelector('.qb-splash-carrier')?.getAnimations()
            .find((animation) => animation.animationName === 'qbSplashFly');
        }
        const card = document.querySelector('.qb-splash-card');
        const mark = card.querySelector('svg');
        const morph = card.getAnimations().find((animation) => animation.animationName === 'qbSplashCardMorph');
        const markMorph = mark.getAnimations().find((animation) => animation.animationName === 'qbSplashMarkMorph');
        const synchronized = [morph, markMorph].every((animation) => {
          const timing = animation?.effect.getTiming();
          const flightTiming = flight.effect.getTiming();
          return timing?.delay === flightTiming.delay && timing.duration === flightTiming.duration;
        });
        let clippedBeforeArrival = false;
        let arrivedWithFullMark = false;
        const sample = () => {
          const cardBox = card.getBoundingClientRect();
          const markBox = mark.getBoundingClientRect();
          const gap = innerWidth - cardBox.right;
          const fullMark = markBox.right <= cardBox.right + 0.5;
          clippedBeforeArrival ||= gap > 1 && !fullMark;
          arrivedWithFullMark ||= Math.abs(gap) <= 1 && fullMark;
          if (flight.playState !== 'finished') requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        await flight.finished;
        const rect = card.getBoundingClientRect();
        return { width: rect.width, height: rect.height, rightGap: innerWidth - rect.right,
          markCount: card.querySelectorAll('svg').length, synchronized, clippedBeforeArrival, arrivedWithFullMark };
      })()`);
      if (Math.abs(landing.width - 26) > 1 || Math.abs(landing.height - 48) > 1 ||
          Math.abs(landing.rightGap) > 1 || landing.markCount !== 1 || !landing.synchronized ||
          landing.clippedBeforeArrival || !landing.arrivedWithFullMark) {
        throw new Error(`Splash did not land flush at the dock geometry: ${JSON.stringify(landing)}`);
      }
      console.log("[smoke] The splash card and its single mark land together at the right-edge dock.");
    }
    await capture.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });

    // 等待开场动画结束（splash 窗口自动关闭，最多 6s）
    await waitFor(
      async () => {
        const targets = await listTargets();
        return !findWindowTarget(targets, "splash");
      },
      { timeoutMs: 6_500, label: "splash window handoff & close" },
    );
    console.log("[smoke] Splash handoff completed cleanly.");

    if (DOCK_COMPOSITOR_STATE) {
      const expectedWidth = { idle: 26, lit: 34, hovered: 49 }[DOCK_COMPOSITOR_STATE];
      await waitFor(() => edge.evalJson(`(() => {
        const dock = document.querySelector('.qb-dock-tab[data-docked="true"]');
        return dock && Math.abs(dock.getBoundingClientRect().width - ${expectedWidth}) < 1;
      })()`), { timeoutMs: 3_000, label: `edge restores ${DOCK_COMPOSITOR_STATE} state after handoff` });
      await waitFor(() => fs.existsSync(compositorResult), {
        timeoutMs: 10_000, label: "composited desktop frames and physical pointer input after the dock handoff",
      }).catch((error) => { throw new Error(`${error.message}\n${compositorError}`, { cause: error }); });
      const measured = verifyDesktopDock(JSON.parse(fs.readFileSync(compositorResult, "utf8")));
      console.log(`[smoke] Desktop composition (${DOCK_COMPOSITOR_STATE}): ${JSON.stringify(measured)}`);
      console.log("[smoke] Real pointer entry, exit and re-entry follow the dock passthrough without hiding it.");
      const liveState = await edge.evalJson(`window.__TAURI_INTERNALS__.invoke('get_edge_state')`);
      await emitEdge("beacon:edge-state", liveState);
      await emitEdge("beacon:edge-hover", false);
    }

    // 2. 验证停靠小块已挂载且零报错
    const edgeButtonExists = await waitFor(
      () => edge.evalJson(`Boolean(document.querySelector('button[data-docked="true"][aria-label*="停靠小块"]:not(.qb-dock-pulse)'))`),
      { timeoutMs: 5_000, label: "edge dock button mount" },
    );
    if (!edgeButtonExists) throw new Error("Edge dock button failed to mount");
    await waitFor(
      () => capture.evalJson(`Boolean(document.querySelector('.qb-bubble-shell textarea'))`),
      { timeoutMs: 5_000, label: "capture input mount" },
    );

    // 2.5 验证右缘停靠耳片悬停轻圆微钮（D1：24×24、无文字提示气泡、亮灯态显示 5px 暖光点）
    const originalEdgeState = await edge.evalJson(`window.__TAURI_INTERNALS__.invoke('get_edge_state')`);
    await emitEdge("beacon:edge-state", {
      visualState: "idle",
      readyCount: 0,
      estimatedMinutes: 0,
      capturePaused: false,
    });
    await emitEdge("beacon:edge-hover", true);
    await waitFor(
      () => edge.evalJson(`(() => {
        const btn = document.querySelector('button[data-edge-panel-btn="true"]');
        if (!btn) return false;
        const rect = btn.getBoundingClientRect();
        const style = getComputedStyle(btn);
        return Math.abs(rect.width - 24) < 1.5
          && Math.abs(rect.height - 24) < 1.5
          && parseFloat(style.opacity) > 0.9
          && style.pointerEvents !== "none"
          && btn.innerText.trim() === ""
          && !btn.hasAttribute("title")
          && btn.querySelectorAll("span").length === 0;
      })()`),
      { timeoutMs: 3_000, label: "edge D1 panel button appears cleanly on unlit hover without text tooltip" },
    );
    await emitEdge("beacon:edge-state", {
      visualState: "revealed",
      readyCount: 2,
      estimatedMinutes: 1,
      capturePaused: false,
    });
    await waitFor(
      () => edge.evalJson(`(() => {
        const btn = document.querySelector('button[data-edge-panel-btn="true"]');
        const dot = btn?.querySelector('span');
        if (!dot) return false;
        const rect = dot.getBoundingClientRect();
        return Math.abs(rect.width - 5) < 1.5 && Math.abs(rect.height - 5) < 1.5;
      })()`),
      { timeoutMs: 3_000, label: "edge D1 panel button displays 5px amber dot when lit" },
    );
    await emitEdge("beacon:edge-hover", false);
    await emitEdge("beacon:edge-state", originalEdgeState);
    await waitFor(
      () => edge.evalJson(`(() => {
        const btn = document.querySelector('button[data-edge-panel-btn="true"]');
        return Boolean(btn) && getComputedStyle(btn).pointerEvents === "none";
      })()`),
      { timeoutMs: 3_000, label: "edge D1 panel button hides after hover exit" },
    );
    console.log("[smoke] Edge D1 panel micro-button verified (24px, tooltip-free, lit dot, hover hide).");

    if (process.argv.includes("--dock-only")) {
      const errors = sessions.flatMap((session) => session.errors);
      if (errors.length) throw new Error(errors.join("\n"));
      console.log("[smoke] PASS — startup and dock verified with zero errors.");
      return;
    }

    // 3. 若首次启动无 API Key 自动弹出了引导设置窗，先验证非白屏再关闭，确保后续测试“从零动态创建主面板”
    let initialReviewTarget = null;
    try {
      initialReviewTarget = await waitFor(
        async () => findWindowTarget(await listTargets(), "review"),
        { timeoutMs: 2_000, intervalMs: 150, label: "optional initial guided review window" },
      );
    } catch {
      initialReviewTarget = null;
    }
    if (initialReviewTarget) {
      const initialReview = await attach(initialReviewTarget, "review-initial");
      const initialText = await waitFor(
        async () => {
          const text = await initialReview.evalJson(`document.body.innerText.trim()`);
          return text.includes("QueryBeacon") ? text : null;
        },
        { timeoutMs: 8_000, label: "initial guided review window render" },
      );
      if (initialText.includes("界面加载出现异常")) {
        throw new Error(`Initial review window hit ErrorBoundary: ${initialText}`);
      }
      console.log("[smoke] Initial guided review window rendered cleanly; closing to test fresh open...");
      await initialReview.evalJson(`(() => {
        const btn = document.querySelector('button[title*="关闭窗口"]');
        if (!btn) throw new Error("Close button missing");
        btn.click();
        return true;
      })()`);
      initialReview.close();
      await waitFor(
        async () => !findWindowTarget(await listTargets(), "review"),
        { timeoutMs: 5_000, label: "initial review window close" },
      );
    }

    const deletedRecordText = "撤销删除冒烟测试记录";
    const deletedRecordNote = "恢复时应保留这条批注";
    const drawerSecondRecord = {
      text: "抽屉留存的第二条正文",
      note: "抽屉第二条批注",
      tags: ["心流", "认知架构", "协作设计", "抽屉标签丁"],
      modules: [{ kind: "analogy", label: "直观类比", content: "测试类比内容" }],
      sourceTitle: "上下文来源示例 - Google Gemini",
      sourceAnchor: "https://example.com",
      imagePath: "attachments/smoke-record-preview.jpg",
    };
    const failedRecordText = "失败状态底栏冒烟测试记录";
    const readyRecords = [
      { text: "已阅提示冒烟测试记录", note: null, tags: [] },
      {
        text: "切换记录的第二条正文",
        note: "第二条的批注",
        tags: ["心流", "认知架构"],
        modules: [{ kind: "analogy", label: "直观类比", content: "测试类比内容" }],
        sourceTitle: "上下文来源示例 - Google Gemini",
        sourceAnchor: "https://example.com",
      },
      { text: "切换记录的第三条正文", note: "第三条的批注", tags: ["协作设计"], imagePath: "attachments/smoke-record-preview.jpg" },
    ];
    // Small local JPEG for selecting a screenshot-only record through both lists.
    fs.mkdirSync(path.join(tmpDir, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, readyRecords[2].imagePath), Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAQABgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAH/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCgI5RAAP/Z",
      "base64",
    ));
    const db = new DatabaseSync(dbPath);
    try {
      const now = Date.now();
      const archivedId = db.prepare(`INSERT INTO beacons (uuid, raw_input, input_mode, context_source, source_app,
        source_title, status, created_at, reviewed_at, expires_at, user_note)
        VALUES ('smoke-delete-undo', ?, 'normal', 'None', '', '', 'archived', ?, ?, ?, ?)`)
        .run(deletedRecordText, now, now, now, deletedRecordNote).lastInsertRowid;
      const archivedSecondId = db.prepare(`INSERT INTO beacons (uuid, raw_input, input_mode, context_source, source_app,
        source_title, source_anchor, status, created_at, analyzed_at, reviewed_at, expires_at, user_note, image_path)
        VALUES ('smoke-drawer-second', ?, 'normal', 'None', '', ?, ?, 'archived', ?, ?, ?, ?, ?, ?)`)
        .run(
          drawerSecondRecord.text,
          drawerSecondRecord.sourceTitle,
          drawerSecondRecord.sourceAnchor,
          now - 500,
          now,
          now,
          now,
          drawerSecondRecord.note,
          drawerSecondRecord.imagePath,
        ).lastInsertRowid;
      db.prepare(`INSERT INTO beacons (uuid, raw_input, input_mode, context_source, source_app,
        source_title, status, created_at, expires_at)
        VALUES ('smoke-failed-footer', ?, 'normal', 'None', '', '', 'failed', ?, ?)`)
        .run(failedRecordText, now - 5000, now + 60_000);
      const insertReady = db.prepare(`INSERT INTO beacons (uuid, raw_input, input_mode, context_source,
        source_app, source_title, source_anchor, status, created_at, analyzed_at, expires_at, user_note, image_path)
        VALUES (?, ?, 'normal', 'None', '', ?, ?, 'ready', ?, ?, ?, ?, ?)`);
      const insertAnalysis = db.prepare(`INSERT INTO beacon_analyses (beacon_id, restored_question, hook_sentence,
        core_insights_json, modules_json, topic_tags_json, model_used, created_at)
        VALUES (?, '测试问题', '测试线索', '[]', ?, ?, 'smoke', ?)`);
      insertAnalysis.run(archivedId, "[]", JSON.stringify(["归档甲", "归档乙", "归档丙", "协作设计"]), now);
      insertAnalysis.run(
        archivedSecondId,
        JSON.stringify(drawerSecondRecord.modules),
        JSON.stringify(drawerSecondRecord.tags),
        now,
      );
      for (const [index, { text, note, tags, modules = [], sourceTitle = "", sourceAnchor = null, imagePath = null }] of readyRecords.entries()) {
        const id = insertReady.run(
          `smoke-ready-${index}`, text, sourceTitle, sourceAnchor,
          now - 1000 * (index + 1), now, now + 60_000, note, imagePath,
        ).lastInsertRowid;
        insertAnalysis.run(id, JSON.stringify(modules), JSON.stringify(tags), now);
      }
    } finally {
      db.close();
    }

    // 4. 从独立 Windows 文本控件读取真实选区，覆盖两个生产入口。
    const verifyNativeSelection = async (label) => {
      let state;
      await waitFor(async () => {
        state = await capture.evalJson(`(() => {
          const preview = document.getElementById('capture-selection-preview');
          return {
            phase: document.querySelector('.qb-bubble-shell')?.className,
            selectionToggle: Boolean(document.querySelector('button[aria-controls="capture-selection-preview"]')),
            hasFixtureText: preview?.textContent.includes('QueryBeacon native selection 49037') ?? false,
          };
        })()`);
        return state.phase?.includes('qb-bubble-open') && state.selectionToggle && state.hasFixtureText;
      }, { timeoutMs: 5_000, label }).catch((error) => {
        throw new Error(`${error.message}. Last capture state: ${JSON.stringify(state)}`, { cause: error });
      });
    };
    await withNativeCaptureFixture({ name: "alt", doubleAlt: true }, async () => {
      await verifyNativeSelection("native selection via the right Alt hook");
      await capture.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, cancelable: true,
      }))`);
      await waitFor(() => capture.evalJson(`!document.querySelector('.qb-bubble-open, .qb-bubble-closing')`), {
        timeoutMs: 3_000, label: "capture closes after native Alt test",
      });
      await sleep(200);
    });
    await withNativeCaptureFixture({ name: "edge" }, async () => {
      await edge.evalJson(`window.__TAURI_INTERNALS__.invoke("open_capture_from_edge")`);
      await verifyNativeSelection("native selection via the edge command");
    });
    console.log("[smoke] Native text selection passed through both capture entry points.");

    // 展开态捕获窗的右上角仍应提供主面板入口。
    let captureState;
    await waitFor(
      async () => {
        captureState = await capture.evalJson(`({
          open: Boolean(document.querySelector('.qb-bubble-open')),
          focused: document.hasFocus(),
          panelButton: Boolean(document.querySelector('button[aria-label="打开主面板"]')),
          escapeButton: Boolean(document.querySelector('button[aria-label="直接问 AI"]')),
          voiceButtonHidden: !document.querySelector('button[aria-label="语音输入"]'),
        })`);
        return captureState.open && captureState.panelButton && captureState.escapeButton;
      },
      { timeoutMs: 5_000, label: "capture bubble open with top-right panel icon" },
    ).catch((error) => {
      throw new Error(`${error.message}. Last capture state: ${JSON.stringify(captureState ?? null)}`, { cause: error });
    });
    await sleep(260);
    await capture.screenshot("smoke_capture.png");
    console.log("[smoke] Capture bubble opened cleanly with top-right main panel icon.");

    // 注入已知的捕获事件，并隔离外部窗口的焦点变化。
    await capture.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    const showCaptureContext = (context, selectionPreviewSpace = 0) => capture.evalJson(`window.__TAURI_INTERNALS__.invoke("plugin:event|emit_to", ${JSON.stringify({
      target: { kind: "AnyLabel", label: "beacon-capture" },
      event: "beacon:capture-opened",
      payload: {
        context: {
          source: "None", contextText: null, selectionCharLen: 0,
          sourceApp: "example.exe", sourceTitle: "示例窗口", sourceAnchor: "https://example.com", openLatencyMs: 0,
          ...context,
        },
        selectionPreviewSpace,
      },
    })})`);
    const captureCardHeight = 106;
    const captureWindowPadding = 24 + 32;
    const resizeCapture = (cardHeight) => capture.evalJson(`window.__TAURI_INTERNALS__.invoke('resize_capture_window', { cardHeight: ${cardHeight} })`);
    // 真实入口可能已经捕获到了桌面选区，先将原生窗口恢复到无选区的高度。
    await resizeCapture(captureCardHeight);
    await showCaptureContext({ hasStagedScreenshot: true });
    await waitFor(
      () => capture.evalJson(`Boolean(document.querySelector('.qb-bubble-open')) &&
        Math.abs(innerHeight - ${captureCardHeight + captureWindowPadding}) <= 2 &&
        document.body.innerText.includes("本地来源 · 示例窗口") &&
        !document.querySelector('button[aria-controls="capture-selection-preview"]') &&
        document.querySelector('button[aria-label="存入队列"]').disabled`),
      { timeoutMs: 3_000, label: "window source stays local and cannot be submitted without input" },
    );
    await waitFor(
      () => capture.evalJson(`(() => {
        const button = document.querySelector('button[aria-label="附带当前画面"]');
        if (!button) return false;
        const rect = button.getBoundingClientRect();
        return button.textContent.trim() === '' &&
          button.getAttribute('title')?.includes('Alt+S') &&
          Math.abs(rect.width - 26) <= 1 &&
          Math.abs(rect.height - 26) <= 1;
      })()`),
      { timeoutMs: 3_000, label: "screenshot button renders as an icon-only circle with Alt+S tooltip" },
    );
    await capture.screenshot("smoke_capture_screenshot_hint.png");

    // 用无选区的原生窗口预缓画面，再通过原有相机按钮附带。
    await capture.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    }))`);
    await waitFor(async () => (
      await capture.evalJson(`Boolean(document.querySelector('.qb-bubble-hidden'))`) &&
      await edge.evalJson(`!document.querySelector('.qb-dock-yielded')`)
    ), {
      timeoutMs: 3_000, label: "capture closes before opening the screenshot fixture",
    });
    await withNativeCaptureFixture({ name: "screenshot", noSelection: true }, async () => {
      await edge.evalJson(`window.__TAURI_INTERNALS__.invoke("open_capture_from_edge")`);
      let sourceState;
      const { left: originalSourceLeft } = await waitFor(
        async () => {
          sourceState = await capture.evalJson(`(() => {
            const close = document.querySelector('.qb-bubble-open button[aria-label="移除本地来源"]');
            const camera = document.querySelector('button[aria-label="附带当前画面"]');
            return {
              left: close?.parentElement.offsetLeft ?? null,
              fixtureSource: close?.parentElement.textContent.includes("本地来源 · QueryBeacon") ?? false,
              compactCamera: camera?.textContent.trim() === "",
              selection: Boolean(document.querySelector('button[aria-controls="capture-selection-preview"]')),
            };
          })()`);
          return sourceState.fixtureSource && sourceState.compactCamera ? sourceState : null;
        },
        { timeoutMs: 5_000, label: "native window without selection shows the source and camera buttons" },
      ).catch((error) => {
        throw new Error(`${error.message}. Last fixture state: ${JSON.stringify(sourceState)}`, { cause: error });
      });
      await capture.evalJson(`document.querySelector('button[aria-label="附带当前画面"]').click()`);
      await waitFor(
        () => capture.evalJson(`(() => {
          const close = document.querySelector('button[aria-label="移除本地来源"]');
          const image = document.querySelector('button[aria-controls="capture-image-preview"]');
          if (!close || !image) return false;
          return close.parentElement.textContent.includes("本地来源 · QueryBeacon") &&
            close.parentElement.offsetLeft === ${originalSourceLeft} &&
            image.textContent.trim() === "画面" &&
            image.getBoundingClientRect().left > close.getBoundingClientRect().right;
        })()`),
        { timeoutMs: 3_000, label: "attaching image keeps local source visible in place without leftward jump" },
      );
      await capture.screenshot("smoke_capture_source_and_image.png");
      await capture.evalJson(`document.querySelector('button[aria-label="移除附带画面"]').click()`);
      await waitFor(
        () => capture.evalJson(`Boolean(document.querySelector('button[aria-label="附带当前画面"]'))`),
        { timeoutMs: 3_000, label: "removing the fixture image restores the camera button" },
      );
    });
    await resizeCapture(captureCardHeight);
    await showCaptureContext({
      sourceApp: "",
      sourceTitle: "",
      sourceAnchor: null,
      hasStagedScreenshot: true,
      hasAttachedImage: false,
    });
    await waitFor(
      () => capture.evalJson(`(() => {
        const button = document.querySelector('button[aria-label="附带当前画面"]');
        if (!button) return false;
        const rect = button.getBoundingClientRect();
        return button.textContent.trim() === "附带画面" && rect.width > 64 &&
          Math.abs(rect.height - 26) <= 1 &&
          Math.abs(innerHeight - ${captureCardHeight + captureWindowPadding}) <= 2;
      })()`),
      { timeoutMs: 3_000, label: "screenshot trigger expands to labeled pill when no text context exists" },
    );
    console.log("[smoke] Screenshot button and retained local source verified.");

    const emitCaptureEvent = (event, payload) => capture.evalJson(`window.__TAURI_INTERNALS__.invoke("plugin:event|emit_to", ${JSON.stringify({
      target: { kind: "AnyLabel", label: "beacon-capture" },
      event,
      payload,
    })})`);
    await showCaptureContext({
      hasStagedScreenshot: true,
      sourceTitle: "控制台-讯飞开放平台-语音听写流式版接口文档",
    });
    // Let the capture-opened handler finish its native credential refresh before injecting voice state.
    await waitFor(
      () => capture.evalJson(`document.querySelector('.qb-bubble-open button[aria-label="移除本地来源"]')
        ?.parentElement.textContent.includes('讯飞') === true`),
      { timeoutMs: 3_000, label: "voice layout fixture applied before simulating recording" },
    );
    await capture.evalJson(`window.__TAURI_INTERNALS__.invoke('get_voice_credential_status').then(() => true)`);
    await emitCaptureEvent("beacon:voice-config-changed", true);
    await emitCaptureEvent("beacon:voice-state", { sessionId: 999, state: "recording", message: null });
    await waitFor(
      () => capture.evalJson(`(() => {
        const shot = document.querySelector('button[aria-label="附带当前画面"]');
        const voice = document.querySelector('button[aria-label="停止语音输入"]');
        if (!shot || !voice) return false;
        return shot.textContent.trim() === '' &&
          shot.getBoundingClientRect().right <= voice.getBoundingClientRect().left - 4;
      })()`),
      { timeoutMs: 3_000, label: "icon-only screenshot button does not overlap active voice pill" },
    );
    await capture.screenshot("smoke_capture_voice_recording_compact_shot.png");
    await emitCaptureEvent("beacon:voice-state", { sessionId: 999, state: "idle", message: null });
    await emitCaptureEvent("beacon:voice-config-changed", false);

    const selectionText = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行选区测试文字`).join("\n");
    // Match the initial native dimensions for a capture with selected text.
    const selectionPreviewSpace = 104;
    const originalHeight = await capture.evalJson(`innerHeight`);
    await resizeCapture(captureCardHeight + selectionPreviewSpace);
    await waitFor(() => capture.evalJson(`innerHeight >= ${originalHeight + selectionPreviewSpace - 2}`), {
      timeoutMs: 3_000, label: "selection capture viewport is already tall enough before expansion",
    });
    await showCaptureContext({ source: "L1Selection", contextText: selectionText, selectionCharLen: selectionText.length }, selectionPreviewSpace);
    await waitFor(
      () => capture.evalJson(`document.querySelector('.qb-bubble-open button[aria-controls="capture-selection-preview"]')
        ?.textContent.includes("已附带选区") && !document.querySelector('button[aria-label="存入队列"]').disabled`),
      { timeoutMs: 3_000, label: "captured selection can be submitted on its own" },
    );
    const toggleSelectionAndObserve = async (expanded) => {
      const result = await capture.evalJson(`(async () => {
        const button = document.querySelector('button[aria-controls="capture-selection-preview"]');
        const disclosure = document.querySelector('.qb-capture-selection');
        const preview = document.getElementById('capture-selection-preview');
        const fullHeight = preview.offsetHeight + 8;
        const startingWindowHeight = innerHeight;
        const started = performance.now();
        let interpolated = false;
        let clipped = false;
        let windowResized = false;
        button.click();
        while (performance.now() - started < 800) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const height = disclosure.offsetHeight;
          if (height > 2 && height < fullHeight - 2) {
            interpolated = true;
          }
          windowResized ||= innerHeight !== startingWindowHeight;
          const card = document.querySelector('.qb-bubble-shell').getBoundingClientRect();
          clipped ||= card.top < -1 || card.bottom > innerHeight + 1;
          const finished = ${expanded}
            ? height === fullHeight && preview.getAttribute('aria-hidden') === 'false'
            : height === 0 && preview.tabIndex === -1 && performance.now() - started >= 350;
          if (finished) return { finished, interpolated, clipped, windowResized, startingWindowHeight, finalWindowHeight: innerHeight };
        }
        return { finished: false, interpolated, clipped, windowResized, startingWindowHeight, finalWindowHeight: innerHeight };
      })()`);
      if (!result.finished || !result.interpolated || result.clipped || result.windowResized) {
        throw new Error(`Selection preview ${expanded ? "expand" : "collapse"} failed: ${JSON.stringify(result)}`);
      }
    };
    await toggleSelectionAndObserve(true);
    await waitFor(
      () => capture.evalJson(`(() => {
        const preview = document.getElementById('capture-selection-preview');
        return preview && preview.getAttribute('aria-hidden') === 'false' && preview.scrollHeight > preview.clientHeight &&
          preview.textContent === ${JSON.stringify(selectionText)} &&
          document.querySelector('.qb-bubble-open').getBoundingClientRect().bottom <= innerHeight;
      })()`),
      { timeoutMs: 3_000, label: "selection preview shows the full original text in a scrollable panel" },
    );
    await capture.screenshot("smoke_capture_selection.png");
    await toggleSelectionAndObserve(false);
    await toggleSelectionAndObserve(true);
    await capture.evalJson(`document.querySelector('button[aria-label="移除选区和本地来源"]').click()`);
    await waitFor(
      () => capture.evalJson(`!document.getElementById('capture-selection-preview') &&
        document.querySelector('button[aria-label="存入队列"]').disabled &&
        document.body.innerText.includes("已移除选区和本地来源")`),
      { timeoutMs: 3_000, label: "context removal clears preview and disables empty submission" },
    );
    console.log("[smoke] Selection preview expands and collapses without clipping or resizing the native window. Source and removal passed.");

    // 真实点击展开态右上角「打开主面板」图标 -> 触发动态创建 beacon-review
    await capture.evalJson(`(() => {
      const btn = document.querySelector('button[aria-label="打开主面板"]');
      if (!btn) throw new Error("Open panel icon missing");
      btn.click();
      return true;
    })()`);

    // 5. 核心断言：主面板必须成功创建并完成渲染（严防 Windows WebView2 建窗死锁白屏）
    const reviewTarget = await waitFor(
      async () => findWindowTarget(await listTargets(), "review"),
      { timeoutMs: 8_000, label: "fresh beacon-review target creation" },
    );
    const review = await attach(reviewTarget, "review");
    await review.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await review.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });

    const renderedText = await waitFor(
      async () => {
        const ready = await review.evalJson(`(() => {
          const text = document.body.innerText.trim();
          const hasUnifiedHeader = text.includes("QueryBeacon") &&
            !document.querySelector('[aria-label="主视图切换"]') &&
            Boolean(document.querySelector('[data-drawer-workbench="true"]')) &&
            Boolean(document.querySelector('[data-drawer-draft="true"][data-selected="true"]')) &&
            Boolean(document.querySelector('[data-drawer-gold-divider="true"]')) &&
            Boolean(document.querySelector('[data-drawer-unfiled="true"]')) &&
            !document.querySelector('[data-drawer-draft="true"]')?.textContent.includes('草稿') &&
            document.querySelector('[data-drawer-unfiled="true"]')?.textContent.includes('未分组');
          const hasSettingsIcon = Boolean(document.querySelector('button[aria-label="设置"]'));
          const hasWinControls = Boolean(
            document.querySelector('button[aria-label="最小化"]') &&
            document.querySelector('button[aria-label="最大化窗口"]') &&
            document.querySelector('button[aria-label="关闭窗口"]')
          );
          return hasUnifiedHeader && hasSettingsIcon && hasWinControls ? text : null;
        })()`);
        return ready;
      },
      { timeoutMs: 8_000, label: "beacon-review non-blank DOM render as unified draft-drawer workbench without top tabs" },
    );
    if (renderedText.includes("界面加载出现异常")) {
      throw new Error(`Review window hit ErrorBoundary: ${renderedText}`);
    }
    if (!renderedText.includes("14 天未动自然沉降至抽屉")) {
      throw new Error("The draft header should show the drawer settlement hint");
    }
    console.log("[smoke] Main panel created & rendered cleanly (zero white screen).");

    // 验证顶栏最大化 / 还原按钮与 Rust 状态同步
    const initialSize = await review.evalJson(`({ w: innerWidth, h: innerHeight })`);
    await review.evalJson(`document.querySelector('button[aria-label="最大化窗口"]').click()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('button[aria-label="还原窗口"]')) && innerWidth >= ${initialSize.w}`),
      { timeoutMs: 3_000, label: "review window maximize sync" },
    );
    await review.evalJson(`document.querySelector('button[aria-label="还原窗口"]').click()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('button[aria-label="最大化窗口"]'))`),
      { timeoutMs: 3_000, label: "review window restore sync" },
    );
    console.log("[smoke] Main window minimize/maximize controls synced cleanly.");

    const clickButtonByText = async (label, exact = false) => {
      const clicked = await review.evalJson(`(() => {
        const buttons = Array.from(document.querySelectorAll('button'));
        const label = ${JSON.stringify(label)};
        const target = buttons.find((b) => ${exact}
          ? b.innerText.trim() === label
          : b.innerText.includes(label));
        if (!target) return false;
        target.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`Button not found in main panel: ${label}`);
      await sleep(180);
    };

    const waitForUndoFade = (message) => waitFor(
      () => review.evalJson(`(() => {
        const toast = document.querySelector('.qb-undo-toast');
        if (toast?.querySelector('[role="status"]')?.textContent !== ${JSON.stringify(message)}) return false;
        const opacity = Number(getComputedStyle(toast).opacity);
        return opacity > 0 && opacity < 1 && !toast.querySelector('button').disabled;
      })()`),
      { timeoutMs: 6_000, intervalMs: 35, label: `clickable undo fades out for ${message}` },
    );

    // 统一双翼工作台：验证上方草稿前场（A2 排版）、+ 写草稿入口、未读高亮与点开即消退、失败记录原地重试
    await waitFor(
      () =>
        review.evalJson(`Boolean(document.querySelector('input[aria-label="搜索记录或标签"]')) &&
          Boolean(document.querySelector('[data-compose-draft-btn="true"]')) &&
          Boolean(document.querySelector('[data-drawer-rail="true"]')) &&
          document.querySelectorAll('[data-drawer-card-id]').length >= 4 &&
          document.querySelectorAll('[data-drawer-card-id][data-unread="true"]').length >= 3`),
      { timeoutMs: 3_000, label: "Unified workbench renders draft cards with unread highlight and compose button" },
    );
    const sidebarSearch = `document.querySelector('.qb-search-box input')`;
    const setSidebarSearch = async (text) => {
      await review.evalJson(`(() => { const input = ${sidebarSearch}; input.focus(); input.select(); })()`);
      await review.send("Input.insertText", { text });
    };
    const clearDrawerSearch = async () => {
      await review.evalJson(`document.querySelector('button[aria-label="清空搜索"]')?.click()`);
      await waitFor(
        () => review.evalJson(`${sidebarSearch}?.value === '' && !document.querySelector('[data-selected-tag]')`),
        { timeoutMs: 3_000, label: "drawer search cleared" },
      );
    };
    for (const prefix of ["#", "＃"]) {
      await setSidebarSearch(prefix);
      await waitFor(() => review.evalJson(`${sidebarSearch}?.value === ${JSON.stringify(prefix)} &&
        !document.querySelector('[data-selected-tag]')`),
      { timeoutMs: 3_000, label: `Unified workbench searches for ${prefix} as literal text` });
    }
    await clearDrawerSearch();
    await review.screenshot("smoke_review.png");
    const recordsEditText = "在抽屉更新的正文";
    const bodyEditor = `document.querySelector('textarea[aria-label="记录正文"]')`;
    const tagEditor = `document.querySelector('[data-tag-editor="true"]')`;
    const tagInput = `document.querySelector('input[aria-label="搜索或新建标签"]')`;
    const pressTagKey = async (key, virtualKeyCode) => {
      await review.send("Input.dispatchKeyEvent", { type: "keyDown", key, windowsVirtualKeyCode: virtualKeyCode });
      await review.send("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: virtualKeyCode });
    };
    const editBeaconText = async (text) => {
      await review.evalJson(`(() => {
        const editor = ${bodyEditor};
        editor.focus();
        editor.select();
      })()`);
      await review.send("Input.insertText", { text });
    };
    const openDrawerCard = async (text) => {
      const clicked = await review.evalJson(`(() => {
        const card = Array.from(document.querySelectorAll('[data-drawer-card-id]'))
          .find((el) => el.textContent.includes(${JSON.stringify(text)}));
        if (!card) return false;
        card.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`Drawer card not found: ${text}`);
      await waitFor(
        () => review.evalJson(`Boolean(document.querySelector('[data-drawer-detail-modal="true"]'))`),
        { timeoutMs: 3_000, label: `drawer detail modal opens for "${text}"` },
      );
    };
    const closeDrawerModal = async () => {
      await review.evalJson(`document.querySelector('button[aria-label="关闭详情"]')?.click()`);
      await waitFor(
        () => review.evalJson(`!document.querySelector('[data-drawer-detail-modal="true"]')`),
        { timeoutMs: 3_000, label: "drawer detail modal closes cleanly" },
      );
    };
    const verifyDrawerDetailContent = async ({ text, note }) => {
      await waitFor(
        () => review.evalJson(`(() => {
          const modal = document.querySelector('[data-drawer-detail-modal="true"]');
          if (!modal) return false;
          const bodies = modal.querySelectorAll('textarea[aria-label="记录正文"]');
          const notes = modal.querySelectorAll('textarea[aria-label="Markdown 批注"]');
          return bodies.length === 1 && bodies[0].value === ${JSON.stringify(text)} &&
            notes.length === 1 && notes[0].value === ${JSON.stringify(note ?? "")};
        })()`),
        { timeoutMs: 3_000, label: `drawer modal shows exact body and note for "${text}"` },
      );
    };
    const verifyAiDisclosure = async () => {
      await waitFor(() => review.evalJson(`(() => {
        const footer = document.querySelector('footer.qb-detail-footer');
        const trigger = footer?.querySelector('button[data-ai-trigger="ready"]');
        const disclosure = document.querySelector('[data-ai-disclosure="true"]');
        if (!footer || !trigger || !disclosure) return false;
        const text = trigger.innerText.trim();
        const rect = disclosure.getBoundingClientRect();
        const footerRect = footer.getBoundingClientRect();
        return text === 'AI线索' &&
          !text.includes('Space') &&
          !text.includes('个视角') &&
          trigger.getAttribute('aria-expanded') === 'false' &&
          getComputedStyle(disclosure).visibility === 'hidden' &&
          rect.top >= footerRect.top - 1 &&
          !document.body.innerText.includes('记于 ') &&
          !document.body.innerText.includes('仅供参考');
      })()`), { timeoutMs: 3_000, label: "collapsed AI drawer stays tucked below the footer without Space badge, timestamp, or disclaimer" });

      const toggleAiAndObserve = async (expanded) => {
        const result = await review.evalJson(`(async () => {
          const footer = document.querySelector('footer.qb-detail-footer');
          const trigger = footer?.querySelector('button[data-ai-trigger="ready"]');
          const disclosure = document.querySelector('[data-ai-disclosure="true"]');
          const started = performance.now();
          const initialTop = disclosure.getBoundingClientRect().top;
          const scroller = document.querySelector('[data-detail-scroll="true"]');
          const initialClientWidth = scroller?.clientWidth ?? 0;
          const tops = [];
          let horizontalShifted = false;
          trigger.click();
          while (performance.now() - started < 1000) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const footerRect = footer.getBoundingClientRect();
            const rect = disclosure.getBoundingClientRect();
            const visibility = getComputedStyle(disclosure).visibility;
            if (scroller && scroller.clientWidth !== initialClientWidth) {
              horizontalShifted = true;
            }
            tops.push(rect.top);
            const attrMatch = trigger.getAttribute('aria-expanded') === String(${expanded}) &&
              disclosure.getAttribute('data-expanded') === String(${expanded});
            const settled = ${expanded}
              ? attrMatch &&
                visibility === 'visible' &&
                rect.height > 40 &&
                Math.abs(rect.bottom - footerRect.top) <= 2 &&
                rect.top < initialTop - 40 &&
                performance.now() - started >= 340
              : attrMatch &&
                visibility === 'hidden' &&
                rect.top >= footerRect.top - 1 &&
                rect.top > initialTop + 40 &&
                performance.now() - started >= 200;
            if (settled) {
              const minTop = Math.min(...tops);
              const maxTop = Math.max(...tops);
              const interpolated = tops.some((t) => t > minTop + 4 && t < maxTop - 4);
              return { settled, interpolated, horizontalShifted, initialTop, finalTop: rect.top, footerTop: footerRect.top, height: rect.height };
            }
          }
          const finalRect = disclosure.getBoundingClientRect();
          return {
            settled: false,
            interpolated: false,
            horizontalShifted,
            initialTop,
            finalTop: finalRect.top,
            footerTop: footer.getBoundingClientRect().top,
            visibility: getComputedStyle(disclosure).visibility,
          };
        })()`);
        if (!result.settled || !result.interpolated || result.horizontalShifted) {
          throw new Error(`AI drawer ${expanded ? "expand" : "collapse"} failed: ${JSON.stringify(result)}`);
        }
      };

      await toggleAiAndObserve(true);
      await clickButtonByText("直观类比", true);
      await waitFor(() => review.evalJson(`document.body.innerText.includes('测试类比内容') &&
        !document.body.innerText.includes('仅供参考')`), {
        timeoutMs: 3_000, label: "expanded AI disclosure shows the selected perspective without disclaimer",
      });
      await review.evalJson(`(() => {
        const scroller = document.querySelector('[data-detail-scroll="true"]');
        scroller?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        return true;
      })()`);
      await waitFor(() => review.evalJson(`(() => {
        const footer = document.querySelector('footer.qb-detail-footer');
        const trigger = footer?.querySelector('button[data-ai-trigger="ready"]');
        const disclosure = document.querySelector('[data-ai-disclosure="true"]');
        return trigger?.getAttribute('aria-expanded') === 'false' &&
          disclosure?.getAttribute('data-expanded') === 'false' &&
          getComputedStyle(disclosure).visibility === 'hidden';
      })()`), { timeoutMs: 2_500, label: "clicking outside the AI drawer collapses it cleanly" });
      await toggleAiAndObserve(true);
      await toggleAiAndObserve(false);
    };
    const verifySourceContext = (hasImage = false) => waitFor(
      () => review.evalJson(`(() => {
        const clip = document.querySelector('.qb-context-clip');
        const source = clip?.querySelector('button.qb-source-link');
        return Boolean(clip?.querySelector('.qb-context-spine') &&
          clip.querySelector('svg.lucide-${hasImage ? "image" : "quote"}') &&
          source?.textContent.startsWith('${hasImage ? "画面源自" : "源自"}') &&
          source.textContent.includes('上下文来源示例'));
      })()`),
      { timeoutMs: 3_000, label: `${hasImage ? "screenshot" : "source-only"} detail shows the expected card and source link` },
    );

    // 验证未浏览新草稿高亮：点开查看后立即取消该条高亮，同时确认详情浮笺无左上角分组下拉且草稿态无「移回草稿」
    const initialUnreadCount = await review.evalJson(`document.querySelectorAll('[data-drawer-card-id][data-unread="true"]').length`);
    await openDrawerCard(readyRecords[0].text);
    await verifyDrawerDetailContent(readyRecords[0]);
    await waitFor(
      () => review.evalJson(`!document.querySelector('[data-drawer-detail-group-picker="true"]') &&
        !Array.from(document.querySelectorAll('[data-drawer-detail-modal="true"] button')).some((b) => b.innerText.trim() === '移回草稿') &&
        document.querySelectorAll('[data-drawer-card-id][data-unread="true"]').length === ${initialUnreadCount - 1}`),
      { timeoutMs: 3_000, label: "opening unread draft clears its highlight and omits group picker & move-to-draft button" },
    );
    // 验证 Esc 优先关闭详情浮笺而非主窗口
    await review.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await waitFor(
      () => review.evalJson(`!document.querySelector('[data-drawer-detail-modal="true"]') && Boolean(document.querySelector('[data-drawer-workbench="true"]'))`),
      { timeoutMs: 3_000, label: "Escape closes detail modal without closing main window" },
    );

    // 验证整理失败记录落在草稿组且详情浮笺底部原地展示无框「重新整理」
    await openDrawerCard(failedRecordText);
    await waitFor(
      () => review.evalJson(`(() => {
        const footer = document.querySelector('footer.qb-detail-footer');
        const retry = footer?.querySelector('button[data-ai-trigger="failed"]');
        if (!retry) return false;
        const retryStyle = getComputedStyle(retry);
        return retry.innerText.trim() === '重新整理' &&
          retryStyle.backgroundColor === 'rgba(0, 0, 0, 0)' &&
          retryStyle.borderTopColor === 'rgba(0, 0, 0, 0)';
      })()`),
      { timeoutMs: 3_000, label: "failed draft opens with borderless retry trigger in detail modal" },
    );
    await closeDrawerModal();
    console.log("[smoke] Unread draft highlight clearing and failed draft retry trigger verified.");

    // 验证轻量「+ 写草稿」浮笺：取消不留空条，输入保存落入草稿组（已读不误亮）
    const cardCountBeforeCompose = await review.evalJson(`document.querySelectorAll('[data-drawer-card-id]').length`);
    await review.evalJson(`document.querySelector('[data-compose-draft-btn="true"]').click()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-compose-draft-modal="true"]'))`),
      { timeoutMs: 3_000, label: "compose draft modal opens" },
    );
    await clickButtonByText("取消", true);
    await waitFor(
      () => review.evalJson(`!document.querySelector('[data-compose-draft-modal="true"]') &&
        document.querySelectorAll('[data-drawer-card-id]').length === ${cardCountBeforeCompose}`),
      { timeoutMs: 3_000, label: "cancelling empty compose draft modal leaves no record" },
    );
    await review.evalJson(`document.querySelector('[data-compose-draft-btn="true"]').click()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-compose-draft-title="true"]'))`),
      { timeoutMs: 3_000, label: "compose draft modal reopens" },
    );
    const composedText = "主工作台随手写下的新草稿";
    await review.send("Input.insertText", { text: composedText });
    await review.evalJson(`document.querySelector('[data-compose-draft-submit="true"]').click()`);
    await waitFor(
      () => review.evalJson(`!document.querySelector('[data-compose-draft-modal="true"]') &&
        Array.from(document.querySelectorAll('[data-drawer-card-id]')).some((c) => c.textContent.includes(${JSON.stringify(composedText)}) && c.getAttribute('data-unread') !== 'true')`),
      { timeoutMs: 3_000, label: "saved compose draft lands in draft group as read" },
    );
    console.log("[smoke] Lightweight compose-draft modal verified cleanly.");

    const simulateDragDrop = async (sourceSelector, targetSelector, opts = {}) => {
      const ok = await review.evalJson(`(async () => {
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        const src = document.querySelector(${JSON.stringify(sourceSelector)});
        const dst = document.querySelector(${JSON.stringify(targetSelector)});
        if (!src || !dst) return false;
        const dt = new DataTransfer();
        const rect = dst.getBoundingClientRect();
        const sourceRect = src.getBoundingClientRect();
        const sourcePoint = {
          clientX: Math.round(sourceRect.left + sourceRect.width / 2),
          clientY: Math.round(sourceRect.top + sourceRect.height / 2),
        };
        const yRatio = ${opts.yRatio === undefined ? "null" : JSON.stringify(opts.yRatio)};
        const coords = yRatio === null
          ? {}
          : { clientX: Math.round(rect.left + rect.width / 2), clientY: Math.round(rect.top + rect.height * yRatio) };
        const drag = (element, type, point) => element.dispatchEvent(new DragEvent(type, {
          bubbles: true, cancelable: true, dataTransfer: dt, ...point,
        }));
        const checkPreview = ${Boolean(opts.checkReorderPreview)};
        const sourceRow = src.closest('[data-drawer-bucket-slot]');
        const targetRow = dst.closest('[data-drawer-bucket-slot]');
        const sourceBounds = sourceRow?.getBoundingClientRect();
        const targetBounds = targetRow?.getBoundingClientRect();
        const appearance = () => {
          const { opacity, filter } = getComputedStyle(dst);
          return opacity + ' / ' + filter;
        };
        const restingAppearance = checkPreview ? appearance() : null;
        const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
        const releaseDuringReorder = ${Boolean(opts.releaseDuringReorder)} && !reducedMotion;
        let releaseMotion = null;
        let settledTop = null;
        drag(src, 'dragstart', sourcePoint);
        await frame();
        await frame();
        if (checkPreview) {
          drag(src, 'dragover', sourcePoint);
          await frame();
          await frame();
        }
        drag(dst, 'dragover', coords);
        await frame();
        if (checkPreview) {
          const list = sourceRow.parentElement;
          const placeholder = list.querySelector('[data-drawer-reorder-placeholder]');
          if (!placeholder || list.querySelectorAll('[data-drawer-reorder-placeholder]').length !== 1 ||
              getComputedStyle(src).visibility !== 'hidden' || list.querySelector('[data-drawer-reorder-line]')) {
            throw new Error('Expected one placeholder, a hidden source, and no insertion line');
          }
          await frame();
          const animations = [...sourceRow.getAnimations(), ...targetRow.getAnimations()];
          if (!reducedMotion &&
              !animations.some((animation) => animation.transitionProperty === 'top')) {
            throw new Error('The rows should move through a relative-position transition');
          }
          const movesDown = sourceBounds.top < targetBounds.top;
          if (releaseDuringReorder) {
            const shift = targetRow.getAnimations().find((animation) => animation.transitionProperty === 'top');
            if (!shift) throw new Error('Expected the neighboring row to still be moving');
            shift.pause();
            await shift.ready;
            shift.currentTime = 90;
            const direction = movesDown ? -1 : 1;
            const rowPitch = sourceBounds.height + parseFloat(getComputedStyle(list).rowGap);
            const end = targetBounds.top + direction * rowPitch;
            const start = targetRow.getBoundingClientRect().top;
            if ((start - targetBounds.top) * direction < 2 || (end - start) * direction < 2) {
              throw new Error('Expected the neighboring row to be between its original and final positions');
            }
            releaseMotion = { direction, start, end, shift };
          } else {
            await Promise.allSettled(animations.map((animation) => animation.finished));
            const previewTop = placeholder.getBoundingClientRect().top;
            drag(list, 'dragover', coords);
            await frame();
            const slot = placeholder.getBoundingClientRect();
            const expectedTop = movesDown ? targetBounds.bottom - sourceBounds.height : targetBounds.top;
            const movement = targetRow.getBoundingClientRect().top - targetBounds.top;
            if (Math.abs(slot.height - sourceRect.height) > 1 || Math.abs(slot.width - sourceRect.width) > 1 ||
                Math.abs(previewTop - expectedTop) > 2 || Math.abs(previewTop - slot.top) > 1 ||
                (movesDown ? movement >= -sourceBounds.height : movement <= sourceBounds.height)) {
              throw new Error('Placeholder must match the source, stay steady, and make a full row of space');
            }
            if (!${Boolean(opts.cancel)}) settledTop = targetRow.getBoundingClientRect().top;
          }
        }
        const appearanceBeforeRelease = checkPreview ? appearance() : null;
        let originalShiftFinished = false;
        if (releaseMotion) {
          void releaseMotion.shift.finished.then(() => { originalShiftFinished = true; }, () => {});
        }
        if (!${Boolean(opts.cancel)}) drag(dst, 'drop', coords);
        drag(src, 'dragend', coords);
        if (releaseMotion) releaseMotion.shift.play();
        if (checkPreview) {
          const appearances = [];
          const positions = [];
          const rail = targetRow.closest('.qb-drawer-rail-list');
          const releaseTime = performance.now();
          do {
            await frame();
            appearances.push(appearance());
            if (releaseMotion) positions.push(targetRow.getBoundingClientRect().top);
            if (settledTop !== null && Math.abs(targetRow.getBoundingClientRect().top - settledTop) > 0.02) {
              throw new Error('A fully settled neighboring row changes its position on release');
            }
            if (getComputedStyle(targetRow).transform !== 'none') {
              throw new Error('The neighboring row switches to a transform on release');
            }
          } while (performance.now() - releaseTime < 240);
          if (appearanceBeforeRelease !== restingAppearance || appearances.some((value) => value !== restingAppearance)) {
            throw new Error('Neighbor appearance changes on release: resting ' + restingAppearance +
              ', before release ' + appearanceBeforeRelease + ', after release ' + appearances.join(', '));
          }
          if (releaseMotion) {
            const { direction, start, end } = releaseMotion;
            const reversesOrOvershoots = positions.some((position, index) =>
              (position - (positions[index - 1] ?? start)) * direction < -1 ||
              (position - end) * direction > 1,
            );
            if (!originalShiftFinished || reversesOrOvershoots || Math.abs(positions.at(-1) - end) > 1) {
              throw new Error('Neighbor jumps on release: ' + JSON.stringify({ start, end, positions }));
            }
          }
          const hoverSuppressed = () => rail.hasAttribute('data-bucket-hover-suppressed');
          const movePointer = (point) => targetRow.dispatchEvent(new PointerEvent('pointermove', {
            ...point, pointerType: 'mouse', bubbles: true,
          }));
          if (!hoverSuppressed()) throw new Error('Hover was restored before the pointer moved');
          movePointer(coords);
          await frame();
          if (!hoverSuppressed()) throw new Error('An unmoved pointer restored hover');
          movePointer({ ...coords, clientX: coords.clientX + 3 });
          await frame();
          if (hoverSuppressed()) throw new Error('Moving the pointer should restore hover');
        }
        return true;
      })()`);
      if (!ok) throw new Error(`Drag/drop failed: ${sourceSelector} -> ${targetSelector}`);
      await sleep(220);
    };

    // 切至下方抽屉「未分组」，验证 14 天过期草稿已自动静默沉降，并验证第二条记录截图缓存复用、来源卡片与 AI 线索半窗
    await review.evalJson(`document.querySelector('[data-drawer-unfiled="true"]').click()`);
    await waitFor(
      () => review.evalJson(`document.querySelector('[data-drawer-unfiled="true"]')?.getAttribute('data-selected') === 'true' &&
        Array.from(document.querySelectorAll('[data-drawer-card-id]')).some((c) => c.textContent.includes(${JSON.stringify(staleDraftText)}) && c.textContent.includes('自然沉降')) &&
        Array.from(document.querySelectorAll('[data-drawer-card-id]')).some((c) => c.textContent.includes(${JSON.stringify(drawerSecondRecord.text)}))`),
      { timeoutMs: 4_000, label: "unfiled drawer shows 14-day settled draft and archived records" },
    );
    await openDrawerCard(drawerSecondRecord.text);
    await verifyDrawerDetailContent(drawerSecondRecord);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('.qb-context-clip button.qb-context-thumb img')?.naturalWidth)`),
      { timeoutMs: 3_000, label: "drawer detail modal reuses stored screenshot thumbnail" },
    );
    await verifySourceContext(true);
    await verifyAiDisclosure();

    await review.evalJson(`document.querySelector('[data-drawer-detail-modal="true"] button[aria-label="复制"]').click()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-drawer-detail-modal="true"] button[aria-label="已复制"]'))`),
      { timeoutMs: 3_000, label: "drawer detail copy writes to the clipboard" },
    );
    const copiedMarkdown = execFileSync("powershell.exe", [
      "-NoProfile", "-STA", "-Command",
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); Get-Clipboard -Raw",
    ], { encoding: "utf8" });
    if (![drawerSecondRecord.text, drawerSecondRecord.note, drawerSecondRecord.sourceAnchor].every((part) => copiedMarkdown.includes(part)) ||
        ["测试问题", "测试线索", "测试类比内容", "AI 辅助线索"].some((part) => copiedMarkdown.includes(part))) {
      throw new Error("Drawer detail clipboard should keep the original record, source and note without AI clues");
    }
    console.log("[smoke] Drawer detail clipboard content verified.");

    // 在浮笺中点击只读标签「认知架构」，验证底层挂载标签筛选芯片
    await review.evalJson(`document.querySelector('button[data-topic-tag="认知架构"]').click()`);
    await waitFor(() => review.evalJson(`Boolean(document.querySelector('[data-selected-tag="认知架构"]')) &&
      document.querySelectorAll('[data-drawer-card-id]').length >= 2`),
    { timeoutMs: 3_000, label: "clicking a detail tag filters unified workbench cards" });
    await closeDrawerModal();
    await clearDrawerSearch();

    // 连续切换与编辑后立即切走回归（浮笺内编辑批注后立即点下一条再切回，确认写回原记录）
    await openDrawerCard(drawerSecondRecord.text);
    const updatedDrawerNote = "抽屉浮笺立即切走保存的批注";
    await review.evalJson(`(() => {
      const note = document.querySelector('[data-drawer-detail-modal="true"] textarea[aria-label="Markdown 批注"]');
      note.focus();
      note.select();
    })()`);
    await review.send("Input.insertText", { text: updatedDrawerNote });
    await review.evalJson(`document.querySelector('button[aria-label="上一条记录"]')?.click() || document.querySelector('button[aria-label="下一条记录"]')?.click()`);
    await waitFor(
      () => review.evalJson(`document.querySelector('[data-drawer-detail-modal="true"] textarea[aria-label="记录正文"]')?.value !== ${JSON.stringify(drawerSecondRecord.text)}`),
      { timeoutMs: 3_000, label: "switch away from edited drawer detail immediately" },
    );
    await closeDrawerModal();
    await openDrawerCard(drawerSecondRecord.text);
    await verifyDrawerDetailContent({ text: drawerSecondRecord.text, note: updatedDrawerNote });
    console.log("[smoke] Detail modal switch, screenshot cache, AI disclosure and immediate-switch autosave verified.");

    // 标签浮层回归（在抽屉详情浮笺内完成复用、新建、删除 5 秒撤销与点正文关闭）
    const editTagTrigger = `document.querySelector('button[aria-label="编辑标签"]')`;
    await review.evalJson(`${editTagTrigger}.click()`);
    await waitFor(
      () => review.evalJson(`Boolean(${tagEditor}) && document.activeElement === ${tagInput} &&
        Boolean(${tagEditor}.querySelector('[data-tag-suggestion]'))`),
      { timeoutMs: 3_000, label: "drawer detail tag popover opens with reusable suggestions" },
    );
    await review.screenshot("smoke_tag_popover.png");
    await review.send("Input.insertText", { text: "档甲" });
    await waitFor(
      () => review.evalJson(`Boolean(${tagEditor}?.querySelector('[data-tag-suggestion="归档甲"]'))`),
      { timeoutMs: 3_000, label: "tag search finds the full reusable tag" },
    );
    await pressTagKey("ArrowDown", 40);
    await pressTagKey("Enter", 13);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-editing-tag="归档甲"]')) && ${tagInput}?.value === ''`),
      { timeoutMs: 3_000, label: "keyboard adds full reusable tag in drawer detail" },
    );
    await review.send("Input.insertText", { text: "职场" });
    await pressTagKey("Enter", 13);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-editing-tag="职场"]')) &&
        Boolean(document.querySelector('button[data-topic-tag="职场"]'))`),
      { timeoutMs: 3_000, label: "new tag renders immediately in drawer detail" },
    );
    await review.evalJson(`document.querySelector('button[aria-label="移除标签 职场"]').click()`);
    await waitFor(
      () => review.evalJson(`!document.querySelector('[data-editing-tag="职场"]') &&
        document.querySelector('[role="status"]')?.textContent === '已移除 #职场'`),
      { timeoutMs: 3_000, label: "removing tag shows 5s undo toast in drawer detail" },
    );
    await review.send("Input.insertText", { text: "之后新增" });
    await pressTagKey("Enter", 13);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-editing-tag="之后新增"]'))`),
      { timeoutMs: 3_000, label: "add another tag before undoing removal" },
    );
    await clickButtonByText("撤销", true);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-editing-tag="职场"]')) &&
        Boolean(document.querySelector('[data-editing-tag="之后新增"]'))`),
      { timeoutMs: 3_000, label: "undo restores removed tag and keeps subsequent addition" },
    );
    const titlePoint = await review.evalJson(`(() => {
      const box = ${bodyEditor}.getBoundingClientRect();
      return { x: box.left + 10, y: box.top + 10 };
    })()`);
    await review.send("Input.dispatchMouseEvent", { ...titlePoint, type: "mousePressed", button: "left", clickCount: 1 });
    await review.send("Input.dispatchMouseEvent", { ...titlePoint, type: "mouseReleased", button: "left", clickCount: 1 });
    await waitFor(
      () => review.evalJson(`!${tagEditor} && Boolean(document.querySelector('button[data-topic-tag="职场"]'))`),
      { timeoutMs: 3_000, label: "clicking document closes tag editor in drawer detail" },
    );
    await closeDrawerModal();

    // 切回上方「草稿」，编辑正文并导出本地 Markdown；导出后自动进入下方抽屉「未分组」且卡片右下角不外显导出标记
    await review.evalJson(`document.querySelector('[data-drawer-draft="true"]').click()`);
    await waitFor(
      () => review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-card-id]')).some((c) => c.textContent.includes(${JSON.stringify(readyRecords[0].text)}))`),
      { timeoutMs: 3_000, label: "draft view lists ready record before export" },
    );
    await openDrawerCard(readyRecords[0].text);
    await editBeaconText(recordsEditText);
    await review.evalJson(`${bodyEditor}.blur()`);
    await clickButtonByText("导出", true);
    const exportDir = path.join(tmpDir, "export");
    await waitFor(
      () => fs.readdirSync(exportDir).some((file) =>
        file.endsWith(".md") &&
        fs.readFileSync(path.join(exportDir, file), "utf8").includes(`# ${recordsEditText}\n`)),
      { timeoutMs: 3_000, label: "Markdown export uses the edited record text" },
    );
    await closeDrawerModal();
    await review.evalJson(`document.querySelector('[data-drawer-unfiled="true"]').click()`);
    await waitFor(
      () => review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-card-id]')).some((card) =>
        card.textContent.includes(${JSON.stringify(recordsEditText)}) && !card.querySelector('[data-exported-dot="true"]'))`),
      { timeoutMs: 3_000, label: "exported card lands in drawer unfiled with updated text and without card-level exported badge" },
    );
    // 验证 B2-1 去框轻脊卡片：带图记录显示缩略图且不含「纯独立念头」冗余字样，点击底脚轻复制图标不触发详情浮笺
    await waitFor(
      () => review.evalJson(`(() => {
        const cards = Array.from(document.querySelectorAll('[data-drawer-card-id]'));
        const imgCard = cards.find((c) => c.textContent.includes(${JSON.stringify(drawerSecondRecord.text)}));
        const img = imgCard?.querySelector('[data-drawer-card-thumb="true"] img');
        const noPureFiller = cards.every((c) => !c.textContent.includes('纯独立念头'));
        return Boolean(img?.naturalWidth) && noPureFiller;
      })()`),
      { timeoutMs: 4_000, label: "B2-1 drawer card renders quiet thumbnail and omits pure-thought filler text" },
    );
    await review.evalJson(`(() => {
      const btn = document.querySelector('[data-card-copy-btn]');
      if (!btn) throw new Error('Drawer card copy icon button missing');
      btn.click();
    })()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-card-copy-btn][data-copied="true"]')) &&
        !document.querySelector('[data-drawer-detail-modal="true"]')`),
      { timeoutMs: 3_000, label: "clicking light copy icon marks copied without opening detail modal" },
    );
    await review.screenshot("smoke_drawer_exported_status.png");
    console.log("[smoke] Drawer inline autosave, tag popover, B2-1 card thumb/copy and Markdown export verified.");

    // 抽屉分组全链路：新建、改名、移入、搜索联动、换序、中央落点取消和删组退回未分组
    const createAndRenameGroup = async (nextName) => {
      await review.evalJson(`document.querySelector('[data-drawer-create-group="true"]').click()`);
      await waitFor(
        () => review.evalJson(`Boolean(document.querySelector('input[aria-label="分组名称"]'))`),
        { timeoutMs: 3_000, label: `group rename input appears for "${nextName}"` },
      );
      await review.evalJson(`(() => {
        const input = document.querySelector('input[aria-label="分组名称"]');
        input.focus();
        input.select();
      })()`);
      await review.send("Input.insertText", { text: nextName });
      await pressTagKey("Enter", 13);
      await waitFor(
        () => review.evalJson(`Boolean(document.querySelector('[data-drawer-group-name=${JSON.stringify(nextName)}]')) &&
          !document.querySelector('input[aria-label="分组名称"]')`),
        { timeoutMs: 3_000, label: `drawer group "${nextName}" persisted` },
      );
    };

    await createAndRenameGroup("AI 提示词");
    await createAndRenameGroup("问题排查");

    // 回到草稿组，通过拖拽将 recordsEditText 移入「AI 提示词」
    await review.evalJson(`document.querySelector('[data-drawer-ungrouped="true"]').click()`);
    await waitFor(
      () => review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-card-id]')).some((el) => el.textContent.includes(${JSON.stringify(recordsEditText)}))`),
      { timeoutMs: 3_000, label: "draft group lists edited record" },
    );
    const firstMovedCardId = await review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-card-id]'))
      .find((el) => el.textContent.includes(${JSON.stringify(recordsEditText)}))?.getAttribute('data-drawer-card-id')`);
    await simulateDragDrop(
      `[data-drawer-card-id="${firstMovedCardId}"]`,
      `[data-drawer-group-name="AI 提示词"]`,
    );
    await waitFor(
      () => review.evalJson(`document.querySelector('[data-drawer-group-name="AI 提示词"] [data-drawer-group-badge]')?.textContent.trim() === '1'`),
      { timeoutMs: 3_000, label: "AI 提示词 group count increments to 1" },
    );

    // 点选「AI 提示词」，验证左卡具备极淡专属色底 data-palette="amber"
    await review.evalJson(`document.querySelector('[data-drawer-group-name="AI 提示词"]').click()`);
    await waitFor(
      () => review.evalJson(`document.querySelector('[data-drawer-group-name="AI 提示词"]')?.classList.contains('is-selected') &&
        document.querySelector('[data-drawer-card-id]')?.getAttribute('data-palette') === 'amber'`),
      { timeoutMs: 3_000, label: "selected group highlights stack and tints left card with amber palette" },
    );

    // 切回未归类，通过拖拽将 drawerSecondRecord 移入「问题排查」
    await review.evalJson(`document.querySelector('[data-drawer-ungrouped="true"]').click()`);
    await waitFor(
      () => review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-card-id]')).some((el) => el.textContent.includes(${JSON.stringify(drawerSecondRecord.text)}))`),
      { timeoutMs: 3_000, label: "ungrouped view lists drawerSecondRecord" },
    );
    const secondCardId = await review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-card-id]'))
      .find((el) => el.textContent.includes(${JSON.stringify(drawerSecondRecord.text)}))?.getAttribute('data-drawer-card-id')`);
    await simulateDragDrop(
      `[data-drawer-card-id="${secondCardId}"]`,
      `[data-drawer-group-name="问题排查"]`,
    );
    await waitFor(
      () => review.evalJson(`document.querySelector('[data-drawer-group-name="问题排查"] [data-drawer-group-badge]')?.textContent.trim() === '1'`),
      { timeoutMs: 3_000, label: "dragging card into 问题排查 updates group count to 1" },
    );
    await review.screenshot("smoke_drawer_groups.png");

    // 校验搜索框无右侧快捷键徽章，且上方「草稿」微散纸叠、暖金分界线、下方「未分组」素纸叠与自定义分组左右严丝合缝对齐
    const drawerLayoutCheck = await review.evalJson(`(() => {
      const hasSearchKbd = Boolean(document.querySelector('.qb-search-box kbd'));
      const draft = document.querySelector('[data-drawer-draft="true"]');
      const divider = document.querySelector('[data-drawer-gold-divider="true"]');
      const unfiled = document.querySelector('[data-drawer-unfiled="true"]');
      const group = document.querySelector('[data-drawer-group-name="AI 提示词"]');
      if (!draft || !divider || !unfiled || !group) return { ok: false, reason: 'missing stack nodes' };
      const dRect = draft.getBoundingClientRect();
      const divRect = divider.getBoundingClientRect();
      const uRect = unfiled.getBoundingClientRect();
      const gRect = group.getBoundingClientRect();
      const maxLeftDiff = Math.max(
        Math.abs(dRect.left - uRect.left),
        Math.abs(dRect.left - gRect.left),
        Math.abs(dRect.left - divRect.left),
      );
      const maxRightDiff = Math.max(
        Math.abs(dRect.right - uRect.right),
        Math.abs(dRect.right - gRect.right),
        Math.abs(dRect.right - divRect.right),
      );
      const isLooseDraft = draft.classList.contains('is-draft-loose');
      const isUnfiledStack = unfiled.classList.contains('qb-drawer-stack');
      return {
        ok: !hasSearchKbd && isLooseDraft && isUnfiledStack && maxLeftDiff <= 1 && maxRightDiff <= 1,
        hasSearchKbd,
        isLooseDraft,
        isUnfiledStack,
        maxLeftDiff,
        maxRightDiff,
      };
    })()`);
    if (!drawerLayoutCheck.ok) {
      throw new Error(`Drawer layout/style check failed: ${JSON.stringify(drawerLayoutCheck)}`);
    }

    await setSidebarSearch("问题排查");
    await waitFor(
      () => review.evalJson(`${sidebarSearch}?.value === '问题排查' &&
        !document.querySelector('[data-drawer-card-id="${secondCardId}"]') &&
        document.querySelector('[data-drawer-group-name="问题排查"]')?.classList.contains('search-miss')`),
      { timeoutMs: 3_000, label: "group name alone does not match its record in workbench search" },
    );

    // 多词乱序搜索 + 右翼命中分布联动、向 0 命中分组拖入卡片与二次聚焦
    await setSidebarSearch("第二条 抽屉");
    await waitFor(
      () => review.evalJson(`document.querySelector('[data-drawer-rail="true"]')?.innerText.includes('命中分布') &&
        document.querySelector('[data-drawer-group-name="问题排查"] [data-drawer-group-badge]')?.textContent.includes('命中 1') &&
        document.querySelector('[data-drawer-group-name="AI 提示词"]')?.classList.contains('search-miss') &&
        document.querySelectorAll('[data-drawer-card-id]').length === 1`),
      { timeoutMs: 3_000, label: "multi-word unordered search updates right rail hit distribution and dims misses" },
    );
    // 搜索态把命中卡片拖入 0 命中（search-miss）分组「AI 提示词」，再拖回「问题排查」
    await simulateDragDrop(
      `[data-drawer-card-id="${secondCardId}"]`,
      `[data-drawer-group-name="AI 提示词"]`,
    );
    await waitFor(
      () => review.evalJson(`document.querySelector('[data-drawer-group-name="AI 提示词"] [data-drawer-group-badge]')?.textContent.includes('命中 1') &&
        !document.querySelector('[data-drawer-group-name="AI 提示词"]')?.classList.contains('search-miss') &&
        document.querySelector('[data-drawer-group-name="问题排查"]')?.classList.contains('search-miss')`),
      { timeoutMs: 3_000, label: "dragging matched card into 0-hit group works during search" },
    );
    await simulateDragDrop(
      `[data-drawer-card-id="${secondCardId}"]`,
      `[data-drawer-group-name="问题排查"]`,
    );
    await waitFor(
      () => review.evalJson(`document.querySelector('[data-drawer-group-name="问题排查"] [data-drawer-group-badge]')?.textContent.includes('命中 1') &&
        document.querySelector('[data-drawer-group-name="AI 提示词"]')?.classList.contains('search-miss')`),
      { timeoutMs: 3_000, label: "dragging matched card back into original group during search" },
    );
    // 点击命中分组二次聚焦，再点取消
    await review.evalJson(`document.querySelector('[data-drawer-group-name="问题排查"]').click()`);
    await waitFor(
      () => review.evalJson(`document.body.innerText.includes('看全部命中')`),
      { timeoutMs: 3_000, label: "clicking matched group enters secondary search focus" },
    );
    await clearDrawerSearch();

    // 验证「未分组」与自定义分组均可拖拽换序。
    const initialDrawerOrder = await review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-bucket-item]')).map((el) => el.getAttribute('data-drawer-bucket-item'))`);
    if (initialDrawerOrder.length >= 3) {
      const firstCustomId = initialDrawerOrder.find((item) => item !== "unfiled");
      const lastBucket = initialDrawerOrder[initialDrawerOrder.length - 1];
      // 把「未分组」拖到最后一个分组下方
      await simulateDragDrop(
        `[data-drawer-bucket-item="unfiled"]`,
        `[data-drawer-bucket-item="${lastBucket}"]`,
        { yRatio: 0.9 },
      );
      await waitFor(
        () => review.evalJson(`(() => {
          const items = Array.from(document.querySelectorAll('[data-drawer-bucket-item]')).map((el) => el.getAttribute('data-drawer-bucket-item'));
          return items[items.length - 1] === 'unfiled';
        })()`),
        { timeoutMs: 3_000, label: "dragging unfiled to bottom reorders unfiled bucket" },
      );
      // 再把「未分组」拖回第一个自定义分组上方，恢复原有位置
      await simulateDragDrop(
        `[data-drawer-bucket-item="unfiled"]`,
        `[data-drawer-bucket-item="${firstCustomId}"]`,
        { yRatio: 0.1 },
      );
      await waitFor(
        () => review.evalJson(`(() => {
          const items = Array.from(document.querySelectorAll('[data-drawer-bucket-item]')).map((el) => el.getAttribute('data-drawer-bucket-item'));
          return items[0] === 'unfiled';
        })()`),
        { timeoutMs: 3_000, label: "dragging unfiled back to top restores order" },
      );
    }

    // 把位于下方的自定义分组拖到上方分组上缘，验证顺序切换。
    const initialGroupOrder = await review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-group-name]')).map((el) => el.getAttribute('data-drawer-group-name'))`);
    if (initialGroupOrder.length >= 2) {
      const [firstGroupName, secondGroupName] = initialGroupOrder;
      await simulateDragDrop(
        `[data-drawer-group-name="${secondGroupName}"]`,
        `[data-drawer-group-name="${firstGroupName}"]`,
        { yRatio: 0.1 },
      );
      await waitFor(
        () => review.evalJson(`(() => {
          const names = Array.from(document.querySelectorAll('[data-drawer-group-name]')).map((el) => el.getAttribute('data-drawer-group-name'));
          return names[0] === ${JSON.stringify(secondGroupName)} && names[1] === ${JSON.stringify(firstGroupName)};
        })()`),
        { timeoutMs: 3_000, label: "dragging group to upper edge reorders groups" },
      );
    }

    const drawerOrder = `Array.from(document.querySelectorAll('[data-drawer-bucket-item]')).map((el) => el.getAttribute('data-drawer-bucket-item')).join(',')`;
    const orderBeforeCancel = await review.evalJson(drawerOrder);
    const [upperGroupId, lowerGroupId] = orderBeforeCancel.split(',').filter((id) => id !== 'unfiled');
    const upperGroup = `[data-drawer-bucket-item="${upperGroupId}"]`;
    const lowerGroup = `[data-drawer-bucket-item="${lowerGroupId}"]`;
    await review.evalJson(`(async () => {
      document.querySelector(${JSON.stringify(upperGroup)}).click();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const neighbor = document.querySelector(${JSON.stringify(lowerGroup)});
      await Promise.allSettled(neighbor.getAnimations().map((animation) => animation.finished));
    })()`);
    await simulateDragDrop(upperGroup, lowerGroup, { yRatio: 0.5, checkReorderPreview: true, cancel: true });
    await waitFor(
      () => review.evalJson(`${drawerOrder} === ${JSON.stringify(orderBeforeCancel)} &&
        !document.querySelector('[data-drawer-reorder-placeholder], [data-reorder-source]')`),
      { timeoutMs: 3_000, label: "canceling a reorder restores the original order and clears the placeholder" },
    );
    await simulateDragDrop(
      upperGroup,
      lowerGroup,
      { yRatio: 0.5, checkReorderPreview: true, releaseDuringReorder: true },
    );
    await waitFor(
      () => review.evalJson(`${drawerOrder} === ${JSON.stringify(`unfiled,${lowerGroupId},${upperGroupId}`)} &&
        !document.querySelector('[data-drawer-reorder-placeholder], [data-reorder-source]') &&
        document.querySelector('[data-drawer-group-name="AI 提示词"] [data-drawer-group-badge]')?.textContent.trim() === '1' &&
        document.querySelector('[data-drawer-group-name="问题排查"] [data-drawer-group-badge]')?.textContent.trim() === '1'`),
      { timeoutMs: 3_000, label: "dropping on the placeholder commits the preview order and keeps both groups" },
    );
    await simulateDragDrop(lowerGroup, upperGroup, { yRatio: 0.5, checkReorderPreview: true });
    await waitFor(
      () => review.evalJson(`${drawerOrder} === ${JSON.stringify(orderBeforeCancel)}`),
      { timeoutMs: 3_000, label: "settled placeholder commits without moving the neighboring row again" },
    );
    for (const [groupName, cardId] of [["AI 提示词", firstMovedCardId], ["问题排查", secondCardId]]) {
      await review.evalJson(`document.querySelector('[data-drawer-group-name=${JSON.stringify(groupName)}]').click()`);
      await waitFor(
        () => review.evalJson(`document.querySelector('[data-drawer-card-id]')?.getAttribute('data-drawer-card-id') === ${JSON.stringify(cardId)}`),
        { timeoutMs: 3_000, label: `reorder preserves the original record in ${groupName}` },
      );
    }

    // 单条记录仍可拖入分组，目标组显示两层纸叠。
    await simulateDragDrop(
      `[data-drawer-card-id="${secondCardId}"]`,
      `[data-drawer-group-name="AI 提示词"]`,
    );
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-drawer-group-name="问题排查"]')) &&
        document.querySelector('[data-drawer-group-name="AI 提示词"] [data-drawer-group-badge]')?.textContent.trim() === '2' &&
        Boolean(document.querySelector('[data-drawer-group-name="AI 提示词"] .qb-drawer-stack-b1'))`),
      { timeoutMs: 3_000, label: "moving one record preserves its former group and reveals the two-record stack" },
    );

    // 删除分组不删记录：组内 2 条全部退回抽屉「未分组」，并验证从「未分组」拖回上方「草稿」再拖回「未分组」
    await review.evalJson(`document.querySelector('[data-drawer-group-name="AI 提示词"]').click()`);
    await review.evalJson(`document.querySelector('button[aria-label="删除分组 AI 提示词"]').click()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('button[aria-label="确认删除分组 AI 提示词"]'))`),
      { timeoutMs: 3_000, label: "delete group confirmation appears" },
    );
    await review.evalJson(`document.querySelector('button[aria-label="确认删除分组 AI 提示词"]').click()`);
    await waitFor(
      () => review.evalJson(`!document.querySelector('[data-drawer-group-name="AI 提示词"]') &&
        document.querySelector('[data-drawer-unfiled="true"]')?.getAttribute('data-selected') === 'true' &&
        document.querySelectorAll('[data-drawer-card-id]').length >= 4`),
      { timeoutMs: 3_000, label: "deleting group returns all records to drawer unfiled without losing any record" },
    );
    const draftCountBeforeCrossDrag = await review.evalJson(`Number(document.querySelector('[data-drawer-draft-badge="true"]')?.textContent.trim() || 0)`);
    const crossDragCardId = await review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-card-id]'))
      .find((el) => el.textContent.includes(${JSON.stringify(staleDraftText)}))?.getAttribute('data-drawer-card-id')`);
    await simulateDragDrop(`[data-drawer-card-id="${crossDragCardId}"]`, `[data-drawer-draft="true"]`);
    await waitFor(
      () => review.evalJson(`Number(document.querySelector('[data-drawer-draft-badge="true"]')?.textContent.trim() || 0) === ${draftCountBeforeCrossDrag + 1}`),
      { timeoutMs: 3_000, label: "dragging settled card from unfiled back to draft increments draft count" },
    );
    await review.evalJson(`document.querySelector('[data-drawer-draft="true"]').click()`);
    await waitFor(
      () => review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-card-id]')).some((el) => el.textContent.includes(${JSON.stringify(staleDraftText)}) && el.getAttribute('data-unread') !== 'true')`),
      { timeoutMs: 3_000, label: "revived draft appears in front-stage draft without false unread highlight" },
    );
    await simulateDragDrop(`[data-drawer-card-id="${crossDragCardId}"]`, `[data-drawer-unfiled="true"]`);
    await waitFor(
      () => review.evalJson(`Number(document.querySelector('[data-drawer-draft-badge="true"]')?.textContent.trim() || 0) === ${draftCountBeforeCrossDrag}`),
      { timeoutMs: 3_000, label: "dragging card from draft to unfiled settles it into drawer" },
    );
    await review.evalJson(`document.querySelector('[data-drawer-unfiled="true"]').click()`);
    console.log("[smoke] Drawer groups create/rename/move/placeholder-reorder/search-distribution/delete & cross-zone draft<->unfiled verified.");

    // 废纸篓回归（详情扔进废纸篓 -> 按钮撤销 -> 拖拽左卡至右翼底部废纸篓通栏 -> Ctrl+Z 撤销 -> 渐隐 -> 右翼底栏同台进入废纸篓 -> 浮笺回看并捡回草稿 -> 点草稿切回）
    const verifyRestoredRecord = async (label) => {
      await waitFor(() => review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-card-id]')).some((el) => el.textContent.includes(${JSON.stringify(deletedRecordText)}))`), {
        timeoutMs: 3_000, label,
      });
      await openDrawerCard(deletedRecordText);
      await verifyDrawerDetailContent({ text: deletedRecordText, note: deletedRecordNote });
    };
    const trashRecordFromDetail = async () => {
      const clickedTrash = await review.evalJson(`(() => {
        const btn = document.querySelector('[data-drawer-detail-modal="true"] button[aria-label="扔进废纸篓"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!clickedTrash) throw new Error("Trash icon button not found in drawer detail footer");
      await waitFor(
        () => review.evalJson(`!document.querySelector('[data-drawer-detail-modal="true"]') &&
          !document.body.innerText.includes(${JSON.stringify(deletedRecordText)}) &&
          document.querySelector('[role="status"]')?.innerText === '已扔进废纸篓'`),
        { timeoutMs: 3_000, label: "record moves to trash without modal and offers undo" },
      );
    };
    const dragRecordToBottomTrash = async () => {
      const cardId = await review.evalJson(`(() => {
        const cards = Array.from(document.querySelectorAll('[data-drawer-card-id]'));
        const hit = cards.find((el) => el.textContent.includes(${JSON.stringify(deletedRecordText)}));
        return hit?.getAttribute('data-drawer-card-id') ?? null;
      })()`);
      if (!cardId) throw new Error("Target card not found for drag-to-trash verification");
      await simulateDragDrop(`[data-drawer-card-id="${cardId}"]`, `[data-drawer-trash-btn="true"]`);
      await waitFor(
        () => review.evalJson(`!document.body.innerText.includes(${JSON.stringify(deletedRecordText)}) &&
          document.querySelector('[role="status"]')?.innerText === '已扔进废纸篓'`),
        { timeoutMs: 3_000, label: "dragging card to bottom trash rail moves record to trash" },
      );
    };
    await verifyRestoredRecord("archived fixture");
    await trashRecordFromDetail();
    await clickButtonByText("撤销", true);
    await verifyRestoredRecord("record restored from trash by undo button");
    await closeDrawerModal();
    await dragRecordToBottomTrash();
    await review.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true }))`);
    await verifyRestoredRecord("record restored from drag-to-trash by Ctrl+Z");
    await closeDrawerModal();
    const trashGroupName = "废纸篓归属检索专用";
    await createAndRenameGroup(trashGroupName);
    await review.evalJson(`document.querySelector('[data-drawer-unfiled="true"]').click()`);
    const trashTestCardId = await waitFor(
      () => review.evalJson(`Array.from(document.querySelectorAll('[data-drawer-card-id]'))
        .find((el) => el.textContent.includes(${JSON.stringify(deletedRecordText)}))?.getAttribute('data-drawer-card-id')`),
      { timeoutMs: 3_000, label: "unfiled record is available to move into the trash test group" },
    );
    const trashGroupSelector = `[data-drawer-group-name="${trashGroupName}"]`;
    await simulateDragDrop(`[data-drawer-card-id="${trashTestCardId}"]`, trashGroupSelector);
    await waitFor(
      () => review.evalJson(`document.querySelector(${JSON.stringify(trashGroupSelector)} + ' [data-drawer-group-badge]')?.textContent.trim() === '1'`),
      { timeoutMs: 3_000, label: "record belongs to a named group before moving to trash" },
    );
    await review.evalJson(`document.querySelector(${JSON.stringify(trashGroupSelector)}).click()`);
    await verifyRestoredRecord("grouped record opens before moving to trash");
    await trashRecordFromDetail();
    await waitForUndoFade("已扔进废纸篓");
    await waitFor(
      () => review.evalJson(`!document.querySelector('.qb-undo-toast') &&
        !document.body.innerText.includes(${JSON.stringify(deletedRecordText)})`),
      { timeoutMs: 6_000, label: "trash undo toast disappears after fading" },
    );
    // 从右翼底部废纸篓通栏同台进入废纸篓视图（右翼保留、废纸篓选中态为整栏轻脊），打开居中只读浮笺并捡回草稿
    await review.evalJson(`document.querySelector('[data-drawer-trash-btn="true"]').click()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-drawer-workbench="true"]')) &&
        Boolean(document.querySelector('[data-drawer-rail="true"]')) &&
        Boolean(document.querySelector('[data-drawer-trash-btn="true"][data-selected="true"]')) &&
        Boolean(document.querySelector('[data-drawer-trash-view="true"]')) &&
        document.body.innerText.includes(${JSON.stringify(deletedRecordText)})`),
      { timeoutMs: 3_000, label: "trashed record visible inside unified dual-wing trash view" },
    );
    await setSidebarSearch(trashGroupName);
    await waitFor(
      () => review.evalJson(`${sidebarSearch}?.value === ${JSON.stringify(trashGroupName)} &&
        !document.querySelector('[data-trash-card-id]') && document.body.innerText.includes('没有匹配的废稿')`),
      { timeoutMs: 3_000, label: "group name alone does not match its record in trash search" },
    );
    await setSidebarSearch(deletedRecordText);
    await waitFor(
      () => review.evalJson(`${sidebarSearch}?.value === ${JSON.stringify(deletedRecordText)} &&
        document.querySelector('[data-trash-card-id]')?.textContent.includes(${JSON.stringify(deletedRecordText)})`),
      { timeoutMs: 3_000, label: "record text still matches in trash search" },
    );
    await review.evalJson(`document.querySelector('button[aria-label="清空废纸篓搜索"]').click()`);
    await review.evalJson(`(() => {
      const card = Array.from(document.querySelectorAll('[data-trash-card-id]')).find((el) =>
        el.textContent.includes(${JSON.stringify(deletedRecordText)}),
      );
      card?.click();
    })()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-trash-detail-modal="true"]')) &&
        document.querySelector('[data-trash-detail-modal="true"]').innerText.includes('捡回草稿')`),
      { timeoutMs: 3_000, label: "trash centered read-only detail modal opens cleanly" },
    );
    await clickButtonByText("捡回草稿", true);
    await waitFor(
      () => review.evalJson(`!document.querySelector('[data-trash-detail-modal="true"]') &&
        document.body.innerText.includes('废纸篓为空')`),
      { timeoutMs: 3_000, label: "picking up draft empties trash and closes detail modal" },
    );
    await review.evalJson(`document.querySelector('[data-drawer-draft="true"]').click()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-drawer-workbench="true"]')) &&
        !document.querySelector('[data-drawer-trash-view="true"]') &&
        document.querySelector('[data-drawer-draft="true"]')?.getAttribute('data-selected') === 'true' &&
        Array.from(document.querySelectorAll('[data-drawer-card-id]')).some((el) => el.textContent.includes(${JSON.stringify(deletedRecordText)})) &&
        Boolean(document.querySelector('.qb-search-box input'))`),
      { timeoutMs: 3_000, label: "clicking Draft stack returns seamlessly from trash to front-stage drafts with restored record" },
    );
    console.log("[smoke] Trash flow (drag-to-trash, undo button, Ctrl+Z, unified view, detail modal & restore) verified cleanly.");

    // 验证设置浮层：打开不销毁底层阅读现场、Esc 优先关闭设置浮层
    await review.evalJson(`document.querySelector('button[aria-label="设置"]').click()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[role="dialog"][aria-label="设置"]')) &&
        Boolean(document.querySelector('.qb-search-box input'))`),
      { timeoutMs: 3_000, label: "settings modal opens without destroying underlying records view" },
    );
    await review.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    }))`);
    await waitFor(
      () => review.evalJson(`!document.querySelector('[role="dialog"][aria-label="设置"]') &&
        Boolean(document.querySelector('.qb-search-box input'))`),
      { timeoutMs: 3_000, label: "Escape closes settings modal without closing main window" },
    );

    await review.evalJson(`document.querySelector('button[aria-label="设置"]').click()`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[role="dialog"][aria-label="设置"]'))`),
      { timeoutMs: 3_000, label: "reopen settings modal" },
    );

    for (const [navLabel, subtitle] of [
      ["常规与记录", "设置界面外观、快捷呼出、提醒时间以及隐私保护"],
      ["AI 与语音", "配置用于后台整理的 AI 模型、直接问 AI 网页以及语音输入"],
      ["笔记导出", "设置「导出」本地 Markdown 笔记的保存位置与文件格式"],
      ["快捷键", "常用按键速查，不切窗口就能快速记下和回看想法"],
      ["使用统计", "所有记录与统计仅保存在本机，绝不上传第三方"],
    ]) {
      await clickButtonByText(navLabel, true);
      await waitFor(
        () => review.evalJson(`document.querySelector('[role="dialog"][aria-label="设置"]')?.innerText.includes(${JSON.stringify(subtitle)})`),
        { timeoutMs: 3_000, label: `Settings section ${navLabel}` },
      );
      if (navLabel === "AI 与语音") {
        await clickButtonByText("自定义接口地址");
        await waitFor(
          () => review.evalJson(`Boolean(document.querySelector('input[aria-label="接口地址 (Base URL)"]'))`),
          { timeoutMs: 3_000, label: "expand custom LLM endpoint fields" },
        );
        const select = async (id, value) => {
          await review.evalJson(`(() => {
            const element = document.getElementById(${JSON.stringify(id)});
            element.value = ${JSON.stringify(value)};
            element.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
        };
        const readModelFields = () => review.evalJson(`({
          baseUrl: document.querySelector('input[aria-label="接口地址 (Base URL)"]').value,
          model: document.querySelector('input[aria-label="模型名称 / ID"]').value,
          dirty: Boolean(document.querySelector('[aria-label="未保存的设置更改"]')),
        })`);
        const before = await readModelFields();
        await select("model-company", "anthropic");
        const companyOnly = await readModelFields();
        if (companyOnly.baseUrl !== before.baseUrl || companyOnly.model !== before.model) {
          throw new Error("Choosing a model company unexpectedly changed the endpoint or model");
        }
        await select("model-preset", "claude-sonnet-4.6");
        await waitFor(
          async () => {
            const fields = await readModelFields();
            return fields.model === "anthropic/claude-sonnet-4.6"
              && fields.baseUrl === "https://openrouter.ai/api/v1";
          },
          { timeoutMs: 3_000, label: "Anthropic model maps to the OpenRouter access route" },
        );
        await waitFor(
          () => review.evalJson(`Boolean(document.querySelector('[aria-label="未保存的设置更改"]'))`),
          { timeoutMs: 3_000, label: "floating dirty save bar appears after editing model" },
        );

        await select("model-company", "deepseek");
        await select("model-preset", "deepseek-flash");
        const choices = await review.evalJson(`({
          modelCount: [...document.querySelector('#model-preset').options]
            .filter((option) => option.textContent === 'DeepSeek V4.1 Flash').length,
          routes: [...document.querySelector('#model-access').options]
            .map((option) => option.value).filter(Boolean),
          activeRoute: document.querySelector('#model-access').value,
        })`);
        if (choices.modelCount !== 1 || choices.routes.join(",") !== "deepseek,siliconflow" || choices.activeRoute) {
          throw new Error("DeepSeek Flash should appear once with two separately selectable access routes");
        }
        await select("model-access", "siliconflow");
        await waitFor(
          async () => {
            const fields = await readModelFields();
            return fields.model === "deepseek-ai/DeepSeek-V4.1-Flash"
              && fields.baseUrl === "https://api.siliconflow.cn/v1";
          },
          { timeoutMs: 3_000, label: "model access route populates the correct endpoint and ID" },
        );

        await clickButtonByText("去配置", true);
        await waitFor(
          () => review.evalJson(`Boolean(document.querySelector('input[aria-label="讯飞 APPID"]'))`),
          { timeoutMs: 3_000, label: "voice config expands inside AI & Voice" },
        );
        await clickButtonByText("收起", true);

        await review.screenshot("smoke_settings_ai.png");
        await review.evalJson(`document.querySelector('button[aria-label="关闭设置"]').click()`);
        await waitFor(
          () => review.evalJson(`!document.querySelector('[role="dialog"][aria-label="设置"]')`),
          { timeoutMs: 3_000, label: "settings modal closes on close button" },
        );
        await review.evalJson(`document.querySelector('button[aria-label="设置"]').click()`);
        await clickButtonByText("AI 与语音", true);
        await clickButtonByText("自定义接口地址");
        await waitFor(
          () => review.evalJson(`Boolean(document.querySelector('input[aria-label="接口地址 (Base URL)"]'))`),
          { timeoutMs: 3_000, label: "re-expand custom LLM endpoint fields" },
        );
        await waitFor(
          async () => {
            const fields = await readModelFields();
            return fields.model === before.model && fields.baseUrl === before.baseUrl
              && !fields.dirty;
          },
          { timeoutMs: 3_000, label: "unsaved model selection does not replace the saved model" },
        );
        console.log("[smoke] Company grouping, model de-duplication, access routes and dirty bar verified.");
      }
      if (navLabel === "快捷键") {
        const sharedStyle = await review.evalJson(`(() => {
          const key = document.querySelector('.qb-shortcut-row kbd');
          const gestures = [...document.querySelectorAll('.qb-shortcut-row > span.qb-shortcut-cap')];
          const reference = getComputedStyle(key);
          return gestures.length === 3 && gestures.every((gesture) => {
            const style = getComputedStyle(gesture);
            return ['height', 'borderRadius', 'border', 'color', 'backgroundColor', 'boxShadow']
              .every((property) => reference[property] === style[property]);
          });
        })()`);
        if (!sharedStyle) throw new Error("Mouse and tray shortcuts should share the keyboard cap styling");
        await review.screenshot("smoke_settings_shortcuts.png");
      }
    }
    console.log("[smoke] All main tabs & 5 settings sections verified.");

    await clickButtonByText("常规与记录", true);
    await waitFor(
      () => review.evalJson(`document.querySelector('button[data-reveal-mode="fixedWindow"]')?.getAttribute('data-active') === 'true'
        && document.querySelectorAll('input[type="time"]').length === 4`),
      { timeoutMs: 3_000, label: "default fixed reminder controls" },
    );

    // 验证外观主题切换即时生效且不触发脏态
    const switchedTogether = await review.evalJson(`(async () => {
      const root = document.documentElement;
      const dialog = document.querySelector('[role="dialog"]');
      document.querySelector('button[data-theme-option="dark"]').click();
      for (let frame = 0; frame < 30; frame++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        if (root.dataset.theme !== 'dark') continue;
        return [root, dialog, dialog.querySelector('aside')].map((node) => getComputedStyle(node).backgroundColor)
          .join('|') === 'rgb(26, 27, 30)|rgb(26, 27, 30)|rgb(24, 25, 28)';
      }
      return false;
    })()`);
    if (!switchedTogether) throw new Error("The first dark frame should update the canvas, modal and sidebar together");
    await waitFor(
      () => review.evalJson(`document.documentElement.dataset.theme === 'dark'
        && !document.querySelector('[aria-label="未保存的设置更改"]')`),
      { timeoutMs: 3_000, label: "theme switch applies immediately without triggering dirty save bar" },
    );
    await waitFor(
      async () => (await Promise.all([edge, capture].map((session) =>
        session.evalJson(`document.documentElement.dataset.theme === 'dark'`),
      ))).every(Boolean),
      { timeoutMs: 3_000, label: "dark theme reaches both prewarmed desktop windows" },
    );
    await review.evalJson(`document.querySelector('button[data-theme-option="light"]').click()`);
    await waitFor(
      () => review.evalJson(`document.documentElement.dataset.theme === 'light'
        && !document.querySelector('[aria-label="未保存的设置更改"]')`),
      { timeoutMs: 3_000, label: "theme switch back to light without dirty bar" },
    );

    await review.evalJson(`document.querySelector('button[data-reveal-mode="afterCapture"]').click()`);
    await waitFor(
      () => review.evalJson(`document.querySelector('select[aria-label="延迟小时数"]')?.value === '5'
        && !document.querySelector('input[type="time"]')
        && Boolean(document.querySelector('[aria-label="未保存的设置更改"]'))`),
      { timeoutMs: 3_000, label: "five-hour delayed reminder controls with floating dirty save bar" },
    );
    await review.screenshot("smoke_settings_reminder.png");
    await review.evalJson(`(() => {
      const selection = document.querySelector('select[aria-label="延迟小时数"]');
      selection.value = '8';
      selection.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await clickButtonByText("保存修改");
    await waitFor(
      async () => {
        const settings = await review.evalJson(`window.__TAURI_INTERNALS__.invoke('get_settings')`);
        return settings.revealMode === "afterCapture" && settings.revealDelayHours === 8
          && await review.evalJson(`!document.querySelector('[aria-label="未保存的设置更改"]')`);
      },
      { timeoutMs: 3_000, label: "delayed reminder persisted via IPC" },
    );

    // 验证外部入口兼容：settings_voice 自动展开语音配置，telemetry 定位使用统计
    await review.evalJson(`window.__TAURI_INTERNALS__.invoke('open_review_window', { initialTab: 'settings_voice' })`);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[role="dialog"][aria-label="设置"]'))
        && Boolean(document.querySelector('input[aria-label="讯飞 APPID"]'))`),
      { timeoutMs: 3_000, label: "settings_voice route opens AI & Voice and expands voice config" },
    );
    await review.evalJson(`window.__TAURI_INTERNALS__.invoke('open_review_window', { initialTab: 'telemetry' })`);
    await waitFor(
      () => review.evalJson(`document.querySelector('[role="dialog"][aria-label="设置"]')?.innerText.includes('全部数据仅保存在本机')`),
      { timeoutMs: 3_000, label: "telemetry route opens Usage Stats section" },
    );
    console.log("[smoke] Reminder mode switching, instant theme, persistence and legacy deep-link compatibility verified.");

    for (const s of sessions) {
      allErrors.push(...s.errors);
    }
    if (allErrors.length > 0) {
      throw new Error(`Console/runtime errors detected:\n${allErrors.join("\n")}`);
    }

    console.log("[smoke] PASS — Release binary verified end-to-end with zero errors.");
  } finally {
    for (const s of sessions) s.close();
    compositorFixture?.kill();
    stopApp();
    await sleep(300);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
}

run().catch((err) => {
  console.error("[smoke] FAIL:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
