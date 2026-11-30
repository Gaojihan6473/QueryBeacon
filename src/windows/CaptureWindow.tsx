import { ArrowUp, ChevronDown, LayoutGrid, Lock, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ipc } from "../shared/ipc";
import { applyTheme, subscribeSystemTheme } from "../shared/theme";
import type { CaptureSessionContext, EdgeVisualState, ThemeMode } from "../shared/types";

const EMPTY_CTX: CaptureSessionContext = {
  source: "None",
  contextText: null,
  selectionCharLen: 0,
  sourceApp: "",
  sourceTitle: "",
  sourceAnchor: null,
  openLatencyMs: 0,
};

type BubblePhase = "hidden" | "open" | "closing";

interface SavedDraft {
  text: string;
  savedAt: number;
}

const DRAG_THRESHOLD_PX = 4;
const DEFAULT_CARD_HEIGHT = 106;
const CLOSE_ANIM_MS = 165;
const IDLE_AUTO_COLLAPSE_MS = 10_000;
const DRAFT_EXPIRE_MS = 3 * 60 * 1000;

function truncateTitle(title: string, maxLen = 20): string {
  const trimmed = title.trim();
  if (!trimmed) return "当前窗口";
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

export function CaptureWindow() {
  const [text, setText] = useState("");
  const [ctx, setCtx] = useState<CaptureSessionContext>(EMPTY_CTX);
  const [showSelection, setShowSelection] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [escapeHint, setEscapeHint] = useState<string | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>("system");
  const [phase, setPhase] = useState<BubblePhase>("hidden");
  const [dockedToEdge, setDockedToEdge] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [edgeVisualState, setEdgeVisualState] = useState<EdgeVisualState>("idle");
  const [readyCount, setReadyCount] = useState(0);
  const selectionText = ctx.source === "L1Selection" ? ctx.contextText?.trim() : undefined;

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const reservedSelectionHeightRef = useRef(0);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef("");
  const phaseRef = useRef<BubblePhase>("hidden");
  const draftRef = useRef<SavedDraft | null>(null);
  const openedAtRef = useRef<number>(performance.now());
  const suppressBlurRef = useRef(false);
  const closingTimerRef = useRef<number | null>(null);
  const escapeDelayTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastCardHeightRef = useRef(DEFAULT_CARD_HEIGHT);

  // 拖动指针追踪状态
  const dragPointerRef = useRef(false);
  const didDragRef = useRef(false);
  const dragStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragRafPendingRef = useRef(false);

  const updateText = useCallback((next: string) => {
    textRef.current = next;
    setText(next);
  }, []);

  const updatePhase = useCallback((next: BubblePhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  useEffect(() => {
    applyTheme(themeMode);
    return subscribeSystemTheme(themeMode, () => {});
  }, [themeMode]);

  const clearPendingTimers = useCallback(() => {
    if (closingTimerRef.current !== null) {
      window.clearTimeout(closingTimerRef.current);
      closingTimerRef.current = null;
    }
    if (escapeDelayTimerRef.current !== null) {
      window.clearTimeout(escapeDelayTimerRef.current);
      escapeDelayTimerRef.current = null;
    }
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const syncWindowHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextInputH = Math.min(116, Math.max(28, el.scrollHeight));
    el.style.height = `${nextInputH}px`;
    const nextCardH = Math.max(DEFAULT_CARD_HEIGHT, nextInputH + 78) + reservedSelectionHeightRef.current;
    if (Math.abs(nextCardH - lastCardHeightRef.current) > 2) {
      lastCardHeightRef.current = nextCardH;
      void ipc.resizeCaptureWindow(nextCardH);
    }
  }, []);

  useLayoutEffect(() => {
    if (phase === "open") syncWindowHeight();
  }, [phase, syncWindowHeight]);

  const collapseAndHide = useCallback(
    (flashEdge: boolean, restoreFocus = true, preserveDraft = false) => {
      if (closingTimerRef.current !== null) return;
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      if (preserveDraft) {
        if (textRef.current.trim().length > 0) {
          draftRef.current = { text: textRef.current, savedAt: Date.now() };
        } else {
          draftRef.current = null;
        }
      } else {
        draftRef.current = null;
        updateText("");
      }
      suppressBlurRef.current = true;
      setDragging(false);
      updatePhase("closing");
      closingTimerRef.current = window.setTimeout(() => {
        closingTimerRef.current = null;
        updatePhase("hidden");
        void ipc.finishCaptureHide(flashEdge, restoreFocus);
      }, CLOSE_ANIM_MS);
    },
    [updatePhase, updateText],
  );

  const focusInput = useCallback(() => {
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        const end = el.value.length;
        el.setSelectionRange(end, end);
        syncWindowHeight();
      }
    });
  }, [syncWindowHeight]);

  useEffect(() => {
    let active = true;

    void ipc.getCaptureContext().then((c) => {
      if (active) setCtx(c);
    });
    void ipc.getSettings().then((s) => {
      if (active) setThemeMode(s.theme);
    });
    void ipc.getEdgeState().then((s) => {
      if (active) {
        setEdgeVisualState(s.visualState);
        setReadyCount(s.readyCount);
      }
    });

    const unlistenPromises = [
      ipc.onCaptureOpened(({ context: nextCtx, selectionPreviewSpace }) => {
        if (!active) return;
        // 保护性暂存：若窗口尚处于打开态且有未发草稿，防止重复触发误清草稿
        if (phaseRef.current === "open" && textRef.current.trim().length > 0) {
          draftRef.current = { text: textRef.current, savedAt: Date.now() };
        }
        clearPendingTimers();
        openedAtRef.current = performance.now();
        suppressBlurRef.current = false;
        reservedSelectionHeightRef.current = selectionPreviewSpace;
        lastCardHeightRef.current = DEFAULT_CARD_HEIGHT + selectionPreviewSpace;

        const saved = draftRef.current;
        const hasValidDraft =
          saved !== null &&
          saved.text.trim().length > 0 &&
          Date.now() - saved.savedAt <= DRAFT_EXPIRE_MS;
        if (hasValidDraft && saved) {
          updateText(saved.text);
        } else {
          draftRef.current = null;
          updateText("");
        }

        setEscapeHint(null);
        setSubmitting(false);
        setDragging(false);
        setDockedToEdge(true);
        setShowSelection(false);
        setCtx(nextCtx);
        void ipc.getEdgeState().then((s) => {
          if (active) {
            setEdgeVisualState(s.visualState);
            setReadyCount(s.readyCount);
          }
        });
        // 先归位至右侧缩起态，再在下一帧丝滑吹出气泡，保证每次呼出动效 100% 连贯
        updatePhase("hidden");
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            if (!active) return;
            updatePhase("open");
            focusInput();
          });
        });
      }),
      ipc.onEdgeState((state) => {
        if (active) {
          setEdgeVisualState(state.visualState);
          setReadyCount(state.readyCount);
        }
      }),
      ipc.onThemeChanged((nextTheme) => {
        if (active) setThemeMode(nextTheme);
      }),
    ];

    return () => {
      active = false;
      clearPendingTimers();
      void Promise.all(unlistenPromises).then((fns) => fns.forEach((fn) => fn()));
    };
  }, [clearPendingTimers, focusInput, updatePhase, updateText]);

  useEffect(() => {
    const handleBlur = () => {
      if (suppressBlurRef.current || submitting || dragging || phase !== "open") return;
      // 点外部自然收起，同时暂存未发草稿（3 分钟内再呼出自动恢复，绝不丢字）
      collapseAndHide(false, false, true);
    };
    const handleFocus = () => {
      if (phase !== "open" || dragging) return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (!activeEl || (!activeEl.closest("button, a") && activeEl !== textareaRef.current)) {
        textareaRef.current?.focus();
      }
    };
    window.addEventListener("blur", handleBlur);
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("focus", handleFocus);
    };
  }, [collapseAndHide, dragging, phase, submitting]);

  // 展开态空闲守护：连续 10 秒无任何键鼠/输入动作时自动平滑收起（暂存草稿防丢字）
  useEffect(() => {
    if (phase !== "open" || dragging || submitting || escapeHint !== null) {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      return;
    }

    lastPointerPosRef.current = null;

    const resetIdleTimer = () => {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
      idleTimerRef.current = window.setTimeout(() => {
        idleTimerRef.current = null;
        collapseAndHide(false, document.hasFocus(), true);
      }, IDLE_AUTO_COLLAPSE_MS);
    };

    const handlePointerMove = (e: PointerEvent) => {
      const prev = lastPointerPosRef.current;
      if (prev && prev.x === e.clientX && prev.y === e.clientY) {
        return;
      }
      lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
      resetIdleTimer();
    };

    resetIdleTimer();

    window.addEventListener("keydown", resetIdleTimer);
    window.addEventListener("input", resetIdleTimer);
    window.addEventListener("compositionstart", resetIdleTimer);
    window.addEventListener("compositionupdate", resetIdleTimer);
    window.addEventListener("compositionend", resetIdleTimer);
    window.addEventListener("pointerdown", resetIdleTimer);
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("wheel", resetIdleTimer, { passive: true });

    return () => {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      window.removeEventListener("keydown", resetIdleTimer);
      window.removeEventListener("input", resetIdleTimer);
      window.removeEventListener("compositionstart", resetIdleTimer);
      window.removeEventListener("compositionupdate", resetIdleTimer);
      window.removeEventListener("compositionend", resetIdleTimer);
      window.removeEventListener("pointerdown", resetIdleTimer);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("wheel", resetIdleTimer);
    };
  }, [collapseAndHide, dragging, escapeHint, phase, submitting]);

  const handleStripContext = async () => {
    if (submitting || phaseRef.current !== "open") return;
    setSubmitting(true);
    suppressBlurRef.current = true;
    try {
      const nextCtx = await ipc.stripCaptureContext();
      setCtx(nextCtx);
      setShowSelection(false);
    } finally {
      setSubmitting(false);
      suppressBlurRef.current = false;
      textareaRef.current?.focus();
    }
  };

  const handleSubmit = useCallback(async () => {
    if (submitting || phaseRef.current !== "open") return;
    const trimmed = textRef.current.trim();
    if (!trimmed && !selectionText) return;
    setSubmitting(true);
    suppressBlurRef.current = true;
    const durationMs = Math.max(1, Math.round(performance.now() - openedAtRef.current));
    try {
      await ipc.submitBeacon(trimmed, durationMs);
      draftRef.current = null;
      updateText("");
      collapseAndHide(true, true, false);
    } catch {
      suppressBlurRef.current = false;
    } finally {
      setSubmitting(false);
    }
  }, [collapseAndHide, selectionText, submitting, updateText]);

  const handleEscapeHatch = useCallback(async () => {
    if (submitting || phaseRef.current !== "open") return;
    const trimmed = textRef.current.trim();
    if (!trimmed && !selectionText) return;
    setSubmitting(true);
    suppressBlurRef.current = true;
    const durationMs = Math.max(1, Math.round(performance.now() - openedAtRef.current));
    try {
      const res = await ipc.escapeToAi(trimmed, durationMs);
      draftRef.current = null;
      updateText("");
      if (res.usedUrlParam) {
        collapseAndHide(false, false, false);
      } else {
        setEscapeHint("已复制提问，按 Ctrl+V 粘贴");
        escapeDelayTimerRef.current = window.setTimeout(() => {
          escapeDelayTimerRef.current = null;
          collapseAndHide(false, false, false);
        }, 1200);
      }
    } catch {
      suppressBlurRef.current = false;
    } finally {
      setSubmitting(false);
    }
  }, [collapseAndHide, selectionText, submitting, updateText]);

  const handleOpenMainPanel = () => {
    if (submitting || phase !== "open") return;
    collapseAndHide(false, false, true);
    void ipc.openReviewWindow();
  };

  // 整窗快捷键监听：只要捕获窗展开即生效（防光标离开输入框失灵），同时保护 IME 选词与按钮原生回车
  useEffect(() => {
    if (phase !== "open") return;

    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;

      if (e.key === "Escape") {
        e.preventDefault();
        collapseAndHide(false, true, false);
        return;
      }

      if (dragging || submitting) return;

      if (e.key === "Enter") {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const target = e.target as HTMLElement | null;

        if (e.shiftKey) {
          e.preventDefault();
          void handleEscapeHatch();
          return;
        }

        // 焦点位于按钮或链接上时放行原生点击，避免误把未写完内容直接提交
        if (target?.closest("button, a")) {
          return;
        }

        e.preventDefault();
        void handleSubmit();
      }
    };

    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [collapseAndHide, dragging, handleEscapeHatch, handleSubmit, phase, submitting]);

  // 气泡浮窗自由拖动：卡片内任意非输入/非按钮区按住即可流畅拖动，靠近右缘自动磁吸同步停靠高度
  const handleCardPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || phase !== "open") return;
    const target = e.target as HTMLElement;
    if (target.closest("textarea, button, input, a, #capture-selection-preview")) {
      return;
    }
    e.preventDefault();
    dragPointerRef.current = true;
    didDragRef.current = false;
    dragStartRef.current = { x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleCardPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragPointerRef.current) return;

    if (!didDragRef.current) {
      const dx = e.clientX - dragStartRef.current.x;
      const dy = e.clientY - dragStartRef.current.y;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) {
        return;
      }
      didDragRef.current = true;
      suppressBlurRef.current = true;
      setDragging(true);
      void ipc.beginCaptureDrag();
    }

    if (!dragRafPendingRef.current) {
      dragRafPendingRef.current = true;
      window.requestAnimationFrame(() => {
        dragRafPendingRef.current = false;
        if (dragPointerRef.current && didDragRef.current) {
          void ipc
            .updateCaptureDrag()
            .then((dragState) => {
              setDockedToEdge(dragState.dockedToEdge);
            })
            .catch(() => {});
        }
      });
    }
  };

  const finishCardDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragPointerRef.current) return;
    dragPointerRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const wasDragging = didDragRef.current;
    didDragRef.current = false;

    if (wasDragging) {
      setDragging(false);
      void ipc
        .endCaptureDrag()
        .then((dragState) => {
          setDockedToEdge(dragState.dockedToEdge);
        })
        .catch(() => {})
        .finally(() => {
          suppressBlurRef.current = false;
          textareaRef.current?.focus();
        });
    } else {
      textareaRef.current?.focus();
    }
  };

  const renderCapsule = () => {
    if (selectionText) {
      return (
        <span
          className="inline-flex h-[26px] max-w-[260px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium"
          style={{
            backgroundColor: "var(--chip-bg)",
            border: "1px solid var(--chip-border)",
            color: "var(--text-secondary)",
          }}
        >
          <button
            type="button"
            aria-expanded={showSelection}
            aria-controls="capture-selection-preview"
            onClick={() => setShowSelection((current) => !current)}
            className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-full border-0 bg-transparent p-0 text-inherit"
          >
            <span className="truncate">已附带选区 · {ctx.selectionCharLen}字</span>
            <ChevronDown
              size={12}
              aria-hidden="true"
              className={`qb-capture-selection-chevron shrink-0 ${showSelection ? "rotate-180" : ""}`}
            />
          </button>
          <button
            type="button"
            title="移除选区和本地来源"
            aria-label="移除选区和本地来源"
            disabled={submitting}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleStripContext()}
            className="qb-transition inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 opacity-65 hover:opacity-100"
            style={{ color: "var(--text-muted)" }}
          >
            <X size={12} />
          </button>
        </span>
      );
    }
    if (ctx.source === "Stripped") {
      return (
        <span
          className="inline-flex h-[26px] items-center rounded-full px-2.5 text-[12px]"
          style={{
            backgroundColor: "var(--chip-bg)",
            color: "var(--text-muted)",
          }}
        >
          已移除选区和本地来源
        </span>
      );
    }
    if (ctx.source === "PrivacyBlocked") {
      return (
        <span
          className="inline-flex h-[26px] items-center gap-1 rounded-full px-2.5 text-[12px]"
          style={{
            backgroundColor: "var(--chip-bg)",
            color: "var(--text-muted)",
          }}
        >
          <Lock size={11} />
          <span>隐私进程已跳过</span>
        </span>
      );
    }
    const hasWindowMeta = Boolean(ctx.sourceApp.trim() || ctx.sourceTitle.trim());
    if (!hasWindowMeta && !ctx.sourceAnchor) return null;
    return (
      <span
        className="inline-flex h-[26px] max-w-[260px] items-center gap-1.5 rounded-full px-2 text-[12px]"
        style={{
          backgroundColor: "var(--chip-bg)",
          border: "1px solid var(--chip-border)",
          color: "var(--text-muted)",
        }}
      >
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full opacity-60"
          style={{ backgroundColor: "var(--text-muted)" }}
        />
        <span className="truncate">
          本地来源 · {truncateTitle(ctx.sourceTitle || ctx.sourceApp || ctx.sourceAnchor || "", 18)}
        </span>
        <button
          type="button"
          title="移除本地来源"
          aria-label="移除本地来源"
          disabled={submitting}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void handleStripContext()}
          className="qb-transition inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 opacity-65 hover:opacity-100"
          style={{ color: "var(--text-muted)" }}
        >
          <X size={12} />
        </button>
      </span>
    );
  };

  const hasInput = text.trim().length > 0;
  const hasSelection = Boolean(selectionText);
  const canSubmit = hasInput || hasSelection;
  const canEscape = hasInput || hasSelection;
  // 严格遵守亮光闸门：仅在开灯时段且有待批阅时才展示微点与计数，专注锁定期保持绝对静默
  const showRevealedDot = edgeVisualState === "revealed" && readyCount > 0;

  const shellStateClass = dragging
    ? "qb-bubble-dragging"
    : phase === "open"
      ? "qb-bubble-open"
      : phase === "closing"
        ? dockedToEdge
          ? "qb-bubble-closing-docked"
          : "qb-bubble-hidden-free"
        : "qb-bubble-hidden";

  return (
    <div
      className="flex h-full w-full items-center justify-end pt-[24px] pr-[24px] pb-[32px] pl-[32px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && phase === "open" && !dragging) {
          collapseAndHide(false, true, true);
        }
      }}
    >
      <div
        ref={cardRef}
        onPointerDown={handleCardPointerDown}
        onPointerMove={handleCardPointerMove}
        onPointerUp={finishCardDrag}
        onPointerCancel={finishCardDrag}
        className={`qb-bubble-shell relative flex w-[468px] flex-col px-4 pt-2 pb-3 ${shellStateClass} ${
          dragging ? "cursor-grabbing" : "cursor-default"
        }`}
        style={{
          backgroundColor: "var(--bg-elevated)",
          border: "1px solid var(--border-float)",
          boxShadow: "var(--shadow-bubble)",
        }}
      >
        {/* 右缘锚定连接微条：贴近右侧停靠位时亮起，拖离右缘自由悬浮时自然淡出 */}
        <span
          className={`qb-transition pointer-events-none absolute top-1/2 right-[-1px] h-[28px] w-[3px] -translate-y-1/2 rounded-l-full ${
            dockedToEdge ? "scale-y-100 opacity-85" : "scale-y-50 opacity-0"
          }`}
          style={{
            backgroundColor: "var(--accent-beacon)",
            boxShadow: dockedToEdge ? "0 0 8px var(--accent-beacon-glow)" : "none",
          }}
        />

        {/* 右上角极简「打开主面板」图标按钮（内嵌在展开态角落，零高度膨胀） */}
        <button
          type="button"
          title={
            showRevealedDot
              ? `打开主面板（有 ${readyCount} 条待批阅）`
              : "打开主面板（查看全部记录与设置）"
          }
          aria-label="打开主面板"
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleOpenMainPanel}
          className="qb-transition absolute top-2.5 right-3 z-10 inline-flex h-[24px] w-[24px] cursor-pointer items-center justify-center rounded-[7px] border-0 bg-transparent p-0 opacity-60 hover:opacity-100"
          style={{ color: "var(--text-muted)" }}
        >
          <LayoutGrid size={14} />
          {showRevealedDot && (
            <span
              className="pointer-events-none absolute top-0.5 right-0.5 h-[5px] w-[5px] rounded-full"
              style={{
                backgroundColor: "var(--accent-beacon)",
                boxShadow: "0 0 6px var(--accent-beacon-glow)",
              }}
            />
          )}
        </button>

        {/* 极简拖拽顶把（按住气泡顶部或任意空白区域均可自由拖拽） */}
        <div
          title="按住拖动位置（靠回右缘自动磁吸停靠）"
          className={`mb-1 flex h-2.5 w-full items-center justify-center ${
            dragging ? "cursor-grabbing" : "cursor-grab"
          }`}
        >
          <span
            className={`qb-transition h-[3px] w-7 rounded-full ${
              dragging ? "w-10 opacity-55" : "opacity-20 hover:opacity-45"
            }`}
            style={{ backgroundColor: "var(--text-muted)" }}
          />
        </div>

        <div className="qb-bubble-content flex flex-col">
          <textarea
            ref={textareaRef}
            rows={1}
            value={text}
            onChange={(e) => {
              updateText(e.target.value);
              syncWindowHeight();
            }}
            placeholder={
              hasSelection
                ? "记下此刻的想法，或直接回车留存选区..."
                : "记下此刻闪过的疑问、直觉或灵感..."
            }
            className="w-full resize-none border-0 bg-transparent p-0 pr-7 text-[15px] leading-[1.55] outline-none select-text placeholder:opacity-55"
            style={{
              color: "var(--text-primary)",
              fontFamily: "var(--font-sans)",
              minHeight: "28px",
              maxHeight: "116px",
            }}
          />

          {selectionText && (
            <div className="qb-capture-selection" data-expanded={showSelection}>
              <div className="min-h-0 overflow-hidden">
                <div
                  id="capture-selection-preview"
                  role="region"
                  aria-label="选区原文"
                  aria-hidden={!showSelection}
                  tabIndex={showSelection ? 0 : -1}
                  className="qb-capture-selection-preview mt-2 max-h-24 overflow-y-auto rounded-lg border p-2 text-[12px] leading-relaxed break-words whitespace-pre-wrap select-text"
                  style={{
                    backgroundColor: "var(--chip-bg)",
                    borderColor: "var(--chip-border)",
                    color: "var(--text-secondary)",
                  }}
                >
                  {selectionText}
                </div>
              </div>
            </div>
          )}

          <div className="mt-2.5 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center">{renderCapsule()}</div>

            {escapeHint ? (
              <span
                className="shrink-0 text-[12px] font-medium"
                style={{ color: "var(--accent-save)" }}
              >
                {escapeHint}
              </span>
            ) : (
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={!canEscape || submitting}
                  title="Shift+Enter：将原话和已附带的选区交给外部 AI"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void handleEscapeHatch()}
                  className="qb-transition inline-flex h-[30px] cursor-pointer items-center gap-1 rounded-full px-2.5 text-[12px] font-medium disabled:cursor-default disabled:opacity-40"
                  style={{
                    backgroundColor: "var(--escape-bg)",
                    border: "1px solid var(--chip-border)",
                    color: "var(--text-secondary)",
                  }}
                >
                  <span>直接问 AI</span>
                  <span className="qb-mono text-[11px] opacity-65">⇧↵</span>
                </button>

                <button
                  type="button"
                  disabled={!canSubmit || submitting}
                  title={
                    !hasInput && hasSelection
                      ? "Enter：直接留存已捕获选区，稍后由后台提炼切入点"
                      : "Enter：先存进队列，后台整理好后再集中批阅"
                  }
                  aria-label="存入队列"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void handleSubmit()}
                  className="qb-transition inline-flex h-[30px] w-[30px] cursor-pointer items-center justify-center rounded-full border-0 p-0 disabled:cursor-default"
                  style={{
                    backgroundColor: canSubmit
                      ? "var(--btn-send-bg)"
                      : "var(--btn-send-disabled-bg)",
                    color: canSubmit
                      ? "var(--btn-send-fg)"
                      : "var(--btn-send-disabled-fg)",
                  }}
                >
                  <ArrowUp size={15} strokeWidth={2.4} />
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
