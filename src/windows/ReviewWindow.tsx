import {
  Archive,
  Inbox,
  Moon,
  Settings as SettingsIcon,
  Sun,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ipc } from "../shared/ipc";
import { applyTheme, readInitialThemeMode, resolveEffectiveTheme, subscribeSystemTheme } from "../shared/theme";
import type {
  ApiKeyStatus,
  AppSettings,
  BeaconRecordItem,
  DiscardReason,
  ReviewCardItem,
  ReviewTab,
  TelemetrySummary,
  ThemeMode,
  VoiceCredentialStatus,
} from "../shared/types";
import {
  computeTagStats,
  getEscapeTargetName,
  isLocalLlmUrl,
  MAX_USER_TOPIC_TAGS,
  STATUS_META,
  type TagSaveUndoInfo,
} from "./review/helpers";
import { RecordsTabView } from "./review/RecordsTabView";
import { ReviewTabView } from "./review/ReviewTabView";
import { SettingsTabView, type SettingsSection } from "./review/SettingsTabView";

type ActiveTab = "review" | "records";

interface ToastState {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  fadeAt?: number;
}

const QUEUE_COLLAPSED_STORAGE_KEY = "qb_review_queue_collapsed";
const UNDO_TOAST_FADE_MS = 240;
const LOADING_HINT_DELAY_MS = 180;

function getInitialRouteFromUrl(): {
  tab: ActiveTab;
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  expandVoice: boolean;
} {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("tab");
  if (raw === "records") {
    return { tab: "records", settingsOpen: false, settingsSection: "general", expandVoice: false };
  }
  if (raw === "settings") {
    return { tab: "review", settingsOpen: true, settingsSection: "general", expandVoice: false };
  }
  if (raw === "settings_voice") {
    return { tab: "review", settingsOpen: true, settingsSection: "ai", expandVoice: true };
  }
  if (raw === "telemetry") {
    return { tab: "review", settingsOpen: true, settingsSection: "stats", expandVoice: false };
  }
  return { tab: "review", settingsOpen: false, settingsSection: "general", expandVoice: false };
}

function readInitialQueueCollapsed(): boolean {
  try {
    return window.localStorage.getItem(QUEUE_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function BrandLogo({ size = 22 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="64 64 896 896"
      shapeRendering="geometricPrecision"
      className="pointer-events-none shrink-0"
      aria-hidden="true"
    >
      <rect
        x="80"
        y="80"
        width="864"
        height="864"
        rx="204"
        fill="#E8E3D9"
        stroke="rgba(26, 27, 30, 0.14)"
        strokeWidth="22"
      />
      <g transform="translate(-20, 0)">
        <path
          d="M 512 224 L 604 224 A 196 196 0 0 1 800 420 L 800 512 L 688 624 L 656 592 L 656 420 A 52 52 0 0 0 604 368 L 512 368 Z"
          fill="#1A1B1E"
        />
        <path
          d="M 224 512 L 224 604 A 196 196 0 0 0 420 800 L 512 800 L 624 688 L 592 656 L 420 656 A 52 52 0 0 1 368 604 L 368 512 Z"
          fill="#1A1B1E"
        />
        <path
          d="M 224 512 L 224 420 A 196 196 0 0 1 420 224 L 512 224 L 512 368 L 420 368 A 52 52 0 0 0 368 420 L 368 512 Z"
          fill="#FAF8F4"
        />
        <polygon points="528,592 656,592 864,800 736,800" fill="#F59E0B" />
        <polygon points="592,656 656,592 688,624 624,688" fill="#D97706" />
      </g>
    </svg>
  );
}

export function ReviewWindow() {
  const initialRoute = useMemo(() => getInitialRouteFromUrl(), []);
  const [tab, setTab] = useState<ActiveTab>(initialRoute.tab);
  const [settingsOpen, setSettingsOpen] = useState(initialRoute.settingsOpen);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(
    initialRoute.settingsSection,
  );
  const [autoExpandVoice, setAutoExpandVoice] = useState(initialRoute.expandVoice);
  const [isMaximized, setIsMaximized] = useState(false);
  const [appVersion, setAppVersion] = useState("0.2.3");
  const [pendingTagSearch, setPendingTagSearch] = useState<{
    tag: string;
    recordId?: number;
  } | null>(null);
  const consumePendingTagSearch = useCallback(() => setPendingTagSearch(null), []);

  const openSettingsModal = useCallback((section: SettingsSection, expandVoice = false) => {
    setSettingsSection(section);
    setAutoExpandVoice(expandVoice);
    setSettingsOpen(true);
  }, []);

  const closeSettingsModal = useCallback(() => {
    setSettingsOpen(false);
    setAutoExpandVoice(false);
  }, []);

  const [cards, setCards] = useState<ReviewCardItem[]>([]);
  const [selectedReviewId, setSelectedReviewId] = useState<number | null>(null);
  const [queueCollapsed, setQueueCollapsed] = useState<boolean>(readInitialQueueCollapsed);
  const [records, setRecords] = useState<BeaconRecordItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const [sessionTotal, setSessionTotal] = useState(0);
  const [sessionExported, setSessionExported] = useState(0);
  const [sessionArchived, setSessionArchived] = useState(0);
  const [lastUndoTarget, setLastUndoTarget] = useState<{
    id: number;
    kind: "exported" | "archived";
  } | null>(null);

  const [toast, setToast] = useState<ToastState | null>(null);
  const [deleteUndo, setDeleteUndo] = useState<{ id: number; expiresAt: number } | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const [telemetry, setTelemetry] = useState<TelemetrySummary | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [apiKeyStatus, setApiKeyStatus] = useState<ApiKeyStatus>({
    configured: false,
    maskedTail: null,
  });
  const [voiceCredentialStatus, setVoiceCredentialStatus] = useState<VoiceCredentialStatus>({
    configured: false,
    apiKeyConfigured: false,
    apiKeyMaskedTail: null,
    apiSecretConfigured: false,
    apiSecretMaskedTail: null,
  });
  const [themeMode, setThemeMode] = useState<ThemeMode>(readInitialThemeMode);
  const [systemTheme, setSystemTheme] = useState(() => resolveEffectiveTheme("system"));

  const toastTimerRef = useRef<number | null>(null);
  const deleteActionPending = useRef(false);
  const refreshSequence = useRef(0);
  const pendingRecordSaves = useRef(new Map<number, Promise<void>>());
  const tagUndoRef = useRef<{ beaconId: number; tags: string[] } | null>(null);
  const settingsRef = useRef<AppSettings | null>(null);
  const pendingThemeSave = useRef(Promise.resolve());
  settingsRef.current = settings;

  const showToast = useCallback(
    (
      message: string,
      opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number; fadeOnTimeout?: boolean },
    ) => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      const duration = opts?.durationMs ?? (opts?.actionLabel ? 5000 : 2400);
      setToast({
        message,
        actionLabel: opts?.actionLabel,
        onAction: opts?.onAction,
        fadeAt: opts?.fadeOnTimeout ? performance.now() + duration - UNDO_TOAST_FADE_MS : undefined,
      });
      toastTimerRef.current = window.setTimeout(() => {
        toastTimerRef.current = null;
        setToast(null);
      }, duration);
    },
    [],
  );

  const refreshData = useCallback(
    async () => {
      const sequence = ++refreshSequence.current;
      try {
        const [readyList, allList, summary] = await Promise.all([
          ipc.listReadyBeacons(),
          ipc.listAllRecords(),
          ipc.getTelemetrySummary(),
        ]);
        if (sequence !== refreshSequence.current) return;
        setCards(readyList);
        setRecords(allList);
        setTelemetry(summary);
        setSessionTotal((prev) => (prev === 0 ? readyList.length : prev));
      } catch (err) {
        if (sequence === refreshSequence.current) showToast(`读取记录失败：${String(err)}`);
      } finally {
        if (sequence === refreshSequence.current) setLoading(false);
      }
    },
    [showToast],
  );

  const loadSettings = useCallback(async () => {
    try {
      const [cfg, keyStatus, voiceStatus] = await Promise.all([
        ipc.getSettings(),
        ipc.getApiKeyStatus(),
        ipc.getVoiceCredentialStatus(),
      ]);
      setSettings(cfg);
      setThemeMode(cfg.theme);
      setApiKeyStatus(keyStatus);
      setVoiceCredentialStatus(voiceStatus);
    } catch (err) {
      showToast(`读取设置失败：${String(err)}`);
    }
  }, [showToast]);

  useLayoutEffect(() => {
    const effective = applyTheme(themeMode);
    if (themeMode === "system") setSystemTheme(effective);
    return subscribeSystemTheme(themeMode, setSystemTheme);
  }, [themeMode]);

  const isInitialLoading = loading || settings === null;
  useEffect(() => {
    if (!isInitialLoading) {
      setShowLoadingHint(false);
      return;
    }
    const timer = window.setTimeout(() => setShowLoadingHint(true), LOADING_HINT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [isInitialLoading]);

  useEffect(() => {
    void refreshData();
    void loadSettings();
    void ipc.isReviewWindowMaximized().then(setIsMaximized).catch(() => {});
    void ipc.getAppVersion().then(setAppVersion).catch(() => {});

    const unlistenPromises = [
      ipc.onReviewSwitchTab((nextTab: ReviewTab) => {
        if (nextTab === "telemetry") {
          openSettingsModal("stats", false);
        } else if (nextTab === "settings_voice") {
          openSettingsModal("ai", true);
        } else if (nextTab === "settings") {
          openSettingsModal("general", false);
        } else {
          closeSettingsModal();
          setTab(nextTab);
        }
      }),
      ipc.onReviewMaximizedChanged((maximized) => setIsMaximized(maximized)),
      ipc.onDataChanged(() => {
        void refreshData();
      }),
    ];

    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      void Promise.all(unlistenPromises).then((fns) => fns.forEach((fn) => fn()));
    };
  }, [closeSettingsModal, loadSettings, openSettingsModal, refreshData]);

  // 保持待批阅当前选中项合法，列表变动时不丢失位置
  useEffect(() => {
    if (cards.length === 0) {
      setSelectedReviewId(null);
      return;
    }
    if (selectedReviewId === null || !cards.some((c) => c.id === selectedReviewId)) {
      setSelectedReviewId(cards[0].id);
    }
  }, [cards, selectedReviewId]);

  const currentIndex = useMemo(() => {
    if (cards.length === 0) return -1;
    const idx = cards.findIndex((c) => c.id === selectedReviewId);
    return idx >= 0 ? idx : 0;
  }, [cards, selectedReviewId]);

  const currentCard = currentIndex >= 0 ? cards[currentIndex] : null;

  const handleSelectReviewCard = useCallback((id: number) => {
    setSelectedReviewId(id);
    setExpanded(false);
  }, []);

  const handleToggleQueueCollapsed = useCallback(() => {
    setQueueCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(QUEUE_COLLAPSED_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const handleOpenAnchor = useCallback(
    async (target: string) => {
      if (!target.trim()) return;
      try {
        await ipc.openExternalAnchor(target);
      } catch (err) {
        showToast(`无法打开目标：${String(err)}`);
      }
    },
    [showToast],
  );

  const handleCopyMarkdown = useCallback(
    async (text: string) => {
      await ipc.copyTextToClipboard(text);
      showToast("已复制 Markdown 内容到剪贴板");
    },
    [showToast],
  );

  const handleEscapeById = useCallback(
    async (id: number) => {
      try {
        const res = await ipc.escapeRecordToAi(id);
        showToast(
          res.usedUrlParam
            ? "已携带上下文打开 AI"
            : "已复制问题与上下文，在 AI 页面按 Ctrl+V 即可发送",
        );
      } catch (err) {
        showToast(`打开 AI 失败：${String(err)}`);
      }
    },
    [showToast],
  );

  const removeCardAndAdvance = useCallback((targetId: number) => {
    setCards((prev) => {
      const idx = prev.findIndex((c) => c.id === targetId);
      const nextList = prev.filter((c) => c.id !== targetId);
      if (nextList.length === 0) {
        setSelectedReviewId(null);
      } else {
        const nextIdx = idx >= 0 ? Math.min(idx, nextList.length - 1) : 0;
        setSelectedReviewId(nextList[nextIdx].id);
      }
      return nextList;
    });
    setExpanded(false);
  }, []);

  const handleUndoLastReview = useCallback(async () => {
    if (!lastUndoTarget || busyAction) return;
    setBusyAction(true);
    const restoreId = lastUndoTarget.id;
    try {
      await ipc.restoreBeaconToReady(restoreId);
      if (lastUndoTarget.kind === "exported") {
        setSessionExported((n) => Math.max(0, n - 1));
      } else {
        setSessionArchived((n) => Math.max(0, n - 1));
      }
      setLastUndoTarget(null);
      setSelectedReviewId(restoreId);
      setExpanded(false);
      await refreshData();
      showToast("已撤销，回到待批阅");
    } catch (err) {
      showToast(`撤销失败：${String(err)}`);
    } finally {
      setBusyAction(false);
    }
  }, [busyAction, lastUndoTarget, refreshData, showToast]);

  const queueRecordSave = useCallback(
    (beaconId: number, save: () => Promise<void>) => {
      const saves = pendingRecordSaves.current;
      const previous = saves.get(beaconId) ?? Promise.resolve();
      const pending = previous.catch(() => undefined).then(save);
      saves.set(beaconId, pending);
      const clear = () => {
        if (saves.get(beaconId) === pending) saves.delete(beaconId);
      };
      void pending.then(clear, clear);
      return pending;
    },
    [],
  );

  const handleSaveUserNote = useCallback(
    (beaconId: number, note: string) => queueRecordSave(beaconId, async () => {
      try {
        const saved = await ipc.saveUserNote(beaconId, note);
        setCards((prev) => prev.map((c) => (c.id === beaconId ? { ...c, userNote: saved } : c)));
        setRecords((prev) => prev.map((r) => (r.id === beaconId ? { ...r, userNote: saved } : r)));
      } catch (err) {
        showToast(`保存批注失败：${String(err)}`);
        throw err;
      }
    }),
    [queueRecordSave, showToast],
  );

  const handleSaveBeaconText = useCallback(
    (beaconId: number, text: string) => queueRecordSave(beaconId, async () => {
      try {
        const rawInput = await ipc.saveBeaconText(beaconId, text);
        setCards((prev) => prev.map((card) => (card.id === beaconId ? { ...card, rawInput } : card)));
        setRecords((prev) => prev.map((record) => (record.id === beaconId ? { ...record, rawInput } : record)));
        void refreshData();
      } catch (err) {
        showToast(`保存正文失败：${String(err)}`);
        throw err;
      }
    }),
    [queueRecordSave, refreshData, showToast],
  );

  const handleSaveBeaconTags = useCallback(
    (beaconId: number, tags: string[], undoInfo?: TagSaveUndoInfo) =>
      queueRecordSave(beaconId, async () => {
        const persistTags = async (next: string[]) => {
          try {
            const saved = await ipc.saveBeaconTags(beaconId, next);
            setCards((prev) => prev.map((card) => (card.id === beaconId ? { ...card, topicTags: saved } : card)));
            setRecords((prev) => prev.map((record) => (record.id === beaconId ? { ...record, topicTags: saved } : record)));
            if (tagUndoRef.current?.beaconId === beaconId) tagUndoRef.current.tags = saved;
            return saved;
          } catch (err) {
            showToast(`保存标签失败：${String(err)}`);
            throw err;
          }
        };

        const saved = await persistTags(tags);
        if (!undoInfo) return;
        const { removedTag, previousTags } = undoInfo;
        const undo = { beaconId, tags: saved };
        tagUndoRef.current = undo;
        showToast(`已移除 #${removedTag}`, {
          actionLabel: "撤销",
          fadeOnTimeout: true,
          onAction: () => {
            void queueRecordSave(beaconId, async () => {
              if (tagUndoRef.current !== undo) return;
              if (undo.tags.some((tag) => tag.toLowerCase() === removedTag.toLowerCase())) return;
              if (undo.tags.length >= MAX_USER_TOPIC_TAGS) {
                showToast(`已达 ${MAX_USER_TOPIC_TAGS} 个标签上限`);
                return;
              }
              const restored = [...undo.tags];
              restored.splice(previousTags.indexOf(removedTag), 0, removedTag);
              await persistTags(restored);
            }).catch(() => undefined);
          },
        });
      }),
    [queueRecordSave, showToast],
  );

  const allTagStats = useMemo(() => computeTagStats(records).all, [records]);

  const handleCloseReview = useCallback(async () => {
    if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.blur();
    const results = await Promise.allSettled(pendingRecordSaves.current.values());
    if (results.some((result) => result.status === "rejected")) return;
    await ipc.closeReviewWindow();
  }, []);

  const handleDeleteRecord = useCallback(async (id: number) => {
    if (deleteActionPending.current) return;
    deleteActionPending.current = true;
    try {
      await pendingRecordSaves.current.get(id);
      const durationMs = await ipc.deleteBeacon(id);
      setToast(null);
      setDeleteUndo({ id, expiresAt: performance.now() + durationMs });
      await refreshData();
    } catch (err) {
      showToast(`删除失败：${String(err)}`);
    } finally {
      deleteActionPending.current = false;
    }
  }, [refreshData, showToast]);

  const handleUndoDelete = useCallback(async () => {
    if (!deleteUndo || deleteActionPending.current) return;
    deleteActionPending.current = true;
    try {
      await ipc.undoDeleteBeacon(deleteUndo.id);
      setDeleteUndo(null);
      await refreshData();
      showToast("已撤销删除");
    } catch (err) {
      showToast(`撤销删除失败：${String(err)}`);
    } finally {
      deleteActionPending.current = false;
    }
  }, [deleteUndo, refreshData, showToast]);

  useEffect(() => {
    if (!deleteUndo) return;
    const timer = window.setTimeout(() => setDeleteUndo(null), deleteUndo.expiresAt - performance.now());
    return () => window.clearTimeout(timer);
  }, [deleteUndo]);

  const handleReanalyzeWithHint = useCallback(
    async (beaconId: number, hint: string, fromReview = false) => {
      try {
        await pendingRecordSaves.current.get(beaconId);
        await ipc.reanalyzeBeaconWithHint(beaconId, hint);
        if (fromReview) {
          removeCardAndAdvance(beaconId);
        }
        await refreshData();
        showToast("已按你的补充重新整理，完成后会自动回到「待批阅」");
      } catch (err) {
        showToast(`重新整理失败：${String(err)}`);
      }
    },
    [refreshData, removeCardAndAdvance, showToast],
  );

  const handleExportCurrent = useCallback(async () => {
    if (!currentCard || busyAction) return;
    setBusyAction(true);
    const targetId = currentCard.id;
    try {
      await pendingRecordSaves.current.get(targetId);
      const res = await ipc.reviewExportBeacon(targetId);
      removeCardAndAdvance(targetId);
      setSessionExported((n) => n + 1);
      setLastUndoTarget({ id: targetId, kind: "exported" });
      showToast("已存为 Markdown 笔记", {
        actionLabel: "打开文件",
        onAction: () => {
          void handleOpenAnchor(res.filePath);
        },
      });
    } catch (err) {
      showToast(`导出失败：${String(err)}`);
    } finally {
      setBusyAction(false);
    }
  }, [busyAction, currentCard, handleOpenAnchor, removeCardAndAdvance, showToast]);

  const handleArchiveCurrent = useCallback(
    async (reason: DiscardReason) => {
      if (!currentCard || busyAction) return;
      setBusyAction(true);
      const targetId = currentCard.id;
      try {
        await ipc.reviewArchiveBeacon(targetId, reason);
        removeCardAndAdvance(targetId);
        setSessionArchived((n) => n + 1);
        setLastUndoTarget({ id: targetId, kind: "archived" });
        showToast(reason === "context_drift" ? "已标记 AI 理解有误" : STATUS_META.archived.label, {
          actionLabel: "撤销",
          fadeOnTimeout: true,
          onAction: () => {
            void ipc.restoreBeaconToReady(targetId).then(() => {
              setSessionArchived((n) => Math.max(0, n - 1));
              setLastUndoTarget(null);
              setSelectedReviewId(targetId);
              setExpanded(false);
              void refreshData();
              showToast("已撤销，回到待批阅");
            });
          },
        });
      } catch (err) {
        showToast(`操作失败：${String(err)}`);
      } finally {
        setBusyAction(false);
      }
    },
    [busyAction, currentCard, refreshData, removeCardAndAdvance, showToast],
  );

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (settingsOpen) {
        if (e.key === "Escape") {
          e.preventDefault();
          closeSettingsModal();
        }
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") {
        if (e.key === "Escape") {
          (e.target as HTMLElement).blur();
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        void handleCloseReview();
        return;
      }
      const isUndo = e.key.toLowerCase() === "z";
      if (tab === "records" && deleteUndo && e.ctrlKey && !e.shiftKey && !e.altKey && isUndo) {
        e.preventDefault();
        void handleUndoDelete();
        return;
      }
      if (tab === "review" && (e.ctrlKey || e.metaKey) && isUndo) {
        if (lastUndoTarget) {
          e.preventDefault();
          void handleUndoLastReview();
        }
        return;
      }
      if (tab !== "review" || !currentCard) return;

      if (e.key === "[") {
        e.preventDefault();
        handleToggleQueueCollapsed();
      } else if (e.key === "ArrowUp") {
        if (cards.length > 1) {
          e.preventDefault();
          const prevIdx = (currentIndex - 1 + cards.length) % cards.length;
          handleSelectReviewCard(cards[prevIdx].id);
        }
      } else if (e.key === "ArrowDown") {
        if (cards.length > 1) {
          e.preventDefault();
          const nextIdx = (currentIndex + 1) % cards.length;
          handleSelectReviewCard(cards[nextIdx].id);
        }
      } else if (e.key === " ") {
        if (currentCard.hookSentence) {
          e.preventDefault();
          setExpanded((v) => !v);
        }
      } else if (e.key === "r" || e.key === "R") {
        if (currentCard.hookSentence) {
          e.preventDefault();
          void handleArchiveCurrent("context_drift");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    cards,
    closeSettingsModal,
    currentCard,
    currentIndex,
    deleteUndo,
    handleArchiveCurrent,
    handleCloseReview,
    handleSelectReviewCard,
    handleToggleQueueCollapsed,
    handleUndoDelete,
    handleUndoLastReview,
    lastUndoTarget,
    settingsOpen,
    tab,
  ]);

  const handleChangeTheme = useCallback(
    async (next: ThemeMode) => {
      setThemeMode(next);
      const current = settingsRef.current;
      if (current) {
        const updated = { ...current, theme: next };
        setSettings(updated);
        settingsRef.current = updated;
        pendingThemeSave.current = pendingThemeSave.current
          .then(() => ipc.saveSettings(updated))
          .catch((err) => showToast(`切换外观失败：${String(err)}`));
        await pendingThemeSave.current;
      }
    },
    [showToast],
  );

  const cycleTheme = async () => {
    const order: ThemeMode[] = ["light", "dark", "system"];
    const next = order[(order.indexOf(themeMode) + 1) % order.length];
    await handleChangeTheme(next);
  };

  const handleSaveAllSettings = async (
    nextSettings: AppSettings,
    newApiKey: string,
    voiceSecrets: { apiKey: string; apiSecret: string },
  ): Promise<boolean> => {
    try {
      await pendingThemeSave.current;
      const payload: AppSettings = { ...nextSettings, theme: settingsRef.current?.theme ?? themeMode };
      await ipc.saveSettings(payload);
      setSettings(payload);
      let savedSecret = false;
      if (newApiKey) {
        const status = await ipc.saveApiKey(newApiKey);
        setApiKeyStatus(status);
        savedSecret = true;
      }
      if (voiceSecrets.apiKey || voiceSecrets.apiSecret || payload.voiceAppId !== settings?.voiceAppId) {
        const vStatus = await ipc.saveVoiceCredentials(
          payload.voiceAppId,
          voiceSecrets.apiKey || undefined,
          voiceSecrets.apiSecret || undefined,
        );
        setVoiceCredentialStatus(vStatus);
        if (voiceSecrets.apiKey || voiceSecrets.apiSecret) {
          savedSecret = true;
        }
      }
      showToast(savedSecret ? "设置与密钥已保存并加密托管" : "设置已保存");
      return true;
    } catch (err) {
      showToast(`保存失败：${String(err)}`);
      return false;
    }
  };

  const handleDeleteApiKey = async () => {
    const status = await ipc.deleteApiKey();
    setApiKeyStatus(status);
    showToast("已清除本地凭据库中的 API Key");
  };

  const handleDeleteVoiceCredentials = async () => {
    const status = await ipc.deleteVoiceCredentials();
    setVoiceCredentialStatus(status);
    setSettings((prev) => (prev ? { ...prev, voiceAppId: "" } : prev));
    showToast("已清除本地凭据库中的语音密钥");
  };

  const handleRetryFailed = async () => {
    const count = await ipc.retryFailedBeacons();
    await refreshData();
    showToast(count > 0 ? `已将 ${count} 条失败记录重新加入整理队列` : "暂无失败记录");
  };

  const handleOpenExportDir = async () => {
    try {
      await ipc.openExportDirectory();
    } catch (err) {
      showToast(`无法打开目录：${String(err)}`);
    }
  };

  const visibleToast: ToastState | null = toast ?? (deleteUndo && {
    message: "已删除该记录",
    actionLabel: "撤销",
    onAction: () => void handleUndoDelete(),
    fadeAt: deleteUndo.expiresAt - UNDO_TOAST_FADE_MS,
  });
  const toastFadeAt = visibleToast?.fadeAt;
  const toastAnimationDelay = useMemo(
    () => toastFadeAt === undefined ? undefined : `${toastFadeAt - performance.now()}ms`,
    [toastFadeAt],
  );

  const processedCount = sessionExported + sessionArchived;
  const totalInRun = Math.max(sessionTotal, processedCount + cards.length);
  const progressPct =
    totalInRun > 0
      ? Math.min(100, Math.round((processedCount / totalInRun) * 100))
      : 100;

  const needsApiKey = Boolean(
    settings && !apiKeyStatus.configured && !isLocalLlmUrl(settings.llmBaseUrl),
  );
  const queuedCount = telemetry?.queuedCount ?? 0;
  const failedCount = telemetry?.failedCount ?? 0;
  const escapeTargetName = getEscapeTargetName(settings?.escapeTargetUrl);

  const navTabs: {
    key: ActiveTab;
    label: string;
    badge?: string;
    highlightBadge?: boolean;
    icon: typeof Inbox;
  }[] = [
    {
      key: "review",
      label: "待批阅",
      badge: cards.length > 0 ? String(cards.length) : undefined,
      highlightBadge: true,
      icon: Inbox,
    },
    {
      key: "records",
      label: "全部记录",
      badge: records.length > 0 ? String(records.length) : undefined,
      icon: Archive,
    },
  ];

  const effectiveTheme = themeMode === "system" ? systemTheme : themeMode;

  const handleMinimize = () => {
    void ipc.minimizeReviewWindow().catch((err) => {
      showToast(`最小化失败：${String(err)}`);
    });
  };

  const handleToggleMaximize = () => {
    void ipc
      .toggleMaximizeReviewWindow()
      .then((next) => setIsMaximized(next))
      .catch((err) => {
        showToast(`调整窗口大小失败：${String(err)}`);
      });
  };

  return (
    <div
      className="relative flex h-full w-full flex-col overflow-hidden rounded-none"
      style={{
        backgroundColor: "var(--bg-canvas)",
        border: isMaximized ? "none" : "1px solid var(--border-hairline)",
      }}
    >
      {/* 50px 顶栏：左侧品牌 + 中央纯粹二段胶囊 + 右侧功能/窗口控制分区 */}
      <header
        data-tauri-drag-region
        className="flex h-[50px] shrink-0 items-center justify-between px-4 text-[12px] font-medium"
        style={{
          color: "var(--text-secondary)",
          borderBottom: "1px solid var(--border-hairline)",
        }}
      >
        <div data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-2">
          <BrandLogo size={20} />
          <span
            data-tauri-drag-region
            className="text-[13px] font-semibold tracking-tight"
            style={{ color: "var(--text-primary)" }}
          >
            QueryBeacon
          </span>
        </div>

        {/* 中央纯粹二段胶囊：待批阅 | 全部记录 */}
        <nav
          className="flex shrink-0 items-center gap-1 rounded-[9px] p-1"
          style={{ backgroundColor: "var(--bg-subtle)" }}
          aria-label="主视图切换"
        >
          {navTabs.map((item) => {
            const Icon = item.icon;
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  closeSettingsModal();
                  setTab(item.key);
                }}
                className="qb-transition inline-flex h-[28px] cursor-pointer items-center gap-1.5 rounded-[7px] border-0 px-3 text-[12px] font-medium"
                style={{
                  backgroundColor: active ? "var(--bg-elevated)" : "transparent",
                  color: active ? "var(--text-primary)" : "var(--text-secondary)",
                  boxShadow: active ? "0 1px 2px rgba(28, 25, 23, 0.08)" : "none",
                }}
              >
                <Icon
                  size={13.5}
                  style={{
                    color: active ? "var(--accent-beacon)" : "var(--text-muted)",
                  }}
                />
                <span>{item.label}</span>
                {item.badge && (
                  <span
                    className="qb-mono inline-flex h-[16px] min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-semibold"
                    style={{
                      backgroundColor: item.highlightBadge
                        ? "var(--accent-beacon-bg)"
                        : "var(--border-hairline)",
                      color: item.highlightBadge
                        ? "var(--accent-beacon)"
                        : "var(--text-secondary)",
                    }}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* 右侧：[主题切换] [设置] | [最小化] [最大化/还原] [关闭] */}
        <div
          data-tauri-drag-region
          className="flex min-w-0 flex-1 items-center justify-end gap-1"
        >
          <button
            type="button"
            title={`切换外观主题（当前：${
              themeMode === "system" ? "跟随系统" : themeMode === "dark" ? "深岩" : "暖纸"
            }）`}
            aria-label="切换外观主题"
            onClick={() => void cycleTheme()}
            className="qb-icon-btn h-7 w-7"
            style={{ color: "var(--text-secondary)" }}
          >
            {effectiveTheme === "dark" ? <Moon size={14} /> : <Sun size={14} />}
          </button>

          <button
            type="button"
            title="设置"
            aria-label="设置"
            aria-expanded={settingsOpen}
            onClick={() => {
              if (settingsOpen) {
                closeSettingsModal();
              } else {
                openSettingsModal("general", false);
              }
            }}
            className="qb-icon-btn h-7 w-7"
            style={{
              backgroundColor: settingsOpen ? "var(--accent-beacon-bg)" : "transparent",
              color: settingsOpen ? "var(--accent-beacon)" : "var(--text-secondary)",
            }}
          >
            <SettingsIcon size={14} />
          </button>

          <span
            aria-hidden="true"
            className="mx-1.5 h-3.5 w-[1px]"
            style={{ backgroundColor: "var(--border-hairline)" }}
          />

          <div className="flex items-center gap-0.5">
            <button
              type="button"
              title="最小化"
              aria-label="最小化"
              onClick={handleMinimize}
              className="qb-icon-btn h-7 w-7"
              style={{ color: "var(--text-secondary)" }}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <line x1="3" y1="8.5" x2="13" y2="8.5" />
              </svg>
            </button>

            <button
              type="button"
              title={isMaximized ? "还原" : "最大化"}
              aria-label={isMaximized ? "还原窗口" : "最大化窗口"}
              onClick={handleToggleMaximize}
              className="qb-icon-btn h-7 w-7"
              style={{ color: "var(--text-secondary)" }}
            >
              {isMaximized ? (
                <svg
                  width="11.5"
                  height="11.5"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="2.6" y="4.8" width="8.4" height="8.4" rx="1.4" />
                  <path d="M5.4 4.8V3.7a1.1 1.1 0 0 1 1.1-1.1h5.8a1.1 1.1 0 0 1 1.1 1.1v5.8a1.1 1.1 0 0 1-1.1 1.1H11" />
                </svg>
              ) : (
                <svg
                  width="11.5"
                  height="11.5"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.45"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="3" y="3" width="10" height="10" rx="1.6" />
                </svg>
              )}
            </button>

            <button
              type="button"
              title="关闭窗口 (Esc)"
              aria-label="关闭窗口"
              onClick={() => void handleCloseReview()}
              className="qb-icon-btn qb-close-btn h-7 w-7"
              style={{ color: "var(--text-secondary)" }}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <line x1="3.8" y1="3.8" x2="12.2" y2="12.2" />
                <line x1="12.2" y1="3.8" x2="3.8" y2="12.2" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      {/* 待批阅进度细线（仅本次已开始处理且仍有剩余时柔和展示） */}
      {tab === "review" && currentCard && processedCount > 0 && (
        <div
          className="pointer-events-none absolute inset-x-0 top-[50px] z-10 h-[2px]"
          style={{ backgroundColor: "var(--border-hairline)" }}
        >
          <div
            className="h-full motion-safe:transition-[width] motion-safe:duration-150"
            style={{
              width: `${progressPct}%`,
              backgroundColor: "var(--accent-beacon)",
            }}
          />
        </div>
      )}

      {/* 主内容区 */}
      <main className="min-h-0 flex-1 overflow-hidden">
        {tab === "review" && (
          <ReviewTabView
            loading={loading}
            showLoadingHint={showLoadingHint}
            cards={cards}
            availableTags={allTagStats}
            currentCard={currentCard}
            totalInRun={totalInRun}
            sessionExported={sessionExported}
            sessionArchived={sessionArchived}
            expanded={expanded}
            queueCollapsed={queueCollapsed}
            escapeTargetName={escapeTargetName}
            onSelectCard={handleSelectReviewCard}
            onToggleQueueCollapsed={handleToggleQueueCollapsed}
            onToggleExpanded={() => setExpanded((v) => !v)}
            onCloseExpanded={() => setExpanded(false)}
            busyAction={busyAction}
            queuedCount={queuedCount}
            failedCount={failedCount}
            needsApiKey={needsApiKey}
            aiGenerateMode={settings?.aiGenerateMode ?? "auto"}
            onGenerateAiCurrent={() => {
              if (!currentCard) return;
              const targetId = currentCard.id;
              void (async () => {
                try {
                  await pendingRecordSaves.current.get(targetId);
                  await ipc.retrySingleBeacon(targetId);
                  removeCardAndAdvance(targetId);
                  await refreshData();
                  showToast("已开始生成 AI 线索，完成后会自动回到「待批阅」");
                } catch (err) {
                  showToast(`触发生成失败：${String(err)}`);
                }
              })();
            }}
            onExport={() => void handleExportCurrent()}
            onArchive={(reason) => void handleArchiveCurrent(reason)}
            onSaveBeaconText={handleSaveBeaconText}
            onSaveUserNote={async (note) => {
              if (currentCard) await handleSaveUserNote(currentCard.id, note);
            }}
            onSaveBeaconTags={async (tags, undoInfo) => {
              if (currentCard) await handleSaveBeaconTags(currentCard.id, tags, undoInfo);
            }}
            onReanalyzeWithHint={async (hint) => {
              if (currentCard) await handleReanalyzeWithHint(currentCard.id, hint, true);
            }}
            onEscapeCurrent={() => {
              if (currentCard) void handleEscapeById(currentCard.id);
            }}
            onCopyMarkdown={handleCopyMarkdown}
            onRetryFailed={() => void handleRetryFailed()}
            onOpenAnchor={(anchor) => void handleOpenAnchor(anchor)}
            onClickTag={(tag) => {
              setPendingTagSearch({ tag, recordId: currentCard?.id });
              setTab("records");
            }}
            onGoRecords={() => setTab("records")}
            onGoSettings={() => openSettingsModal("ai", false)}
            onClose={() => void handleCloseReview()}
          />
        )}

        {tab === "records" && (
          <RecordsTabView
            records={records}
            loading={loading}
            showLoadingHint={showLoadingHint}
            needsApiKey={needsApiKey}
            escapeTargetName={escapeTargetName}
            onGoSettings={() => openSettingsModal("ai", false)}
            onExportRecord={async (id) => {
              try {
                await pendingRecordSaves.current.get(id);
                const res = await ipc.reviewExportBeacon(id);
                await refreshData();
                showToast("已存为 Markdown 笔记", {
                  actionLabel: "打开文件",
                  onAction: () => {
                    void handleOpenAnchor(res.filePath);
                  },
                });
              } catch (err) {
                showToast(`导出失败：${String(err)}`);
              }
            }}
            onArchiveRecord={async (id) => {
              await ipc.reviewArchiveBeacon(id, "low_value");
              await refreshData();
              showToast(STATUS_META.archived.label);
            }}
            onRestoreToReady={async (id) => {
              const nextStatus = await ipc.restoreBeaconToReady(id);
              await refreshData();
              showToast(
                nextStatus === "ready" ? "已恢复到「待批阅」" : "已重新加入后台整理队列",
              );
            }}
            onRetryRecord={async (id) => {
              await ipc.retrySingleBeacon(id);
              await refreshData();
              showToast("已重新加入后台整理队列");
            }}
            onReanalyzeWithHint={(id, hint) => handleReanalyzeWithHint(id, hint, false)}
            onSaveBeaconText={handleSaveBeaconText}
            onSaveUserNote={handleSaveUserNote}
            onSaveBeaconTags={handleSaveBeaconTags}
            onDeleteRecord={handleDeleteRecord}
            onEscapeRecord={handleEscapeById}
            onCopyMarkdown={handleCopyMarkdown}
            onOpenAnchor={handleOpenAnchor}
            onOpenExportDir={handleOpenExportDir}
            onTriggerCapture={async () => {
              await ipc.triggerCaptureTest();
            }}
            initialTagSearch={pendingTagSearch}
            onConsumeInitialTagSearch={consumePendingTagSearch}
          />
        )}

      </main>

      {/* 居中悬浮设置卡（方案 A2 精修版，轻暖雾遮罩不销毁底层阅读现场） */}
      {settingsOpen && (
        <SettingsTabView
          initialSection={settingsSection}
          autoExpandVoice={autoExpandVoice}
          appVersion={appVersion}
          themeMode={themeMode}
          settings={settings}
          apiKeyStatus={apiKeyStatus}
          voiceCredentialStatus={voiceCredentialStatus}
          telemetry={telemetry}
          showLoadingHint={showLoadingHint}
          onClose={closeSettingsModal}
          onChangeTheme={handleChangeTheme}
          onSaveAll={handleSaveAllSettings}
          onDeleteApiKey={handleDeleteApiKey}
          onDeleteVoiceCredentials={handleDeleteVoiceCredentials}
          onTestConnection={(baseUrl, model, keyOverride) =>
            ipc.testLlmConnection(baseUrl, model, keyOverride)
          }
          onTestVoiceConnection={(appId, keyOverride, secretOverride) =>
            ipc.testVoiceConnection(appId, keyOverride, secretOverride)
          }
          onOpenExportDir={handleOpenExportDir}
          onTriggerCaptureTest={() => ipc.triggerCaptureTest()}
          onRetryFailed={handleRetryFailed}
        />
      )}

      {/* 交互式操作反馈 Toast（支持点击撤销/打开文件） */}
      {visibleToast && (
        <div
          key={toastFadeAt ?? visibleToast.message}
          className={`fixed bottom-16 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-[10px] px-3.5 py-2 text-[12px] font-medium shadow-lg ${toastFadeAt === undefined ? "" : "qb-undo-toast"}`}
          style={{
            backgroundColor: "var(--text-primary)",
            color: "var(--bg-canvas)",
            animationDelay: toastAnimationDelay,
            animationDuration: toastFadeAt === undefined ? undefined : `${UNDO_TOAST_FADE_MS}ms`,
          }}
        >
          <span role="status">{visibleToast.message}</span>
          {visibleToast.actionLabel && visibleToast.onAction && (
            <button
              type="button"
              onClick={() => {
                const fn = visibleToast.onAction;
                setToast(null);
                fn?.();
              }}
              className="qb-transition cursor-pointer rounded-[6px] border-0 px-2 py-0.5 text-[11px] font-semibold"
              style={{
                backgroundColor: "var(--accent-beacon)",
                color: "#fff",
              }}
            >
              {visibleToast.actionLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
