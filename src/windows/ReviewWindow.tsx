import {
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
  DrawerGroupItem,
  DrawerGroupPalette,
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
  type TagSaveUndoInfo,
} from "./review/helpers";
import { RecordsTabView } from "./review/RecordsTabView";
import { SettingsTabView, type SettingsSection } from "./review/SettingsTabView";

interface ToastState {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  fadeAt?: number;
}

const UNDO_TOAST_FADE_MS = 240;
const LOADING_HINT_DELAY_MS = 180;

function getInitialRouteFromUrl(): {
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  expandVoice: boolean;
} {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("tab");
  if (raw === "settings") {
    return { settingsOpen: true, settingsSection: "general", expandVoice: false };
  }
  if (raw === "settings_voice") {
    return { settingsOpen: true, settingsSection: "ai", expandVoice: true };
  }
  if (raw === "telemetry") {
    return { settingsOpen: true, settingsSection: "stats", expandVoice: false };
  }
  return { settingsOpen: false, settingsSection: "general", expandVoice: false };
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
  const [settingsOpen, setSettingsOpen] = useState(initialRoute.settingsOpen);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(
    initialRoute.settingsSection,
  );
  const [autoExpandVoice, setAutoExpandVoice] = useState(initialRoute.expandVoice);
  const [isMaximized, setIsMaximized] = useState(false);
  const [appVersion, setAppVersion] = useState("0.2.4");

  const openSettingsModal = useCallback((section: SettingsSection, expandVoice = false) => {
    setSettingsSection(section);
    setAutoExpandVoice(expandVoice);
    setSettingsOpen(true);
  }, []);

  const closeSettingsModal = useCallback(() => {
    setSettingsOpen(false);
    setAutoExpandVoice(false);
  }, []);

  const [composingDraft, setComposingDraft] = useState(false);
  const [records, setRecords] = useState<BeaconRecordItem[]>([]);
  const [drawerGroups, setDrawerGroups] = useState<DrawerGroupItem[]>([]);
  const [unfiledSortOrder, setUnfiledSortOrder] = useState<number | null>(null);
  const [drawerOverlayOpen, setDrawerOverlayOpen] = useState(false);
  const [trashedRecords, setTrashedRecords] = useState<BeaconRecordItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [showLoadingHint, setShowLoadingHint] = useState(false);

  const [lastTrashedUndoId, setLastTrashedUndoId] = useState<number | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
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

  const refreshData = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    try {
      const [allList, trashedList, groupsList, nextUnfiledOrder, summary] = await Promise.all([
        ipc.listAllRecords(),
        ipc.listTrashedRecords(),
        ipc.listDrawerGroups(),
        ipc.getDrawerUnfiledSortOrder(),
        ipc.getTelemetrySummary(),
      ]);
      if (sequence !== refreshSequence.current) return;
      setRecords(allList);
      setTrashedRecords(trashedList);
      setDrawerGroups(groupsList);
      setUnfiledSortOrder(nextUnfiledOrder);
      setTelemetry(summary);
    } catch (err) {
      if (sequence === refreshSequence.current) showToast(`读取记录失败：${String(err)}`);
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, [showToast]);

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

  // 已关闭 Tauri 文件拖放劫持以启用 WebView2 原生 HTML5 拖拽；此处阻止外部文件误拖导致页面跳转
  useEffect(() => {
    const preventExternalFileNav = (e: DragEvent) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("Files")) {
        e.preventDefault();
      }
    };
    window.addEventListener("dragover", preventExternalFileNav);
    window.addEventListener("drop", preventExternalFileNav);
    return () => {
      window.removeEventListener("dragover", preventExternalFileNav);
      window.removeEventListener("drop", preventExternalFileNav);
    };
  }, []);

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
          setComposingDraft(false);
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

  const handleQuickCopyCard = useCallback(
    async (text: string) => {
      await ipc.copyTextToClipboard(text);
      showToast("已复制原文与现场");
    },
    [showToast],
  );

  const handleMarkRecordViewed = useCallback((beaconId: number) => {
    const now = Date.now();
    setRecords((prev) =>
      prev.map((rec) =>
        rec.id === beaconId && rec.reviewedAt === null ? { ...rec, reviewedAt: now } : rec,
      ),
    );
    void ipc.markBeaconViewed(beaconId).catch(() => {});
  }, []);

  const handleCreateDrawerGroup = useCallback(
    async (
      name: string,
      palette: DrawerGroupPalette | null,
      beaconIds: number[],
    ): Promise<DrawerGroupItem | null> => {
      try {
        const created = await ipc.createDrawerGroup(name, palette, beaconIds);
        await refreshData();
        return created;
      } catch (err) {
        showToast(`新建分组失败：${String(err)}`);
        return null;
      }
    },
    [refreshData, showToast],
  );

  const handleRenameDrawerGroup = useCallback(
    async (groupId: number, name: string) => {
      try {
        await ipc.renameDrawerGroup(groupId, name);
        await refreshData();
      } catch (err) {
        showToast(`重命名分组失败：${String(err)}`);
      }
    },
    [refreshData, showToast],
  );

  const handleDeleteDrawerGroup = useCallback(
    async (groupId: number, groupName: string) => {
      try {
        await ipc.deleteDrawerGroup(groupId);
        await refreshData();
        showToast(`已删除分组「${groupName}」，记录已退回未分组`);
      } catch (err) {
        showToast(`删除分组失败：${String(err)}`);
      }
    },
    [refreshData, showToast],
  );

  const handleMoveBeaconToGroup = useCallback(
    async (beaconId: number, groupId: number | null) => {
      try {
        await ipc.moveBeaconToGroup(beaconId, groupId);
        await refreshData();
      } catch (err) {
        showToast(`移动记录失败：${String(err)}`);
      }
    },
    [refreshData, showToast],
  );

  const handleMoveBeaconToDraft = useCallback(
    async (beaconId: number) => {
      try {
        await ipc.moveBeaconToDraft(beaconId);
        await refreshData();
      } catch (err) {
        showToast(`移回草稿失败：${String(err)}`);
      }
    },
    [refreshData, showToast],
  );

  const handleReorderDrawerGroups = useCallback(
    async (bucketOrder: (number | null)[]) => {
      const nextUnfiledIdx = bucketOrder.indexOf(null);
      if (nextUnfiledIdx !== -1) {
        setUnfiledSortOrder(nextUnfiledIdx);
      }
      setDrawerGroups((prev) => {
        const byId = new Map(prev.map((group) => [group.id, group]));
        const seen = new Set<number>();
        const next: DrawerGroupItem[] = [];
        bucketOrder.forEach((entry, index) => {
          if (entry === null) return;
          const item = byId.get(entry);
          if (item && !seen.has(entry)) {
            seen.add(entry);
            next.push({ ...item, sortOrder: index });
          }
        });
        let tailOrder = bucketOrder.length;
        for (const item of prev) {
          if (!seen.has(item.id)) {
            next.push({ ...item, sortOrder: tailOrder++ });
          }
        }
        return next;
      });
      try {
        await ipc.reorderDrawerGroups(bucketOrder);
      } catch (err) {
        await refreshData();
        showToast(`调整分组顺序失败：${String(err)}`);
      }
    },
    [refreshData, showToast],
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

  const handleUndoTrash = useCallback(async () => {
    if (lastTrashedUndoId === null || busyAction) return;
    setBusyAction(true);
    const restoreId = lastTrashedUndoId;
    try {
      await ipc.undoTrashBeacon(restoreId);
      setLastTrashedUndoId(null);
      await refreshData();
      showToast("已撤销扔进废纸篓");
    } catch (err) {
      showToast(`撤销失败：${String(err)}`);
    } finally {
      setBusyAction(false);
    }
  }, [busyAction, lastTrashedUndoId, refreshData, showToast]);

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
    (beaconId: number, note: string) =>
      queueRecordSave(beaconId, async () => {
        try {
          const saved = await ipc.saveUserNote(beaconId, note);
          setRecords((prev) => prev.map((r) => (r.id === beaconId ? { ...r, userNote: saved } : r)));
        } catch (err) {
          showToast(`保存批注失败：${String(err)}`);
          throw err;
        }
      }),
    [queueRecordSave, showToast],
  );

  const handleSaveBeaconText = useCallback(
    (beaconId: number, text: string) =>
      queueRecordSave(beaconId, async () => {
        try {
          const rawInput = await ipc.saveBeaconText(beaconId, text);
          setRecords((prev) =>
            prev.map((record) => (record.id === beaconId ? { ...record, rawInput } : record)),
          );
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
            setRecords((prev) =>
              prev.map((record) =>
                record.id === beaconId ? { ...record, topicTags: saved } : record,
              ),
            );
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

  const allTagStats = useMemo(() => computeTagStats(records), [records]);

  const handleCloseReview = useCallback(async () => {
    if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.blur();
    const results = await Promise.allSettled(pendingRecordSaves.current.values());
    if (results.some((result) => result.status === "rejected")) return;
    await ipc.closeReviewWindow();
  }, []);

  const handleStartBlankDraft = useCallback(() => {
    closeSettingsModal();
    setComposingDraft(true);
  }, [closeSettingsModal]);

  const handleCommitBlankDraft = useCallback(
    async (rawInput: string, userNote: string) => {
      try {
        await ipc.createBlankDraft(rawInput, userNote);
        setComposingDraft(false);
        await refreshData();
        showToast("已保存到草稿");
      } catch (err) {
        showToast(`新建草稿失败：${String(err)}`);
        throw err;
      }
    },
    [refreshData, showToast],
  );

  const handleTrashBeacon = useCallback(
    async (id: number) => {
      if (busyAction) return;
      setBusyAction(true);
      try {
        await pendingRecordSaves.current.get(id);
        await ipc.trashBeacon(id);
        setLastTrashedUndoId(id);
        await refreshData();
        showToast("已扔进废纸篓", {
          actionLabel: "撤销",
          fadeOnTimeout: true,
          onAction: () => {
            void ipc.undoTrashBeacon(id).then(() => {
              setLastTrashedUndoId(null);
              void refreshData();
              showToast("已撤销扔进废纸篓");
            });
          },
        });
      } catch (err) {
        showToast(`移入废纸篓失败：${String(err)}`);
      } finally {
        setBusyAction(false);
      }
    },
    [busyAction, refreshData, showToast],
  );

  const handleRestoreFromTrash = useCallback(
    async (id: number) => {
      try {
        await ipc.restoreFromTrash(id);
        await refreshData();
        showToast("已捡回草稿");
      } catch (err) {
        showToast(`捡回草稿失败：${String(err)}`);
      }
    },
    [refreshData, showToast],
  );

  const handlePermanentlyDelete = useCallback(
    async (id: number) => {
      try {
        await ipc.permanentlyDeleteBeacon(id);
        await refreshData();
        showToast("已彻底清除");
      } catch (err) {
        showToast(`彻底清除失败：${String(err)}`);
      }
    },
    [refreshData, showToast],
  );

  const handleEmptyTrash = useCallback(async () => {
    try {
      const removed = await ipc.emptyTrash();
      await refreshData();
      showToast(removed > 0 ? `已清空废纸篓（${removed} 条）` : "废纸篓已是空的");
    } catch (err) {
      showToast(`清空废纸篓失败：${String(err)}`);
    }
  }, [refreshData, showToast]);

  const handleReanalyzeWithHint = useCallback(
    async (beaconId: number, hint: string) => {
      try {
        await pendingRecordSaves.current.get(beaconId);
        await ipc.reanalyzeBeaconWithHint(beaconId, hint);
        await refreshData();
        showToast("已按你的补充重新整理，稍后自动更新线索");
      } catch (err) {
        showToast(`重新整理失败：${String(err)}`);
      }
    },
    [refreshData, showToast],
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
        if (drawerOverlayOpen) return;
        e.preventDefault();
        if (composingDraft) {
          setComposingDraft(false);
        } else {
          void handleCloseReview();
        }
        return;
      }
      const isUndo = e.key.toLowerCase() === "z";
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && isUndo && lastTrashedUndoId !== null) {
        e.preventDefault();
        void handleUndoTrash();
        return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "n" || e.key === "N")) {
        if (drawerOverlayOpen) return;
        e.preventDefault();
        handleStartBlankDraft();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    closeSettingsModal,
    composingDraft,
    drawerOverlayOpen,
    handleCloseReview,
    handleStartBlankDraft,
    handleUndoTrash,
    lastTrashedUndoId,
    settingsOpen,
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

  const visibleToast: ToastState | null = toast;
  const toastFadeAt = visibleToast?.fadeAt;
  const toastAnimationDelay = useMemo(
    () => (toastFadeAt === undefined ? undefined : `${toastFadeAt - performance.now()}ms`),
    [toastFadeAt],
  );

  const needsApiKey = Boolean(
    settings && !apiKeyStatus.configured && !isLocalLlmUrl(settings.llmBaseUrl),
  );
  const escapeTargetName = getEscapeTargetName(settings?.escapeTargetUrl);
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
      {/* 50px 极简顶栏：左侧品牌 + 中央留白可拖拽 + 右侧功能/窗口控制 */}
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

      {/* 主内容区：统一双翼抽屉与草稿工作台 */}
      <main className="min-h-0 flex-1 overflow-hidden">
        <RecordsTabView
          drawerRecords={records}
          drawerGroups={drawerGroups}
          unfiledSortOrder={unfiledSortOrder}
          trashedRecords={trashedRecords}
          availableTags={allTagStats}
          loading={loading}
          showLoadingHint={showLoadingHint}
          needsApiKey={needsApiKey}
          escapeTargetName={escapeTargetName}
          composingDraft={composingDraft}
          onGoSettings={() => openSettingsModal("ai", false)}
          onDetailOpenChange={setDrawerOverlayOpen}
          onExportRecord={async (id) => {
            try {
              await pendingRecordSaves.current.get(id);
              const res = await ipc.reviewExportBeacon(id);
              await refreshData();
              showToast("已导出为 Markdown 笔记", {
                actionLabel: "打开文件",
                onAction: () => {
                  void handleOpenAnchor(res.filePath);
                },
              });
            } catch (err) {
              showToast(`导出失败：${String(err)}`);
            }
          }}
          onTrashRecord={handleTrashBeacon}
          onRestoreFromTrash={handleRestoreFromTrash}
          onPermanentlyDelete={handlePermanentlyDelete}
          onEmptyTrash={handleEmptyTrash}
          onRetryRecord={async (id) => {
            try {
              await pendingRecordSaves.current.get(id);
              await ipc.retrySingleBeacon(id);
              await refreshData();
              showToast("已开始生成 AI 线索，完成后自动更新");
            } catch (err) {
              showToast(`触发整理失败：${String(err)}`);
            }
          }}
          onReanalyzeWithHint={handleReanalyzeWithHint}
          onSaveBeaconText={handleSaveBeaconText}
          onSaveUserNote={handleSaveUserNote}
          onSaveBeaconTags={handleSaveBeaconTags}
          onMarkRecordViewed={handleMarkRecordViewed}
          onEscapeRecord={handleEscapeById}
          onCopyMarkdown={handleCopyMarkdown}
          onQuickCopyCard={handleQuickCopyCard}
          onOpenAnchor={handleOpenAnchor}
          onCreateDrawerGroup={handleCreateDrawerGroup}
          onRenameDrawerGroup={handleRenameDrawerGroup}
          onDeleteDrawerGroup={handleDeleteDrawerGroup}
          onMoveBeaconToGroup={handleMoveBeaconToGroup}
          onMoveBeaconToDraft={handleMoveBeaconToDraft}
          onReorderDrawerGroups={handleReorderDrawerGroups}
          onStartBlankDraft={handleStartBlankDraft}
          onCancelBlankDraft={() => setComposingDraft(false)}
          onCommitBlankDraft={handleCommitBlankDraft}
        />
      </main>

      {/* 居中悬浮设置卡 */}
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

      {/* 交互式操作反馈 Toast */}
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
