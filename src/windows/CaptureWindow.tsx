import {
  ArrowUp,
  Camera,
  ChevronDown,
  Crop,
  LayoutGrid,
  Loader2,
  Lock,
  Mic,
  RotateCcw,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ipc } from "../shared/ipc";
import { applyTheme, subscribeSystemTheme } from "../shared/theme";
import type {
  CaptureSessionContext,
  EdgeVisualState,
  ThemeMode,
  VoiceSessionState,
} from "../shared/types";

const EMPTY_CTX: CaptureSessionContext = {
  source: "None",
  contextText: null,
  selectionCharLen: 0,
  sourceApp: "",
  sourceTitle: "",
  sourceAnchor: null,
  openLatencyMs: 0,
  hasStagedScreenshot: false,
  hasAttachedImage: false,
  attachedImageCropped: false,
  attachedImageWidth: null,
  attachedImageHeight: null,
  attachedImageBytes: null,
};

type BubblePhase = "hidden" | "open" | "closing";

interface SavedDraft {
  text: string;
  savedAt: number;
}

interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const DRAG_THRESHOLD_PX = 4;
const DEFAULT_CARD_HEIGHT = 106;
const IMAGE_PREVIEW_EXTRA_H = 82;
const IMAGE_CROP_EXTRA_H = 248;
const PREVIEW_COLLAPSE_MS = 230;
const CLOSE_ANIM_MS = 165;
const IDLE_AUTO_COLLAPSE_MS = 10_000;
const DRAFT_EXPIRE_MS = 3 * 60 * 1000;

function formatBytesKb(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return "";
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatVoiceClock(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const s = String(totalSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function truncateTitle(title: string, maxLen = 18): string {
  const trimmed = title.trim();
  if (!trimmed) return "当前窗口";
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

/** 极简「星芒 + 右上外抛箭头」组合图标：兼顾 AI 语义与单向抛射至外部 */
function SparkEscapeIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.5 19c0-3.2-1.8-5-5-5 3.2 0 5-1.8 5-5 0 3.2 1.8 5 5 5-3.2 0-5 1.8-5 5Z" />
      <path d="M15 4h5v5" />
      <path d="M14.5 9.5 20 4" />
    </svg>
  );
}

export function CaptureWindow() {
  const [text, setText] = useState("");
  const [ctx, setCtx] = useState<CaptureSessionContext>(EMPTY_CTX);
  const [showSelection, setShowSelection] = useState(false);
  const [showImagePreview, setShowImagePreview] = useState(false);
  const [croppingImage, setCroppingImage] = useState(false);
  const [cropRect, setCropRect] = useState<CropRect | null>(null);
  const [imageDataUrl, setImageDataUrl] = useState<string | null>(null);
  const [originalImageDataUrl, setOriginalImageDataUrl] = useState<string | null>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [escapeHint, setEscapeHint] = useState<string | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>("system");
  const [phase, setPhase] = useState<BubblePhase>("hidden");
  const [dockedToEdge, setDockedToEdge] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [edgeVisualState, setEdgeVisualState] = useState<EdgeVisualState>("idle");
  const [readyCount, setReadyCount] = useState(0);
  const [voiceConfigured, setVoiceConfigured] = useState(false);
  const [voiceState, setVoiceState] = useState<VoiceSessionState>("idle");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceElapsedSec, setVoiceElapsedSec] = useState(0);
  const isVoiceActive = voiceState === "connecting" || voiceState === "recording";
  const selectionText = ctx.source === "L1Selection" ? ctx.contextText?.trim() : undefined;
  const hasImage = Boolean(ctx.hasAttachedImage);
  const hasStagedImage = Boolean(ctx.hasStagedScreenshot);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const cropImgRef = useRef<HTMLImageElement | null>(null);
  const cropStartRef = useRef<{ x: number; y: number } | null>(null);
  const reservedSelectionHeightRef = useRef(0);
  const showImagePreviewRef = useRef(false);
  const croppingImageRef = useRef(false);
  const voiceActiveRef = useRef(false);
  const voiceSessionIdRef = useRef<number | null>(null);
  const voiceAnchorRef = useRef<{ prefix: string; suffix: string } | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef("");
  const hasImageRef = useRef(false);
  const phaseRef = useRef<BubblePhase>("hidden");
  const draftRef = useRef<SavedDraft | null>(null);
  const openedAtRef = useRef<number>(performance.now());
  const suppressBlurRef = useRef(false);
  const closingTimerRef = useRef<number | null>(null);
  const cropCollapseTimerRef = useRef<number | null>(null);
  const cropWindowShrinkTimerRef = useRef<number | null>(null);
  const cropSpaceHeldRef = useRef(false);
  const escapeDelayTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastCardHeightRef = useRef(DEFAULT_CARD_HEIGHT);

  hasImageRef.current = hasImage;
  showImagePreviewRef.current = showImagePreview;
  croppingImageRef.current = croppingImage;
  voiceActiveRef.current = isVoiceActive;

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

  useLayoutEffect(() => {
    applyTheme(themeMode);
    return subscribeSystemTheme(themeMode, () => {});
  }, [themeMode]);

  useEffect(() => {
    if (voiceState !== "recording") {
      setVoiceElapsedSec(0);
      return;
    }
    setVoiceElapsedSec(0);
    const timer = window.setInterval(() => {
      setVoiceElapsedSec((sec) => sec + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [voiceState]);

  const clearPendingTimers = useCallback(() => {
    if (closingTimerRef.current !== null) {
      window.clearTimeout(closingTimerRef.current);
      closingTimerRef.current = null;
    }
    if (cropCollapseTimerRef.current !== null) {
      window.clearTimeout(cropCollapseTimerRef.current);
      cropCollapseTimerRef.current = null;
    }
    if (cropWindowShrinkTimerRef.current !== null) {
      window.clearTimeout(cropWindowShrinkTimerRef.current);
      cropWindowShrinkTimerRef.current = null;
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

  const finishPendingCropCollapse = useCallback(() => {
    if (cropCollapseTimerRef.current !== null) {
      window.clearTimeout(cropCollapseTimerRef.current);
      cropCollapseTimerRef.current = null;
    }
    if (croppingImageRef.current) {
      setCroppingImage(false);
      setCropRect(null);
    }
  }, []);

  const collapseImagePreview = useCallback(() => {
    setShowImagePreview(false);
    if (!croppingImageRef.current) return;
    if (cropCollapseTimerRef.current !== null) {
      window.clearTimeout(cropCollapseTimerRef.current);
    }
    cropCollapseTimerRef.current = window.setTimeout(() => {
      cropCollapseTimerRef.current = null;
      if (!showImagePreviewRef.current) {
        setCroppingImage(false);
        setCropRect(null);
      }
    }, PREVIEW_COLLAPSE_MS);
  }, []);

  const syncWindowHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextInputH = Math.min(116, Math.max(28, el.scrollHeight));
    el.style.height = `${nextInputH}px`;
    if (hasImageRef.current) {
      reservedSelectionHeightRef.current = Math.max(
        reservedSelectionHeightRef.current,
        IMAGE_PREVIEW_EXTRA_H,
      );
    }
    const extraImageH =
      croppingImageRef.current || cropSpaceHeldRef.current
        ? IMAGE_CROP_EXTRA_H
        : showImagePreviewRef.current
          ? IMAGE_PREVIEW_EXTRA_H
          : 0;
    const extraSpace = Math.max(reservedSelectionHeightRef.current, extraImageH);
    const nextCardH = Math.max(DEFAULT_CARD_HEIGHT, nextInputH + 78) + extraSpace;
    if (Math.abs(nextCardH - lastCardHeightRef.current) > 2) {
      lastCardHeightRef.current = nextCardH;
      void ipc.resizeCaptureWindow(nextCardH);
    }
  }, []);

  useLayoutEffect(() => {
    if (phase !== "open") {
      if (cropWindowShrinkTimerRef.current !== null) {
        window.clearTimeout(cropWindowShrinkTimerRef.current);
        cropWindowShrinkTimerRef.current = null;
      }
      cropSpaceHeldRef.current = false;
      return;
    }
    if (croppingImage) {
      if (cropWindowShrinkTimerRef.current !== null) {
        window.clearTimeout(cropWindowShrinkTimerRef.current);
        cropWindowShrinkTimerRef.current = null;
      }
      cropSpaceHeldRef.current = true;
      syncWindowHeight();
      return;
    }
    if (cropSpaceHeldRef.current) {
      if (cropWindowShrinkTimerRef.current !== null) {
        window.clearTimeout(cropWindowShrinkTimerRef.current);
      }
      cropWindowShrinkTimerRef.current = window.setTimeout(() => {
        cropWindowShrinkTimerRef.current = null;
        if (!croppingImageRef.current) {
          cropSpaceHeldRef.current = false;
          if (phaseRef.current === "open") syncWindowHeight();
        }
      }, PREVIEW_COLLAPSE_MS);
      return;
    }
    syncWindowHeight();
  }, [phase, hasImage, showImagePreview, croppingImage, syncWindowHeight]);

  const collapseAndHide = useCallback(
    (flashEdge: boolean, restoreFocus = true, preserveDraft = false) => {
      if (closingTimerRef.current !== null) return;
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      if (voiceActiveRef.current) {
        voiceSessionIdRef.current = null;
        voiceAnchorRef.current = null;
        setVoiceState("idle");
        void ipc.stopVoiceInput(true);
      }
      setVoiceError(null);
      if (preserveDraft) {
        if (textRef.current.trim().length > 0) {
          draftRef.current = { text: textRef.current, savedAt: Date.now() };
        } else {
          draftRef.current = null;
        }
      } else {
        draftRef.current = null;
        updateText("");
        setImageDataUrl(null);
        setOriginalImageDataUrl(null);
      }
      const keepImageDraft = preserveDraft && hasImageRef.current;
      suppressBlurRef.current = true;
      setDragging(false);
      setShowImagePreview(false);
      setCroppingImage(false);
      setCropRect(null);
      setImageError(null);
      updatePhase("closing");
      closingTimerRef.current = window.setTimeout(() => {
        closingTimerRef.current = null;
        updatePhase("hidden");
        void ipc.finishCaptureHide(flashEdge, restoreFocus, keepImageDraft);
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
    void ipc.getVoiceCredentialStatus().then((status) => {
      if (active) setVoiceConfigured(status.configured);
    });

    const unlistenPromises = [
      ipc.onCaptureOpened(({ context: nextCtx, selectionPreviewSpace }) => {
        if (!active) return;
        // 保护性暂存：若窗口尚处于打开态且有未发草稿，防止重复触发误清草稿
        if (phaseRef.current === "open" && textRef.current.trim().length > 0) {
          draftRef.current = { text: textRef.current, savedAt: Date.now() };
        }
        clearPendingTimers();
        if (voiceActiveRef.current) {
          voiceSessionIdRef.current = null;
          voiceAnchorRef.current = null;
          setVoiceState("idle");
          void ipc.stopVoiceInput(true);
        }
        setVoiceError(null);
        cropSpaceHeldRef.current = false;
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
        setShowImagePreview(false);
        setCroppingImage(false);
        setCropRect(null);
        setImageError(null);
        setCtx(nextCtx);
        if (nextCtx.hasAttachedImage) {
          void ipc
            .getCaptureImagePreview()
            .then((preview) => {
              if (!active) return;
              setCtx(preview.context);
              setImageDataUrl(preview.dataUrl);
              setOriginalImageDataUrl(preview.originalDataUrl);
            })
            .catch(() => {});
        } else {
          setImageDataUrl(null);
          setOriginalImageDataUrl(null);
        }
        void ipc.getEdgeState().then((s) => {
          if (active) {
            setEdgeVisualState(s.visualState);
            setReadyCount(s.readyCount);
          }
        });
        void ipc.getVoiceCredentialStatus().then((status) => {
          if (active) setVoiceConfigured(status.configured);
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
      ipc.onVoiceConfigChanged((configured) => {
        if (!active) return;
        setVoiceConfigured(configured);
        if (!configured && voiceActiveRef.current) {
          voiceSessionIdRef.current = null;
          voiceAnchorRef.current = null;
          setVoiceState("idle");
          setVoiceError(null);
          void ipc.stopVoiceInput(true);
        }
      }),
      ipc.onVoiceState((payload) => {
        if (!active) return;
        if (
          voiceSessionIdRef.current !== null &&
          payload.sessionId !== voiceSessionIdRef.current
        ) {
          return;
        }
        if (payload.state === "error") {
          voiceSessionIdRef.current = null;
          voiceAnchorRef.current = null;
          setVoiceState("idle");
          setVoiceError(payload.message ?? "语音连接异常，请稍后重试");
        } else if (payload.state === "idle") {
          voiceSessionIdRef.current = null;
          voiceAnchorRef.current = null;
          setVoiceState("idle");
        } else {
          setVoiceError(null);
          setVoiceState(payload.state);
        }
      }),
      ipc.onVoiceTranscript((payload) => {
        if (!active) return;
        if (
          voiceSessionIdRef.current === null ||
          payload.sessionId !== voiceSessionIdRef.current
        ) {
          return;
        }
        const anchor = voiceAnchorRef.current ?? { prefix: "", suffix: "" };
        const spoken = `${payload.committedText}${payload.partialText}`;
        const nextText = `${anchor.prefix}${spoken}${anchor.suffix}`;
        updateText(nextText);
        window.requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            const caret = anchor.prefix.length + spoken.length;
            el.setSelectionRange(caret, caret);
          }
          syncWindowHeight();
        });
      }),
    ];

    return () => {
      active = false;
      clearPendingTimers();
      void Promise.all(unlistenPromises).then((fns) => fns.forEach((fn) => fn()));
    };
  }, [clearPendingTimers, focusInput, syncWindowHeight, updatePhase, updateText]);

  useEffect(() => {
    const handleBlur = () => {
      if (
        suppressBlurRef.current ||
        submitting ||
        dragging ||
        croppingImage ||
        isVoiceActive ||
        phase !== "open"
      ) {
        return;
      }
      // 点外部自然收起，同时暂存未发草稿（3 分钟内再呼出自动恢复，绝不丢字）
      collapseAndHide(false, false, true);
    };
    const handleFocus = () => {
      if (phase !== "open" || dragging || croppingImage) return;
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
  }, [collapseAndHide, croppingImage, dragging, isVoiceActive, phase, submitting]);

  // 展开态空闲守护：连续 10 秒无任何键鼠/输入动作时自动平滑收起（暂存草稿防丢字）
  useEffect(() => {
    if (
      phase !== "open" ||
      dragging ||
      croppingImage ||
      isVoiceActive ||
      submitting ||
      escapeHint !== null
    ) {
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
  }, [collapseAndHide, croppingImage, dragging, escapeHint, isVoiceActive, phase, submitting]);

  const handleToggleVoice = useCallback(async () => {
    if (!voiceConfigured || submitting || phaseRef.current !== "open") return;
    if (voiceActiveRef.current) {
      void ipc.stopVoiceInput(false);
      textareaRef.current?.focus();
      return;
    }

    setVoiceError(null);
    const el = textareaRef.current;
    const current = textRef.current;
    const selStart = el?.selectionStart ?? current.length;
    const selEnd = el?.selectionEnd ?? current.length;
    voiceAnchorRef.current = {
      prefix: current.slice(0, selStart),
      suffix: current.slice(selEnd),
    };
    setVoiceState("connecting");
    try {
      const sessionId = await ipc.startVoiceInput();
      voiceSessionIdRef.current = sessionId;
    } catch (err) {
      voiceSessionIdRef.current = null;
      voiceAnchorRef.current = null;
      setVoiceState("idle");
      setVoiceError(err instanceof Error ? err.message : String(err));
    } finally {
      textareaRef.current?.focus();
    }
  }, [submitting, voiceConfigured]);

  const handleStripContext = useCallback(async () => {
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
  }, [submitting]);

  const handleAttachScreenshot = useCallback(async () => {
    if (submitting || imageBusy || phaseRef.current !== "open") return;
    setImageBusy(true);
    setImageError(null);
    suppressBlurRef.current = true;
    try {
      const preview = await ipc.attachCaptureScreenshot();
      setCtx(preview.context);
      setImageDataUrl(preview.dataUrl);
      setOriginalImageDataUrl(preview.originalDataUrl);
    } catch (err) {
      setImageError(err instanceof Error ? err.message : String(err));
    } finally {
      setImageBusy(false);
      suppressBlurRef.current = false;
      textareaRef.current?.focus();
    }
  }, [imageBusy, submitting]);

  const handleRemoveScreenshot = useCallback(async () => {
    if (submitting || imageBusy || phaseRef.current !== "open") return;
    setImageBusy(true);
    setImageError(null);
    suppressBlurRef.current = true;
    try {
      const nextCtx = await ipc.removeCaptureScreenshot();
      setCtx(nextCtx);
      setImageDataUrl(null);
      setOriginalImageDataUrl(null);
      setShowImagePreview(false);
      setCroppingImage(false);
      setCropRect(null);
    } finally {
      setImageBusy(false);
      suppressBlurRef.current = false;
      textareaRef.current?.focus();
    }
  }, [imageBusy, submitting]);

  const handleToggleImagePreview = async () => {
    if (!hasImage || imageBusy) return;
    if (showImagePreview) {
      collapseImagePreview();
      return;
    }
    finishPendingCropCollapse();
    setShowSelection(false);
    setShowImagePreview(true);
    if (!imageDataUrl) {
      setImageBusy(true);
      try {
        const preview = await ipc.getCaptureImagePreview();
        setCtx(preview.context);
        setImageDataUrl(preview.dataUrl);
        setOriginalImageDataUrl(preview.originalDataUrl);
      } finally {
        setImageBusy(false);
      }
    }
  };

  const handlePaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || !item.type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (!file) continue;
      e.preventDefault();
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        if (!result) return;
        setImageBusy(true);
        setImageError(null);
        void ipc
          .attachClipboardImage(result)
          .then((preview) => {
            setCtx(preview.context);
            setImageDataUrl(preview.dataUrl);
            setOriginalImageDataUrl(preview.originalDataUrl);
            setCroppingImage(false);
            setCropRect(null);
          })
          .catch((err) => {
            setImageError(err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            setImageBusy(false);
            textareaRef.current?.focus();
          });
      };
      reader.readAsDataURL(file);
      return;
    }
  };

  const handleStartCrop = async () => {
    if (!hasImage || imageBusy) return;
    setImageError(null);
    setShowSelection(false);
    setShowImagePreview(true);
    if (!originalImageDataUrl) {
      setImageBusy(true);
      try {
        const preview = await ipc.getCaptureImagePreview();
        setCtx(preview.context);
        setImageDataUrl(preview.dataUrl);
        setOriginalImageDataUrl(preview.originalDataUrl);
      } finally {
        setImageBusy(false);
      }
    }
    setCropRect(null);
    setCroppingImage(true);
  };

  const handleRestoreOriginalImage = async () => {
    if (imageBusy) return;
    setImageBusy(true);
    setImageError(null);
    try {
      const preview = await ipc.restoreCaptureScreenshot();
      setCtx(preview.context);
      setImageDataUrl(preview.dataUrl);
      setOriginalImageDataUrl(preview.originalDataUrl);
      setCroppingImage(false);
      setCropRect(null);
    } catch (err) {
      setImageError(err instanceof Error ? err.message : String(err));
    } finally {
      setImageBusy(false);
      textareaRef.current?.focus();
    }
  };

  const handleConfirmCrop = async () => {
    if (!cropRect || imageBusy) return;
    if (cropRect.w < 0.04 || cropRect.h < 0.04) {
      setImageError("选区太小，请重新拖拽框选");
      return;
    }
    setImageBusy(true);
    setImageError(null);
    try {
      const preview = await ipc.cropCaptureScreenshot(
        cropRect.x,
        cropRect.y,
        cropRect.w,
        cropRect.h,
      );
      setCtx(preview.context);
      setImageDataUrl(preview.dataUrl);
      setOriginalImageDataUrl(preview.originalDataUrl);
      setCroppingImage(false);
      setCropRect(null);
    } catch (err) {
      setImageError(err instanceof Error ? err.message : String(err));
    } finally {
      setImageBusy(false);
      textareaRef.current?.focus();
    }
  };

  const getNormalizedCropPoint = (e: ReactPointerEvent<HTMLDivElement>) => {
    const img = cropImgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return null;
    return {
      x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    };
  };

  const handleCropPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !croppingImage) return;
    const pt = getNormalizedCropPoint(e);
    if (!pt) return;
    e.preventDefault();
    e.stopPropagation();
    cropStartRef.current = pt;
    setImageError(null);
    setCropRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleCropPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = cropStartRef.current;
    if (!start) return;
    const pt = getNormalizedCropPoint(e);
    if (!pt) return;
    const x = Math.min(start.x, pt.x);
    const y = Math.min(start.y, pt.y);
    setCropRect({ x, y, w: Math.abs(pt.x - start.x), h: Math.abs(pt.y - start.y) });
  };

  const handleCropPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!cropStartRef.current) return;
    cropStartRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleSubmit = useCallback(async () => {
    if (submitting || phaseRef.current !== "open") return;
    const trimmed = textRef.current.trim();
    if (!trimmed && !selectionText && !hasImageRef.current) return;
    if (voiceActiveRef.current) {
      voiceSessionIdRef.current = null;
      voiceAnchorRef.current = null;
      setVoiceState("idle");
    }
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
    if (!trimmed && !selectionText && !hasImageRef.current) return;
    if (voiceActiveRef.current) {
      voiceSessionIdRef.current = null;
      voiceAnchorRef.current = null;
      setVoiceState("idle");
    }
    setSubmitting(true);
    suppressBlurRef.current = true;
    const hadImage = hasImageRef.current;
    const durationMs = Math.max(1, Math.round(performance.now() - openedAtRef.current));
    try {
      const res = await ipc.escapeToAi(trimmed, durationMs);
      draftRef.current = null;
      updateText("");
      if (res.usedUrlParam && !hadImage) {
        collapseAndHide(false, false, false);
      } else {
        setEscapeHint(
          hadImage
            ? "已带文字转去外部 AI（截图已存至全部记录）"
            : "已复制提问，按 Ctrl+V 粘贴",
        );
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

  const handleOpenVoiceSettings = () => {
    if (submitting || phase !== "open") return;
    collapseAndHide(false, false, true);
    void ipc.openReviewWindow("settings_voice");
  };

  // 整窗快捷键监听：只要捕获窗展开即生效（防光标离开输入框失灵），同时保护 IME 选词与按钮原生回车
  useEffect(() => {
    if (phase !== "open") return;

    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;

      if (e.key === "Escape") {
        e.preventDefault();
        if (croppingImageRef.current) {
          setCroppingImage(false);
          setCropRect(null);
          setImageError(null);
          textareaRef.current?.focus();
          return;
        }
        if (voiceActiveRef.current) {
          void ipc.stopVoiceInput(false);
          textareaRef.current?.focus();
          return;
        }
        collapseAndHide(false, true, false);
        return;
      }

      if (dragging || submitting || croppingImageRef.current) return;

      // 捕获窗两键快捷操作（仅本窗聚焦时生效，附带与取消均静默无提示）
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const lowerKey = e.key.toLowerCase();
        if (e.code === "KeyS" || lowerKey === "s") {
          e.preventDefault();
          if (hasImageRef.current) {
            void handleRemoveScreenshot();
          } else if (hasStagedImage && ctx.source !== "PrivacyBlocked") {
            void handleAttachScreenshot();
          }
          return;
        }
        if (e.code === "KeyX" || lowerKey === "x") {
          e.preventDefault();
          const hasRemovableSource =
            Boolean(selectionText) ||
            (ctx.source !== "Stripped" &&
              ctx.source !== "PrivacyBlocked" &&
              Boolean(ctx.sourceApp.trim() || ctx.sourceTitle.trim() || ctx.sourceAnchor));
          if (hasRemovableSource) {
            void handleStripContext();
          }
          return;
        }
        if (e.code === "KeyV" || lowerKey === "v") {
          if (voiceConfigured) {
            e.preventDefault();
            void handleToggleVoice();
          }
          return;
        }
      }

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
  }, [
    collapseAndHide,
    ctx.source,
    ctx.sourceAnchor,
    ctx.sourceApp,
    ctx.sourceTitle,
    dragging,
    handleAttachScreenshot,
    handleEscapeHatch,
    handleRemoveScreenshot,
    handleStripContext,
    handleSubmit,
    handleToggleVoice,
    hasStagedImage,
    phase,
    selectionText,
    submitting,
    voiceConfigured,
  ]);

  // 气泡浮窗自由拖动：卡片内任意非输入/非按钮区按住即可流畅拖动，靠近右缘自动磁吸同步停靠高度
  const handleCardPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || phase !== "open" || croppingImage) return;
    const target = e.target as HTMLElement;
    if (
      target.closest(
        'textarea, button, input, a, #capture-selection-preview, #capture-image-preview, [data-no-drag="true"]',
      )
    ) {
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

  const hasWindowMeta = Boolean(ctx.sourceApp.trim() || ctx.sourceTitle.trim());
  const hasLocalSourceCapsule =
    !selectionText &&
    ctx.source !== "Stripped" &&
    ctx.source !== "PrivacyBlocked" &&
    (hasWindowMeta || Boolean(ctx.sourceAnchor));
  const hasLeftCapsule =
    Boolean(selectionText) ||
    ctx.source === "Stripped" ||
    ctx.source === "PrivacyBlocked" ||
    hasLocalSourceCapsule;

  const renderSelectionOrSourceCapsule = () => {
    if (selectionText) {
      return (
        <span
          className="inline-flex h-[26px] min-w-0 max-w-[204px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150"
          style={{
            backgroundColor: showSelection ? "var(--status-ready-bg)" : "var(--chip-bg)",
            border: showSelection
              ? "1px solid var(--status-ready-border)"
              : "1px solid var(--chip-border)",
            color: showSelection ? "var(--status-ready-fg)" : "var(--text-secondary)",
          }}
        >
          <button
            type="button"
            aria-expanded={showSelection}
            aria-controls="capture-selection-preview"
            onClick={() => {
              setShowSelection((current) => {
                const next = !current;
                if (next) {
                  collapseImagePreview();
                }
                return next;
              });
            }}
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
            title="移除选区和本地来源 (Alt+X)"
            aria-label="移除选区和本地来源"
            disabled={submitting}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleStripContext()}
            className="qb-transition inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 opacity-65 hover:opacity-100"
            style={{ color: showSelection ? "inherit" : "var(--text-muted)" }}
          >
            <X size={12} />
          </button>
        </span>
      );
    }
    if (ctx.source === "Stripped") {
      return (
        <span
          className="inline-flex h-[26px] min-w-0 items-center rounded-full px-2.5 text-[12px]"
          style={{
            backgroundColor: "var(--chip-bg)",
            color: "var(--text-muted)",
          }}
        >
          <span className="truncate">已移除选区和本地来源</span>
        </span>
      );
    }
    if (ctx.source === "PrivacyBlocked") {
      return (
        <span
          className="inline-flex h-[26px] min-w-0 items-center gap-1 rounded-full px-2.5 text-[12px]"
          style={{
            backgroundColor: "var(--chip-bg)",
            color: "var(--text-muted)",
          }}
        >
          <Lock size={11} className="shrink-0" />
          <span className="truncate">隐私进程已跳过</span>
        </span>
      );
    }
    if (!hasLocalSourceCapsule) return null;
    return (
      <span
        className="inline-flex h-[26px] min-w-0 max-w-[200px] items-center gap-1.5 rounded-full px-2 text-[12px]"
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
          本地来源 · {truncateTitle(ctx.sourceTitle || ctx.sourceApp || ctx.sourceAnchor || "", 16)}
        </span>
        <button
          type="button"
          title="移除本地来源 (Alt+X)"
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

  const renderImageCapsule = () => {
    if (hasImage) {
      const compact = hasLeftCapsule;
      const label = compact
        ? ctx.attachedImageCropped
          ? "局部"
          : "画面"
        : ctx.attachedImageCropped
          ? "已附带局部"
          : "已附带画面";
      return (
        <span
          className="qb-capture-image-pill inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-full pr-2 pl-1.5 text-[12px] font-medium transition-colors duration-150"
          style={{
            backgroundColor: showImagePreview ? "var(--status-ready-bg)" : "var(--chip-bg)",
            border: showImagePreview
              ? "1px solid var(--status-ready-border)"
              : "1px solid var(--chip-border)",
            color: showImagePreview ? "var(--status-ready-fg)" : "var(--text-secondary)",
          }}
        >
          <button
            type="button"
            aria-expanded={showImagePreview}
            aria-controls="capture-image-preview"
            disabled={imageBusy}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleToggleImagePreview()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border-0 bg-transparent p-0 text-inherit"
          >
            {imageDataUrl ? (
              <img
                src={imageDataUrl}
                alt=""
                className="h-[15px] w-[22px] shrink-0 rounded-[3px] object-cover"
                style={{
                  border: showImagePreview
                    ? "1px solid var(--status-ready-border)"
                    : "1px solid var(--chip-border)",
                }}
              />
            ) : (
              <Camera size={12} className="shrink-0" />
            )}
            <span>{label}</span>
            <ChevronDown
              size={12}
              aria-hidden="true"
              className={`qb-capture-selection-chevron shrink-0 ${showImagePreview ? "rotate-180" : ""}`}
            />
          </button>
          <button
            type="button"
            title="移除附带画面 (Alt+S)"
            aria-label="移除附带画面"
            disabled={submitting || imageBusy}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleRemoveScreenshot()}
            className="qb-transition inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 opacity-65 hover:opacity-100"
            style={{ color: showImagePreview ? "inherit" : "var(--text-muted)" }}
          >
            <X size={12} />
          </button>
        </span>
      );
    }

    if (!hasStagedImage || ctx.source === "PrivacyBlocked") {
      return null;
    }

    if (!hasLeftCapsule) {
      return (
        <button
          type="button"
          title="附带当前窗口画面 (Alt+S，也可 Ctrl+V 贴图)"
          aria-label="附带当前画面"
          disabled={submitting || imageBusy}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void handleAttachScreenshot()}
          className="qb-transition inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] hover:opacity-90 disabled:opacity-45"
          style={{
            backgroundColor: "var(--chip-bg)",
            border: "1px solid var(--chip-border)",
            color: "var(--text-secondary)",
          }}
        >
          <Camera size={13} className="shrink-0" />
          <span>附带画面</span>
        </button>
      );
    }

    return (
      <button
        type="button"
        title="附带当前窗口画面 (Alt+S，也可 Ctrl+V 贴图)"
        aria-label="附带当前画面"
        disabled={submitting || imageBusy}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void handleAttachScreenshot()}
        className="qb-transition inline-flex h-[26px] w-[26px] shrink-0 cursor-pointer items-center justify-center rounded-full p-0 hover:opacity-90 disabled:opacity-45"
        style={{
          backgroundColor: "var(--chip-bg)",
          border: "1px solid var(--chip-border)",
          color: "var(--text-secondary)",
        }}
      >
        <Camera size={13} />
      </button>
    );
  };

  const hasInput = text.trim().length > 0;
  const hasSelection = Boolean(selectionText);
  const canSubmit = hasInput || hasSelection || hasImage;
  const canEscape = hasInput || hasSelection || hasImage;
  const hasCropSource = Boolean(originalImageDataUrl || imageDataUrl);
  const isCropExpanded = croppingImage && hasCropSource;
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
      className="flex h-full w-full items-start justify-end pt-[24px] pr-[24px] pb-[32px] pl-[32px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && phase === "open" && !dragging && !croppingImage) {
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
          border:
            voiceState === "recording"
              ? "1px solid var(--status-ready-border)"
              : "1px solid var(--border-float)",
          boxShadow: "var(--shadow-bubble)",
        }}
      >
        {/* 右缘锚定连接微条：贴近右侧停靠位时亮起，拖离右缘自由悬浮时自然淡出 */}
        <span
          className={`qb-transition pointer-events-none absolute top-1/2 right-[-1px] h-[28px] w-[3px] -translate-y-1/2 rounded-l-full ${
            dockedToEdge ? "scale-y-100 opacity-85" : "scale-y-50 opacity-0"
          } ${voiceState === "recording" ? "qb-anchor-recording" : ""}`}
          style={{
            backgroundColor: "var(--accent-beacon)",
            boxShadow: dockedToEdge ? "0 0 8px var(--accent-beacon-glow)" : "none",
          }}
        />

        {/* 右上角极简轻操作组：[直接问 AI] + [打开主面板] */}
        <div className="absolute top-2.5 right-3 z-10 flex items-center gap-1">
          <button
            type="button"
            disabled={!canEscape || submitting}
            title="Shift+Enter：直接问 AI（单向抛射至外部 AI）"
            aria-label="直接问 AI"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleEscapeHatch()}
            className="qb-transition inline-flex h-[24px] w-[24px] cursor-pointer items-center justify-center rounded-[7px] border-0 bg-transparent p-0 opacity-60 hover:opacity-100 disabled:cursor-default disabled:opacity-25"
            style={{ color: "var(--text-muted)" }}
          >
            <SparkEscapeIcon />
          </button>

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
            className="qb-transition relative inline-flex h-[24px] w-[24px] cursor-pointer items-center justify-center rounded-[7px] border-0 bg-transparent p-0 opacity-60 hover:opacity-100"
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
        </div>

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
            onPaste={handlePaste}
            onChange={(e) => {
              if (voiceActiveRef.current) {
                voiceSessionIdRef.current = null;
                voiceAnchorRef.current = null;
                setVoiceState("idle");
                void ipc.stopVoiceInput(false);
              }
              if (voiceError) setVoiceError(null);
              updateText(e.target.value);
              syncWindowHeight();
            }}
            placeholder={
              hasSelection
                ? "记下此刻的想法，或直接回车留存选区..."
                : hasImage
                  ? "记下此刻的想法，或直接回车留存画面..."
                  : "记下此刻闪过的念头、疑问或速记..."
            }
            className="w-full resize-none border-0 bg-transparent p-0 pr-14 text-[15px] leading-[1.55] outline-none select-text placeholder:opacity-55"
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

          {hasImage && (
            <div
              className="qb-capture-selection"
              data-expanded={showImagePreview}
              onTransitionEnd={(e) => {
                if (e.target === e.currentTarget && !showImagePreviewRef.current) {
                  finishPendingCropCollapse();
                }
              }}
            >
              <div className="min-h-0 overflow-hidden">
                <div
                  id="capture-image-preview"
                  role="region"
                  aria-label="附带画面预览"
                  aria-hidden={!showImagePreview}
                  data-no-drag="true"
                  className="qb-capture-selection-preview mt-2 rounded-lg border p-2"
                  style={{
                    backgroundColor: "var(--chip-bg)",
                    borderColor: "var(--chip-border)",
                  }}
                >
                  <div className="qb-capture-selection" data-expanded={!isCropExpanded}>
                    <div className="min-h-0 overflow-hidden">
                      <div
                        aria-hidden={isCropExpanded}
                        className="qb-capture-selection-preview flex items-center justify-between gap-2.5"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          {imageDataUrl && (
                            <img
                              src={imageDataUrl}
                              alt="已附带画面预览"
                              className="h-[52px] w-[92px] shrink-0 rounded-[6px] object-cover"
                              style={{ border: "1px solid var(--border-hairline)" }}
                            />
                          )}
                          <div className="min-w-0 text-[11.5px] leading-snug">
                            <div
                              className="truncate font-medium"
                              style={{ color: "var(--text-primary)" }}
                            >
                              {ctx.attachedImageCropped ? "局部裁剪画面" : "当前附带画面"}
                            </div>
                            <div className="mt-0.5" style={{ color: "var(--text-muted)" }}>
                              {ctx.attachedImageWidth && ctx.attachedImageHeight
                                ? `${ctx.attachedImageWidth}×${ctx.attachedImageHeight}`
                                : "已压缩"}
                              {ctx.attachedImageBytes
                                ? ` · ${formatBytesKb(ctx.attachedImageBytes)}`
                                : ""}
                            </div>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {ctx.attachedImageCropped && (
                            <button
                              type="button"
                              tabIndex={showImagePreview && !isCropExpanded ? 0 : -1}
                              disabled={imageBusy}
                              title="恢复整图"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => void handleRestoreOriginalImage()}
                              className="qb-transition inline-flex h-[26px] cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[11.5px] hover:opacity-90"
                              style={{
                                backgroundColor: "var(--bg-elevated)",
                                border: "1px solid var(--chip-border)",
                                color: "var(--text-secondary)",
                              }}
                            >
                              <RotateCcw size={11} />
                              <span>还原</span>
                            </button>
                          )}
                          <button
                            type="button"
                            tabIndex={showImagePreview && !isCropExpanded ? 0 : -1}
                            disabled={imageBusy}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void handleStartCrop()}
                            className="qb-transition inline-flex h-[26px] cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[11.5px] font-medium hover:opacity-90"
                            style={{
                              backgroundColor: "var(--bg-elevated)",
                              border: "1px solid var(--chip-border)",
                              color: "var(--text-primary)",
                            }}
                          >
                            <Crop size={11} />
                            <span>裁剪局部</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>

                  {hasCropSource && (
                    <div className="qb-capture-selection" data-expanded={isCropExpanded}>
                      <div className="min-h-0 overflow-hidden">
                        <div
                          aria-hidden={!isCropExpanded}
                          className="qb-capture-selection-preview flex flex-col gap-2"
                        >
                          <div className="flex items-center justify-between text-[11.5px]">
                            <span style={{ color: "var(--text-secondary)" }}>
                              在画面上拖拽框选局部区域
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                tabIndex={showImagePreview && isCropExpanded ? 0 : -1}
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => {
                                  setCroppingImage(false);
                                  setCropRect(null);
                                  setImageError(null);
                                }}
                                className="qb-transition cursor-pointer rounded px-2 py-0.5 text-[11px] border-0 bg-transparent hover:opacity-80"
                                style={{ color: "var(--text-muted)" }}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                tabIndex={showImagePreview && isCropExpanded ? 0 : -1}
                                disabled={
                                  !cropRect || cropRect.w < 0.04 || cropRect.h < 0.04 || imageBusy
                                }
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => void handleConfirmCrop()}
                                className="qb-transition cursor-pointer rounded px-2.5 py-0.5 text-[11px] font-medium border-0 disabled:cursor-default disabled:opacity-45"
                                style={{
                                  backgroundColor: "var(--accent-beacon)",
                                  color: "#fff",
                                }}
                              >
                                确认裁剪
                              </button>
                            </div>
                          </div>
                          <div
                            className="relative flex items-center justify-center overflow-hidden rounded-md border"
                            style={{
                              backgroundColor: "var(--bg-canvas)",
                              borderColor: "var(--border-hairline)",
                              height: "180px",
                            }}
                          >
                            <div
                              onPointerDown={handleCropPointerDown}
                              onPointerMove={handleCropPointerMove}
                              onPointerUp={handleCropPointerUp}
                              onPointerCancel={handleCropPointerUp}
                              className="relative inline-flex max-h-[176px] max-w-full cursor-crosshair items-center justify-center"
                            >
                              <img
                                ref={cropImgRef}
                                src={originalImageDataUrl ?? imageDataUrl ?? ""}
                                alt="待裁剪画面"
                                draggable={false}
                                className="block max-h-[176px] max-w-full object-contain select-none"
                              />
                              {cropRect && cropRect.w > 0.005 && cropRect.h > 0.005 && (
                                <div
                                  className="pointer-events-none absolute"
                                  style={{
                                    left: `${cropRect.x * 100}%`,
                                    top: `${cropRect.y * 100}%`,
                                    width: `${cropRect.w * 100}%`,
                                    height: `${cropRect.h * 100}%`,
                                    border: "1.5px dashed var(--accent-beacon)",
                                    backgroundColor: "rgba(217, 119, 6, 0.14)",
                                    boxShadow: "0 0 0 9999px rgba(18, 17, 15, 0.42)",
                                  }}
                                />
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {imageError && (
            <div className="mt-1.5 text-[11.5px]" style={{ color: "var(--accent-challenge)" }}>
              {imageError}
            </div>
          )}

          {!imageError && voiceError && (
            <div
              className="mt-1.5 flex items-center justify-between gap-2 text-[11.5px]"
              style={{ color: "var(--accent-challenge)" }}
            >
              <span className="truncate">{voiceError}</span>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleOpenVoiceSettings}
                className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[11.5px] font-medium underline hover:opacity-80"
                style={{ color: "inherit" }}
              >
                检查设置
              </button>
            </div>
          )}

          <div className="mt-2.5 flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {renderSelectionOrSourceCapsule()}
              {renderImageCapsule()}
            </div>

            {escapeHint ? (
              <span
                className="shrink-0 text-[12px] font-medium"
                style={{ color: "var(--accent-save)" }}
              >
                {escapeHint}
              </span>
            ) : (
              <div className="flex shrink-0 items-center gap-1.5">
                {voiceConfigured &&
                  (voiceState === "connecting" ? (
                    <button
                      type="button"
                      disabled={submitting}
                      title="正在连接语音..."
                      aria-label="停止语音连接"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void handleToggleVoice()}
                      className="qb-transition inline-flex h-[28px] cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium"
                      style={{
                        backgroundColor: "var(--status-ready-bg)",
                        border: "1px solid var(--status-ready-border)",
                        color: "var(--status-ready-fg)",
                      }}
                    >
                      <Loader2 size={12} className="animate-spin" />
                      <span>连接中</span>
                    </button>
                  ) : voiceState === "recording" ? (
                    <button
                      type="button"
                      disabled={submitting}
                      title="点击停止语音输入 (Alt+V)"
                      aria-label="停止语音输入"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void handleToggleVoice()}
                      className="qb-transition inline-flex h-[28px] cursor-pointer items-center gap-2 rounded-full px-2.5 text-[12px] font-medium"
                      style={{
                        backgroundColor: "var(--status-ready-bg)",
                        border: "1px solid var(--status-ready-border)",
                        color: "var(--status-ready-fg)",
                      }}
                    >
                      <span className="inline-flex items-center gap-[2px]" aria-hidden="true">
                        <span className="qb-voice-wave-bar" />
                        <span className="qb-voice-wave-bar" />
                        <span className="qb-voice-wave-bar" />
                      </span>
                      <span className="qb-mono text-[11.5px] tabular-nums">
                        {formatVoiceClock(voiceElapsedSec)}
                      </span>
                      <span
                        className="inline-block h-[7px] w-[7px] rounded-[1.5px]"
                        style={{ backgroundColor: "var(--accent-beacon)" }}
                      />
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={submitting}
                      title="语音输入 (Alt+V)"
                      aria-label="语音输入"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void handleToggleVoice()}
                      className="qb-transition inline-flex h-[30px] w-[30px] cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 opacity-70 hover:opacity-100 disabled:cursor-default disabled:opacity-35"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <Mic size={16} strokeWidth={1.9} />
                    </button>
                  ))}

                <button
                  type="button"
                  disabled={!canSubmit || submitting}
                  title={
                    !hasInput && (hasSelection || hasImage)
                      ? "Enter：直接留存已捕获现场，稍后由后台提炼切入点"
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
