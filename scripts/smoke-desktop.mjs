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
    child = spawn(EXE_PATH, [], {
      cwd: ROOT,
      stdio: "ignore",
      env: {
        ...process.env,
        QUERYBEACON_TEST_DATA_DIR: tmpDir,
        WEBVIEW2_USER_DATA_FOLDER: webviewDir,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
      },
    });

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
    if (!(await edge.evalJson(`matchMedia('(prefers-reduced-motion: reduce)').matches`))) {
      const splashTarget = await waitFor(
        async () => findWindowTarget(await listTargets(), "splash"),
        { timeoutMs: 4_000, intervalMs: 25, label: "splash animation target" },
      );
      const splash = await attach(splashTarget, "splash");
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
    const db = new DatabaseSync(path.join(tmpDir, "querybeacon.db"));
    try {
      const now = Date.now();
      db.prepare(`INSERT INTO beacons (uuid, raw_input, input_mode, context_source, source_app,
        source_title, status, created_at, reviewed_at, expires_at, user_note)
        VALUES ('smoke-delete-undo', ?, 'normal', 'None', '', '', 'archived', ?, ?, ?, ?)`)
        .run(deletedRecordText, now, now, now, deletedRecordNote);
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
          const hasTabs = text.includes("QueryBeacon") && text.includes("待批阅") && text.includes("全部记录");
          const hasSettingsIcon = Boolean(document.querySelector('button[aria-label="设置"]'));
          const hasWinControls = Boolean(
            document.querySelector('button[aria-label="最小化"]') &&
            document.querySelector('button[aria-label="最大化窗口"]') &&
            document.querySelector('button[aria-label="关闭窗口"]')
          );
          return hasTabs && hasSettingsIcon && hasWinControls ? text : null;
        })()`);
        return ready;
      },
      { timeoutMs: 8_000, label: "beacon-review non-blank DOM render with two-tab header and window controls" },
    );
    if (renderedText.includes("界面加载出现异常")) {
      throw new Error(`Review window hit ErrorBoundary: ${renderedText}`);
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

    // 遍历三大主 Tab 与五个设置子分组
    await clickButtonByText("待批阅");
    await waitFor(
      () => review.evalJson(`document.body.innerText.includes("待批阅")`),
      { timeoutMs: 3_000, label: "Review tab content" },
    );
    await review.screenshot("smoke_review.png");
    const reviewEditText = "在待批阅更新的正文";
    const recordsEditText = "在全部记录更新的正文";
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
    const waitForBeaconText = (text, listed = true) => waitFor(
      () => review.evalJson(`${bodyEditor}?.value === ${JSON.stringify(text)} &&
        Array.from(document.querySelectorAll('aside button')).some((button) =>
          button.textContent.includes(${JSON.stringify(text)})) === ${listed}`),
      { timeoutMs: 3_000, label: `record detail and search results reflect "${text}"` },
    );
    const verifyRecordSwitch = async ({ text, note }) => {
      await clickButtonByText(text);
      await waitFor(
        () => review.evalJson(`(() => {
          const bodies = document.querySelectorAll('textarea[aria-label="记录正文"]');
          const notes = document.querySelectorAll('textarea[aria-label="Markdown 批注"]');
          return bodies.length === 1 && bodies[0].value === ${JSON.stringify(text)} &&
            notes.length === 1 && notes[0].value === ${JSON.stringify(note ?? "")};
        })()`),
        { timeoutMs: 3_000, label: `one body and one note for the selected record "${text}"` },
      );
    };

    const verifyImageClip = async (text, fromCache) => {
      const readClip = `(() => {
        const clip = document.querySelector('.qb-context-clip');
        const thumb = clip?.querySelector('button.qb-context-thumb');
        const note = document.querySelector('textarea[aria-label="Markdown 批注"]');
        if (!clip || !thumb || !note) return null;
        const { x, y, width, height } = clip.getBoundingClientRect();
        return { bounds: [x, y, width, height, note.getBoundingClientRect().top],
          ready: !thumb.disabled && Boolean(thumb.querySelector('img')?.naturalWidth),
          enabled: !thumb.disabled };
      })()`;
      const first = await review.evalJson(`new Promise((resolve) => {
        const button = [...document.querySelectorAll('aside button')]
          .find((row) => row.textContent.includes(${JSON.stringify(text)}));
        if (!button) return resolve(null);
        const observer = new MutationObserver(() => {
          if (${bodyEditor}?.value !== ${JSON.stringify(text)}) return;
          observer.disconnect();
          clearTimeout(deadline);
          resolve(${readClip});
        });
        observer.observe(document.querySelector('main'), { childList: true, subtree: true });
        const deadline = setTimeout(() => { observer.disconnect(); resolve(null); }, 1500);
        button.click();
      })`);
      if (!first || (fromCache && !first.enabled)) {
        throw new Error("The screenshot record should reserve its thumbnail on the first render and reuse it on return");
      }
      const ready = await waitFor(async () => {
        const clip = await review.evalJson(readClip);
        return clip?.ready ? clip : null;
      }, { timeoutMs: 3_000, label: "stored screenshot thumbnail decoded" });
      if (ready.bounds.some((value, index) => Math.abs(value - first.bounds[index]) > 1)) {
        throw new Error(`The context card or notes moved when the thumbnail loaded: ${JSON.stringify({ first, ready })}`);
      }
      await review.evalJson(`document.querySelector('button.qb-context-thumb').click()`);
      await waitFor(() => review.evalJson(`Boolean(document.querySelector('img[alt="现场截图原图"]')?.naturalWidth)`), {
        timeoutMs: 3_000, label: "open the full screenshot from its thumbnail",
      });
      await review.evalJson(`document.querySelector('button[aria-label="关闭截图预览"]').click()`);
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
      // 点击半窗外部正文区应自动平滑收起 AI 半窗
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
    const verifySourceOnlyContext = () => waitFor(
      () => review.evalJson(`(() => {
        const clip = document.querySelector('.qb-context-clip');
        const source = clip?.querySelector('button.qb-source-link');
        return Boolean(clip?.querySelector('.qb-context-spine') &&
          clip.querySelector('svg.lucide-quote') &&
          source?.textContent.includes('源自') && source.textContent.includes('上下文来源示例'));
      })()`),
      { timeoutMs: 3_000, label: "source-only detail uses the quote card and a source link" },
    );
    for (const record of readyRecords) {
      if (record.imagePath) await verifyImageClip(record.text, false);
      await verifyRecordSwitch(record);
      if (record.modules) await verifyAiDisclosure();
      if (record.sourceTitle) {
        await verifySourceOnlyContext();
        await review.screenshot("smoke_review_source_only.png");
      }
    }
    await verifyRecordSwitch(readyRecords[0]);
    await waitFor(
      () => review.evalJson(`!document.querySelector('.qb-context-clip') &&
        !Array.from(document.querySelectorAll('span')).some((span) => /^\\d+\\s*\\/\\s*\\d+$/.test(span.textContent.trim()))`),
      { timeoutMs: 3_000, label: "pure thoughts show neither a context card nor a review position badge" },
    );
    const queueToggle = (label) => review.evalJson(`document.querySelector('button[aria-label="${label}"]').click()`);
    await queueToggle("收起待批队列");
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('button[aria-label="展开待批队列"]'))`),
      { timeoutMs: 3_000, label: "collapsed review queue can be reopened from the detail" },
    );
    await queueToggle("展开待批队列");
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('button[aria-label="收起待批队列"]'))`),
      { timeoutMs: 3_000, label: "review queue restored" },
    );
    const addTagTrigger = `document.querySelector('button[aria-label="添加标签"]')`;
    await review.evalJson(`${addTagTrigger}.click()`);
    await waitFor(
      () => review.evalJson(`${tagEditor}?.getAttribute('role') === 'dialog' &&
        ${tagInput} === document.activeElement && !document.querySelector('[data-editing-tag]')`),
      { timeoutMs: 3_000, label: "untagged queued record opens the same popover with search focused" },
    );
    await review.send("Input.insertText", { text: "未保存的标签" });
    await verifyRecordSwitch(readyRecords[2]);
    await verifyRecordSwitch(readyRecords[0]);
    await review.evalJson(`${addTagTrigger}.click()`);
    await waitFor(
      () => review.evalJson(`${tagInput}?.value === '' && ${tagInput} === document.activeElement`),
      { timeoutMs: 3_000, label: "switching records resets the popover and its uncommitted search" },
    );
    await pressTagKey("Escape", 27);
    await waitFor(
      () => review.evalJson(`!${tagEditor} && ${addTagTrigger} === document.activeElement`),
      { timeoutMs: 3_000, label: "Escape closes the popover and restores trigger focus" },
    );
    await verifyRecordSwitch(readyRecords[2]);
    const editedThirdRecord = { ...readyRecords[2], text: "切换时自动保存的第三条正文" };
    await editBeaconText(editedThirdRecord.text);
    await verifyRecordSwitch(readyRecords[0]);
    await waitFor(() => review.evalJson(`Array.from(document.querySelectorAll('aside button'))
      .some((button) => button.textContent.includes(${JSON.stringify(editedThirdRecord.text)}))`),
    { timeoutMs: 3_000, label: "switching records saves the draft to its own record" });
    await verifyRecordSwitch(editedThirdRecord);
    await verifyRecordSwitch(readyRecords[0]);
    await editBeaconText(reviewEditText);
    await waitForBeaconText(reviewEditText);
    await waitFor(() => review.evalJson(`document.activeElement === ${bodyEditor} &&
      document.querySelector('[role="status"]')?.textContent === '正文已自动保存'`),
    { timeoutMs: 3_000, label: "typing pause autosaves without leaving the editor" });
    await review.screenshot("smoke_review_text_edit.png");
    await review.evalJson(`${bodyEditor}.blur()`);

    await clickButtonByText("标为已阅", true);
    await waitForUndoFade("已阅");
    await waitFor(() => review.evalJson(`!document.querySelector('.qb-undo-toast')`), {
      timeoutMs: 1_000, label: "mark-as-read undo disappears after fading",
    });

    const recordsFirstFrame = await review.evalJson(`(async () => {
      const nav = document.querySelector('[aria-label="主视图切换"]');
      [...nav.querySelectorAll('button')].find((button) => button.textContent.includes('全部记录')).click();
      for (let frame = 0; frame < 30; frame++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        if (!document.querySelector('.qb-search-box input')) continue;
        const active = document.querySelector('.qb-record-item[data-active="true"]');
        const bodies = document.querySelectorAll('textarea[aria-label="记录正文"]');
        const notes = document.querySelectorAll('textarea[aria-label="Markdown 批注"]');
        return bodies.length === 1 && notes.length === 1 && active?.textContent.includes(bodies[0].value);
      }
      return false;
    })()`);
    if (!recordsFirstFrame) throw new Error("Records view should show the selected row and its detail in the same frame");
    await waitFor(
      () =>
        review.evalJson(
          `Boolean(document.querySelector('input[placeholder*="搜索记过的问题"]'))`,
        ),
      { timeoutMs: 3_000, label: "Records tab search bar" },
    );
    await review.screenshot("smoke_records.png");
    for (const record of [readyRecords[1], editedThirdRecord]) {
      if (record.imagePath) await verifyImageClip(record.text, true);
      await verifyRecordSwitch(record);
    }
    console.log("[smoke] Screenshot card keeps its first-render bounds and thumbnail on both record paths.");
    await verifyRecordSwitch(readyRecords[1]);
    await verifySourceOnlyContext();
    await verifyAiDisclosure();
    console.log("[smoke] AI disclosure verified in both record views.");
    await clickButtonByText(failedRecordText);
    await waitFor(
      () => review.evalJson(`(() => {
        const footer = document.querySelector('footer.qb-detail-footer');
        const retry = footer?.querySelector('button[data-ai-trigger="failed"]');
        const save = Array.from(footer?.querySelectorAll('button') ?? []).find((b) => b.innerText.trim() === '存为笔记');
        if (!retry || !save) return false;
        const retryStyle = getComputedStyle(retry);
        const retryRect = retry.getBoundingClientRect();
        const saveRect = save.getBoundingClientRect();
        return retry.innerText.trim() === '重新整理' &&
          retryRect.right < saveRect.left &&
          retryStyle.backgroundColor === 'rgba(0, 0, 0, 0)' &&
          retryStyle.borderTopColor === 'rgba(0, 0, 0, 0)';
      })()`),
      { timeoutMs: 3_000, label: "failed record shows borderless retry trigger to the left of save button" },
    );
    await verifyRecordSwitch(readyRecords[1]);
    console.log("[smoke] Failed record footer layout verified.");
    // 标题下的只读标签仍可筛选，编辑在独立浮层内完成。
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('button[data-topic-tag="心流"]')) &&
        !document.querySelector('button[aria-label="移除标签 心流"]')`),
      { timeoutMs: 3_000, label: "read-only topic tag below title without delete button" },
    );
    await review.evalJson(`document.querySelector('button[data-topic-tag="心流"]').click()`);
    const recordsSearch = `document.querySelector('.qb-search-box input')`;
    await waitFor(
      () =>
        review.evalJson(`(() => {
          const search = ${recordsSearch};
          const chip = document.querySelector('[data-selected-tag="心流"]');
          const tagBtn = document.querySelector('button[data-topic-tag="心流"]');
          const clearBtn = document.querySelector('button[aria-label="清空搜索"]');
          const items = Array.from(document.querySelectorAll('aside button'));
          return search?.value === '' &&
            Boolean(chip) &&
            tagBtn?.getAttribute('data-active') === 'true' &&
            Boolean(clearBtn) &&
            items.length === 1 &&
            items[0].textContent.includes(${JSON.stringify(readyRecords[1].text)});
        })()`),
      { timeoutMs: 3_000, label: "clicking a topic tag mounts an inline search token and filters records" },
    );
    await review.evalJson(`document.querySelector('button[data-topic-tag="心流"]').click()`);
    await waitFor(
      () =>
        review.evalJson(`(() => {
          const chip = document.querySelector('[data-selected-tag="心流"]');
          const items = document.querySelectorAll('aside button');
          return !chip && items.length >= 3;
        })()`),
      { timeoutMs: 3_000, label: "clicking the active topic tag clears the inline tag token" },
    );
    const editTagTrigger = `document.querySelector('button[aria-label="编辑标签"]')`;
    const tagLayout = `JSON.stringify([${bodyEditor}, document.querySelector('button[data-topic-tag="心流"]'),
      document.querySelector('textarea[aria-label="Markdown 批注"]')].map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return [x, y, width, height];
      }))`;
    const beforeTagEditor = await review.evalJson(tagLayout);
    await review.evalJson(`${editTagTrigger}.click()`);
    await waitFor(
      () => review.evalJson(`(() => {
        const panel = ${tagEditor};
        if (!panel || document.activeElement !== ${tagInput}) return false;
        const box = panel.getBoundingClientRect();
        const row = ${editTagTrigger}.parentElement.getBoundingClientRect();
        return ${tagLayout} === ${JSON.stringify(beforeTagEditor)} &&
          Math.abs(box.left - row.left) <= 1 &&
          box.width <= 310 && box.right <= innerWidth && box.bottom <= innerHeight &&
          Boolean(panel.querySelector('[data-tag-suggestion="协作设计"]'));
      })()`),
      { timeoutMs: 3_000, label: "popover aligns with tag row, keeps the layout stable and shows reusable tags" },
    );
    await review.screenshot("smoke_tag_popover.png");
    await review.send("Input.insertText", { text: "协作" });
    await pressTagKey("ArrowDown", 40);
    await pressTagKey("Enter", 13);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-editing-tag="协作设计"]')) && ${tagInput}?.value === ''`),
      { timeoutMs: 3_000, label: "keyboard selects the full reusable label rather than creating the search prefix" },
    );
    await review.send("Input.insertText", { text: "职场" });
    await pressTagKey("Enter", 13);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-editing-tag="职场"]')) &&
        Boolean(document.querySelector('button[data-topic-tag="职场"]')) && ${tagInput}?.value === ''`),
      { timeoutMs: 3_000, label: "new tag renders immediately in the popover and read-only row" },
    );
    await review.evalJson(`document.querySelector('button[aria-label="移除标签 职场"]').click()`);
    await waitFor(
      () => review.evalJson(`!document.querySelector('[data-editing-tag="职场"]') &&
        document.querySelector('[role="status"]')?.textContent === '已移除 #职场'`),
      { timeoutMs: 3_000, label: "removing tag shows 5s undo toast" },
    );
    await review.send("Input.insertText", { text: "之后新增" });
    await pressTagKey("Enter", 13);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-editing-tag="之后新增"]'))`),
      { timeoutMs: 3_000, label: "add another tag before undoing a removal" },
    );
    await clickButtonByText("撤销", true);
    await waitFor(
      () => review.evalJson(`Boolean(document.querySelector('[data-editing-tag="职场"]')) &&
        Boolean(document.querySelector('[data-editing-tag="之后新增"]'))`),
      { timeoutMs: 3_000, label: "undo restores only the removed tag and keeps the subsequent addition" },
    );
    const titlePoint = await review.evalJson(`(() => {
      const box = ${bodyEditor}.getBoundingClientRect();
      return { x: box.left + 10, y: box.top + 10 };
    })()`);
    await review.send("Input.dispatchMouseEvent", { ...titlePoint, type: "mousePressed", button: "left", clickCount: 1 });
    await review.send("Input.dispatchMouseEvent", { ...titlePoint, type: "mouseReleased", button: "left", clickCount: 1 });
    await waitFor(
      () => review.evalJson(`!${tagEditor} && Boolean(document.querySelector('button[data-topic-tag="职场"]'))`),
      { timeoutMs: 3_000, label: "clicking the document closes the editor and keeps saved tags" },
    );
    console.log("[smoke] Tag popover layout, keyboard, reuse, save, dismiss and targeted undo verified in both record views.");
    await review.evalJson(`${recordsSearch}.focus()`);
    await review.send("Input.insertText", { text: reviewEditText });
    await waitForBeaconText(reviewEditText);
    await editBeaconText(recordsEditText);
    await review.evalJson(`${bodyEditor}.blur()`);
    await clickButtonByText("存为笔记", true);
    await waitForBeaconText(recordsEditText, false);
    const exportDir = path.join(tmpDir, "export");
    await waitFor(
      () => fs.readdirSync(exportDir).some((file) =>
        file.endsWith(".md") &&
        fs.readFileSync(path.join(exportDir, file), "utf8").includes(`# ${recordsEditText}\n`)),
      { timeoutMs: 3_000, label: "Markdown export uses the edited record text" },
    );
    await review.evalJson(`(() => {
      const search = ${recordsSearch};
      search.focus();
      search.select();
    })()`);
    await review.send("Input.insertText", { text: recordsEditText });
    await waitForBeaconText(recordsEditText);
    console.log("[smoke] Inline autosave, search after editing and Markdown export verified.");
    await review.evalJson(`(() => {
      const search = ${recordsSearch};
      search.focus();
      search.select();
    })()`);
    await review.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", windowsVirtualKeyCode: 8 });
    await review.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", windowsVirtualKeyCode: 8 });

    const isRestoredRecordVisible = () => review.evalJson(`
      document.body.innerText.includes(${JSON.stringify(deletedRecordText)}) &&
      document.querySelector('textarea[aria-label="Markdown 批注"]')?.value === ${JSON.stringify(deletedRecordNote)} &&
      Boolean(document.querySelector('button[aria-label="恢复到待批阅"]')) &&
      Boolean(document.querySelector('button[aria-label="复制 Markdown"]'))
    `);
    const verifyRestoredRecord = async (label) => {
      await waitFor(() => review.evalJson(`document.body.innerText.includes(${JSON.stringify(deletedRecordText)})`), {
        timeoutMs: 3_000, label,
      });
      await clickButtonByText(deletedRecordText);
      await waitFor(isRestoredRecordVisible, { timeoutMs: 3_000, label: `${label} with its original status and note` });
    };
    const deleteRecord = async () => {
      const clickedDelete = await review.evalJson(`(() => {
        const btn = document.querySelector('button[aria-label="删除"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!clickedDelete) throw new Error("Delete icon button not found in records footer");
      await sleep(180);
      await clickButtonByText("确认删除", true);
      await waitFor(
        () => review.evalJson(`!document.body.innerText.includes(${JSON.stringify(deletedRecordText)}) &&
          document.querySelector('[role="status"]')?.innerText === '已删除该记录'`),
        { timeoutMs: 3_000, label: "record disappears and offers undo" },
      );
    };
    await verifyRestoredRecord("archived fixture");
    await deleteRecord();
    await clickButtonByText("撤销", true);
    await verifyRestoredRecord("record restored by undo button");
    await deleteRecord();
    await review.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true }))`);
    await verifyRestoredRecord("record restored by Ctrl+Z");
    await deleteRecord();
    await waitForUndoFade("已删除该记录");
    await waitFor(
      () => review.evalJson(`!document.querySelector('[role="status"]') &&
        !document.body.innerText.includes(${JSON.stringify(deletedRecordText)})`),
      { timeoutMs: 6_000, label: "five-second delete undo expires" },
    );
    console.log("[smoke] Delete undo verified through the button and Ctrl+Z. Both undo prompts fade out at expiry.");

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
      ["笔记导出", "设置「存为笔记」的本地保存位置与文件格式"],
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
          return gestures.length === 2 && gestures.every((gesture) => {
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
      const nav = document.querySelector('[aria-label="主视图切换"]');
      document.querySelector('button[data-theme-option="dark"]').click();
      for (let frame = 0; frame < 30; frame++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        if (root.dataset.theme !== 'dark') continue;
        return [root, dialog, dialog.querySelector('aside'), nav].map((node) => getComputedStyle(node).backgroundColor)
          .join('|') === 'rgb(26, 27, 30)|rgb(26, 27, 30)|rgb(24, 25, 28)|rgb(37, 39, 44)';
      }
      return false;
    })()`);
    if (!switchedTogether) throw new Error("The first dark frame should update the canvas, modal, sidebar and navigation together");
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
    if (child?.pid) {
      try {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
          stdio: "ignore",
        });
      } catch {
        // process may already have exited
      }
    }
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
