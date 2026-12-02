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

  console.log(`[smoke] Launching isolated Release binary (CDP port ${CDP_PORT})...`);
  const child = spawn(EXE_PATH, [], {
    cwd: ROOT,
    stdio: "ignore",
    env: {
      ...process.env,
      QUERYBEACON_TEST_DATA_DIR: tmpDir,
      WEBVIEW2_USER_DATA_FOLDER: webviewDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    },
  });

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

    // 2. 验证停靠小块已挂载且零报错
    const edgeButtonExists = await waitFor(
      () => edge.evalJson(`Boolean(document.querySelector('button[aria-label*="停靠小块"]'))`),
      { timeoutMs: 5_000, label: "edge dock button mount" },
    );
    if (!edgeButtonExists) throw new Error("Edge dock button failed to mount");
    await waitFor(
      () => capture.evalJson(`Boolean(document.querySelector('.qb-bubble-shell textarea'))`),
      { timeoutMs: 5_000, label: "capture input mount" },
    );

    // 3. 若首次启动无 API Key 自动弹出了引导设置窗，先验证非白屏再关闭，确保后续测试“从零动态创建主面板”
    await sleep(450);
    const initialTargets = await listTargets();
    const initialReviewTarget = findWindowTarget(initialTargets, "review");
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
      { text: "切换记录的第三条正文", note: "第三条的批注", tags: ["协作设计"] },
    ];
    const db = new DatabaseSync(path.join(tmpDir, "querybeacon.db"));
    try {
      const now = Date.now();
      db.prepare(`INSERT INTO beacons (uuid, raw_input, input_mode, context_source, source_app,
        source_title, status, created_at, reviewed_at, expires_at, user_note)
        VALUES ('smoke-delete-undo', ?, 'normal', 'None', '', '', 'archived', ?, ?, ?, ?)`)
        .run(deletedRecordText, now, now, now, deletedRecordNote);
      const insertReady = db.prepare(`INSERT INTO beacons (uuid, raw_input, input_mode, context_source,
        source_app, source_title, source_anchor, status, created_at, analyzed_at, expires_at, user_note)
        VALUES (?, ?, 'normal', 'None', '', ?, ?, 'ready', ?, ?, ?, ?)`);
      const insertAnalysis = db.prepare(`INSERT INTO beacon_analyses (beacon_id, restored_question, hook_sentence,
        core_insights_json, modules_json, topic_tags_json, model_used, created_at)
        VALUES (?, '测试问题', '测试线索', '[]', ?, ?, 'smoke', ?)`);
      for (const [index, { text, note, tags, modules = [], sourceTitle = "", sourceAnchor = null }] of readyRecords.entries()) {
        const id = insertReady.run(
          `smoke-ready-${index}`, text, sourceTitle, sourceAnchor,
          now - 1000 * (index + 1), now, now + 60_000, note,
        ).lastInsertRowid;
        insertAnalysis.run(id, JSON.stringify(modules), JSON.stringify(tags), now);
      }
    } finally {
      db.close();
    }

    // 4. 从独立 Windows 文本控件读取真实选区，覆盖两个生产入口。
    const verifyNativeSelection = (label) => waitFor(
      () => capture.evalJson(`(() => {
        const preview = document.getElementById('capture-selection-preview');
        return Boolean(document.querySelector('.qb-bubble-open') &&
          document.querySelector('button[aria-controls="capture-selection-preview"]') &&
          preview?.textContent.includes('QueryBeacon native selection 49037'));
      })()`),
      { timeoutMs: 5_000, label },
    );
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
        const text = await review.evalJson(`document.body.innerText.trim()`);
        if (
          text.includes("QueryBeacon") &&
          text.includes("待批阅") &&
          text.includes("全部记录") &&
          text.includes("设置")
        ) {
          return text;
        }
        return null;
      },
      { timeoutMs: 8_000, label: "beacon-review non-blank DOM render" },
    );
    if (renderedText.includes("界面加载出现异常")) {
      throw new Error(`Review window hit ErrorBoundary: ${renderedText}`);
    }
    console.log("[smoke] Main panel created & rendered cleanly (zero white screen).");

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
    const verifyAiDisclosure = async () => {
      await waitFor(() => review.evalJson(`Array.from(document.querySelectorAll('button')).some(
        (button) => button.innerText.includes('查看AI线索') && !button.innerText.includes('个视角'),
      )`), { timeoutMs: 3_000, label: "collapsed AI disclosure omits the perspective count" });
      await clickButtonByText("查看AI线索");
      await clickButtonByText("直观类比", true);
      await waitFor(() => review.evalJson(`document.body.innerText.includes('测试类比内容')`), {
        timeoutMs: 3_000, label: "expanded AI disclosure still shows the selected perspective",
      });
      await clickButtonByText("收起AI线索");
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

    await clickButtonByText("全部记录");
    await waitFor(
      () =>
        review.evalJson(
          `Boolean(document.querySelector('input[placeholder*="搜索记过的问题"]'))`,
        ),
      { timeoutMs: 3_000, label: "Records tab search bar" },
    );
    await review.screenshot("smoke_records.png");
    for (const record of [readyRecords[1], editedThirdRecord]) await verifyRecordSwitch(record);
    await verifyRecordSwitch(readyRecords[1]);
    await verifySourceOnlyContext();
    await verifyAiDisclosure();
    console.log("[smoke] AI disclosure verified in both record views.");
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
      Array.from(document.querySelectorAll('button')).some((b) => b.innerText.includes('恢复到待批阅'))
    `);
    const verifyRestoredRecord = async (label) => {
      await waitFor(() => review.evalJson(`document.body.innerText.includes(${JSON.stringify(deletedRecordText)})`), {
        timeoutMs: 3_000, label,
      });
      await clickButtonByText(deletedRecordText);
      await waitFor(isRestoredRecordVisible, { timeoutMs: 3_000, label: `${label} with its original status and note` });
    };
    const deleteRecord = async () => {
      await clickButtonByText("删除", true);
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

    await clickButtonByText("设置");
    for (const [navLabel, heading] of [
      ["AI 模型配置", "AI 模型配置"],
      ["语音输入", "语音输入"],
      ["捕获与提醒", "捕获与提醒节奏"],
      ["笔记与隐私", "笔记导出与隐私保护"],
      ["快捷键引导", "快捷键与操作引导"],
      ["统计与诊断", "使用统计与后台诊断"],
    ]) {
      await clickButtonByText(navLabel);
      await waitFor(
        () => review.evalJson(`document.body.innerText.includes(${JSON.stringify(heading)})`),
        { timeoutMs: 3_000, label: `Settings section ${navLabel}` },
      );
      if (navLabel === "AI 模型配置") {
        const select = async (id, value) => {
          await review.evalJson(`(() => {
            const element = document.getElementById(${JSON.stringify(id)});
            element.value = ${JSON.stringify(value)};
            element.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
        };
        const readModelFields = () => review.evalJson(`({
          baseUrl: document.querySelector('input[placeholder="https://api.deepseek.com/v1"]').value,
          model: document.querySelector('input[placeholder="例如 deepseek-flash"]').value,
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
        await review.screenshot("smoke_settings_ai.png");
        await clickButtonByText("全部记录");
        await clickButtonByText("设置");
        await waitFor(
          async () => {
            const fields = await readModelFields();
            return fields.model === before.model && fields.baseUrl === before.baseUrl;
          },
          { timeoutMs: 3_000, label: "unsaved model selection does not replace the saved model" },
        );
        console.log("[smoke] Company grouping, model de-duplication and access routes verified.");
      }
    }
    console.log("[smoke] All main tabs & 5 settings sections verified.");

    await clickButtonByText("捕获与提醒");
    await waitFor(
      () => review.evalJson(`document.querySelector('input[name="revealMode"]:checked')?.value === 'fixedWindow'
        && document.querySelectorAll('input[type="time"]').length === 4`),
      { timeoutMs: 3_000, label: "default fixed reminder controls" },
    );
    await review.evalJson(`document.querySelector('input[value="afterCapture"]').click()`);
    await waitFor(
      () => review.evalJson(`document.querySelector('select')?.value === '5'
        && !document.querySelector('input[type="time"]')`),
      { timeoutMs: 3_000, label: "five-hour delayed reminder controls" },
    );
    await review.screenshot("smoke_settings_reminder.png");
    await review.evalJson(`(() => {
      const selection = document.querySelector('select');
      selection.value = '8';
      selection.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await clickButtonByText("保存修改");
    await waitFor(
      async () => {
        const settings = await review.evalJson(`window.__TAURI_INTERNALS__.invoke('get_settings')`);
        return settings.revealMode === "afterCapture" && settings.revealDelayHours === 8;
      },
      { timeoutMs: 3_000, label: "delayed reminder persisted via IPC" },
    );
    console.log("[smoke] Reminder mode switching and persistence verified.");

    for (const s of sessions) {
      allErrors.push(...s.errors);
    }
    if (allErrors.length > 0) {
      throw new Error(`Console/runtime errors detected:\n${allErrors.join("\n")}`);
    }

    console.log("[smoke] PASS — Release binary verified end-to-end with zero errors.");
  } finally {
    for (const s of sessions) s.close();
    if (child.pid) {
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
