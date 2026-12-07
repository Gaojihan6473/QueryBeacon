import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Hash,
  Image as ImageIcon,
  Inbox,
  PenLine,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ipc } from "../../shared/ipc";
import type {
  BeaconRecordItem,
  DrawerGroupItem,
  DrawerGroupPalette,
} from "../../shared/types";
import { DetailActionBar } from "./DetailActionBar";
import { DrawerDetailModal } from "./DrawerDetailModal";
import {
  DrawerGroupRail,
  type DrawerBucket,
  type DrawerDragPayload,
  type DrawerDropTarget,
} from "./DrawerGroupRail";
import {
  formatCardQuickCopy,
  formatCompactDate,
  formatListSourceName,
  formatNoteCardPreview,
  formatShortTime,
  formatSourceName,
  getNextDrawerPalette,
  getPrimaryQuestionTitle,
  getTrashRemainingDays,
  isDraftStatus,
  isUnreadDraftRecord,
  matchesSearchFilter,
  tokenizeSearchQuery,
  type TagSaveUndoInfo,
  type TagStat,
} from "./helpers";
import { QuestionDetailContent } from "./QuestionDetailContent";

interface RecordsTabViewProps {
  drawerRecords: BeaconRecordItem[];
  drawerGroups: DrawerGroupItem[];
  unfiledSortOrder: number | null;
  trashedRecords: BeaconRecordItem[];
  availableTags: TagStat[];
  loading: boolean;
  showLoadingHint: boolean;
  needsApiKey: boolean;
  escapeTargetName: string;
  composingDraft: boolean;
  onExportRecord: (id: number) => Promise<void>;
  onTrashRecord: (id: number) => Promise<void>;
  onRestoreFromTrash: (id: number) => Promise<void>;
  onPermanentlyDelete: (id: number) => Promise<void>;
  onEmptyTrash: () => Promise<void>;
  onRetryRecord: (id: number) => Promise<void>;
  onReanalyzeWithHint: (id: number, hint: string) => Promise<void>;
  onSaveBeaconText: (id: number, text: string) => Promise<void>;
  onSaveUserNote: (id: number, note: string) => Promise<void>;
  onSaveBeaconTags: (id: number, tags: string[], undoInfo?: TagSaveUndoInfo) => Promise<void>;
  onMarkRecordViewed: (id: number) => void;
  onEscapeRecord: (id: number) => Promise<void>;
  onCopyMarkdown: (text: string) => Promise<void>;
  onQuickCopyCard: (text: string) => Promise<void>;
  onOpenAnchor: (target: string) => Promise<void>;
  onCreateDrawerGroup: (
    name: string,
    palette: DrawerGroupPalette | null,
    beaconIds: number[],
  ) => Promise<DrawerGroupItem | null>;
  onRenameDrawerGroup: (groupId: number, name: string) => Promise<void>;
  onDeleteDrawerGroup: (groupId: number, groupName: string) => Promise<void>;
  onMoveBeaconToGroup: (beaconId: number, groupId: number | null) => Promise<void>;
  onMoveBeaconToDraft: (beaconId: number) => Promise<void>;
  onReorderDrawerGroups: (bucketOrder: (number | null)[]) => Promise<void>;
  onStartBlankDraft: () => void;
  onCancelBlankDraft: () => void;
  onCommitBlankDraft: (rawInput: string, userNote: string) => Promise<void>;
  onGoSettings: () => void;
  onDetailOpenChange?: (open: boolean) => void;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderHighlightedText(text: string, tokens: readonly string[]): ReactNode {
  if (!text || tokens.length === 0) return text;
  const sorted = [...tokens].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(${sorted.map(escapeRegExp).join("|")})`, "gi");
  const parts = text.split(pattern);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark key={idx} className="qb-drawer-highlight">
        {part}
      </mark>
    ) : (
      <Fragment key={idx}>{part}</Fragment>
    ),
  );
}

function findContextSnippet(
  contextText: string | null | undefined,
  tokens: readonly string[],
): string | null {
  const cleaned = contextText?.replace(/\s+/g, " ").trim();
  if (!cleaned || tokens.length === 0) return null;
  const lower = cleaned.toLowerCase();
  let earliest = -1;
  for (const token of tokens) {
    const idx = lower.indexOf(token.toLowerCase());
    if (idx !== -1 && (earliest === -1 || idx < earliest)) {
      earliest = idx;
    }
  }
  if (earliest === -1) return null;
  const start = Math.max(0, earliest - 18);
  const end = Math.min(cleaned.length, earliest + 72);
  return `${start > 0 ? "…" : ""}${cleaned.slice(start, end)}${end < cleaned.length ? "…" : ""}`;
}

const MAX_DRAWER_THUMB_CACHE = 40;
const THUMB_TARGET_W = 160;
const THUMB_TARGET_H = 100;
const drawerThumbCache = new Map<string, string | null>();
const drawerThumbInFlight = new Map<string, Promise<string | null>>();

function rememberDrawerThumb(key: string, url: string | null) {
  drawerThumbCache.delete(key);
  drawerThumbCache.set(key, url);
  if (drawerThumbCache.size > MAX_DRAWER_THUMB_CACHE) {
    const oldest = drawerThumbCache.keys().next().value;
    if (oldest !== undefined) drawerThumbCache.delete(oldest);
  }
}

function downscaleThumbDataUrl(rawUrl: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const sw = img.naturalWidth;
        const sh = img.naturalHeight;
        if (!sw || !sh) {
          resolve(rawUrl);
          return;
        }
        const canvas = document.createElement("canvas");
        canvas.width = THUMB_TARGET_W;
        canvas.height = THUMB_TARGET_H;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(rawUrl);
          return;
        }
        const targetRatio = THUMB_TARGET_W / THUMB_TARGET_H;
        const srcRatio = sw / sh;
        let cropW = sw;
        let cropH = sh;
        let cropX = 0;
        let cropY = 0;
        if (srcRatio > targetRatio) {
          cropW = sh * targetRatio;
          cropX = (sw - cropW) / 2;
        } else {
          cropH = sw / targetRatio;
          cropY = (sh - cropH) / 2;
        }
        ctx.drawImage(img, cropX, cropY, cropW, cropH, 0, 0, THUMB_TARGET_W, THUMB_TARGET_H);
        const webp = canvas.toDataURL("image/webp", 0.82);
        if (webp.startsWith("data:image/webp")) {
          resolve(webp);
          return;
        }
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      } catch {
        resolve(rawUrl);
      }
    };
    img.onerror = () => resolve(rawUrl);
    img.src = rawUrl;
  });
}

function loadDrawerThumb(beaconId: number, cacheKey: string): Promise<string | null> {
  if (drawerThumbCache.has(cacheKey)) {
    const cached = drawerThumbCache.get(cacheKey) ?? null;
    rememberDrawerThumb(cacheKey, cached);
    return Promise.resolve(cached);
  }
  const existing = drawerThumbInFlight.get(cacheKey);
  if (existing) return existing;

  const task = ipc
    .getBeaconImageDataUrl(beaconId)
    .then(async (raw) => {
      if (!raw) {
        rememberDrawerThumb(cacheKey, null);
        return null;
      }
      const compact = await downscaleThumbDataUrl(raw);
      rememberDrawerThumb(cacheKey, compact);
      return compact;
    })
    .catch(() => null)
    .finally(() => {
      drawerThumbInFlight.delete(cacheKey);
    });

  drawerThumbInFlight.set(cacheKey, task);
  return task;
}

function DrawerCardThumb({
  beaconId,
  imagePath,
  width,
  height,
}: {
  beaconId: number;
  imagePath: string;
  width: number;
  height: number;
}) {
  const cacheKey = `${beaconId}:${imagePath}`;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(() => drawerThumbCache.has(cacheKey));
  const [loaded, setLoaded] = useState<{ key: string; url: string | null } | null>(() =>
    drawerThumbCache.has(cacheKey)
      ? { key: cacheKey, url: drawerThumbCache.get(cacheKey) ?? null }
      : null,
  );

  useEffect(() => {
    if (drawerThumbCache.has(cacheKey)) {
      setInView(true);
      setLoaded({ key: cacheKey, url: drawerThumbCache.get(cacheKey) ?? null });
      return;
    }
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [cacheKey]);

  useEffect(() => {
    if (!inView) return;
    if (loaded?.key === cacheKey) return;
    let active = true;
    void loadDrawerThumb(beaconId, cacheKey).then((url) => {
      if (active) setLoaded({ key: cacheKey, url });
    });
    return () => {
      active = false;
    };
  }, [beaconId, cacheKey, inView, loaded?.key]);

  const url = loaded?.key === cacheKey ? loaded.url : drawerThumbCache.get(cacheKey) ?? null;

  return (
    <div
      ref={containerRef}
      data-drawer-card-thumb="true"
      className="qb-drawer-thumb-frame flex shrink-0 items-center justify-center overflow-hidden rounded-[5px]"
      style={{ width: `${width}px`, height: `${height}px` }}
    >
      {url ? (
        <img
          src={url}
          alt=""
          draggable={false}
          className="qb-drawer-quiet-thumb block h-full w-full object-cover"
        />
      ) : (
        <ImageIcon size={12} style={{ color: "var(--text-faint)" }} />
      )}
    </div>
  );
}

function ComposeDraftModal({
  onCancel,
  onCommit,
}: {
  onCancel: () => void;
  onCommit: (rawInput: string, userNote: string) => Promise<void>;
}) {
  const [rawInput, setRawInput] = useState("");
  const [userNote, setUserNote] = useState("");
  const [saving, setSaving] = useState(false);
  const titleInputRef = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    titleInputRef.current?.focus();
  }, []);

  const submit = async () => {
    const trimmed = rawInput.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      await onCommit(trimmed, userNote);
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        void submit();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  });

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="写一条草稿"
      data-compose-draft-modal="true"
      onClick={onCancel}
      className="qb-modal-fade fixed inset-0 z-30 flex items-center justify-center p-5"
      style={{ backgroundColor: "var(--modal-backdrop)" }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="qb-drawer-detail-sheet flex w-full max-w-[560px] flex-col overflow-hidden rounded-[14px]"
      >
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-3"
          style={{ borderBottom: "1px solid var(--border-hairline)" }}
        >
          <span className="text-[12.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
            写一条草稿
          </span>
          <button
            type="button"
            aria-label="取消新建草稿"
            title="取消 (Esc)"
            onClick={onCancel}
            className="qb-icon-btn h-7 w-7"
            style={{ color: "var(--text-muted)" }}
          >
            <X size={14} />
          </button>
        </div>

        <div className="space-y-4 px-7 pt-5 pb-4">
          <textarea
            ref={titleInputRef}
            data-compose-draft-title="true"
            rows={3}
            value={rawInput}
            onChange={(e) => setRawInput(e.currentTarget.value)}
            placeholder="记下此刻冒出的问题、想法或灵感…"
            className="w-full resize-none border-0 bg-transparent text-[16px] font-medium leading-[1.55] outline-none select-text"
            style={{ color: "var(--text-primary)" }}
          />
          <div style={{ borderTop: "1px solid var(--border-hairline-soft)" }} className="pt-3">
            <textarea
              data-compose-draft-note="true"
              rows={4}
              value={userNote}
              onChange={(e) => setUserNote(e.currentTarget.value)}
              placeholder="可选：补充背景或批注（支持 Markdown）…"
              className="w-full resize-none border-0 bg-transparent text-[13px] leading-[1.65] outline-none select-text"
              style={{ color: "var(--text-secondary)" }}
            />
          </div>
        </div>

        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-3"
          style={{ borderTop: "1px solid var(--border-hairline)" }}
        >
          <span className="text-[11px]" style={{ color: "var(--text-faint)" }}>
            Ctrl+Enter 保存至「草稿」
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={onCancel}
              className="qb-btn-paper inline-flex h-[32px] cursor-pointer items-center justify-center rounded-[8px] px-3 text-[12px] font-medium"
            >
              取消
            </button>
            <button
              type="button"
              data-compose-draft-submit="true"
              disabled={saving || !rawInput.trim()}
              onClick={() => void submit()}
              className="qb-btn-primary inline-flex h-[32px] cursor-pointer items-center justify-center rounded-[8px] px-3.5 text-[12px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
            >
              {saving ? "保存中…" : "保存草稿"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function TrashDetailModal({
  record,
  availableTags,
  busy,
  canPrev,
  canNext,
  onPrev,
  onNext,
  onClose,
  onRestore,
  onPermanentlyDelete,
  onSaveBeaconText,
  onOpenAnchor,
}: {
  record: BeaconRecordItem;
  availableTags: TagStat[];
  busy: boolean;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onRestore: () => Promise<void>;
  onPermanentlyDelete: () => Promise<void>;
  onSaveBeaconText: (id: number, text: string) => Promise<void>;
  onOpenAnchor: (target: string) => Promise<void>;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const remainingDays = getTrashRemainingDays(record.trashedAt);

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [record.id]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (document.querySelector('[role="dialog"][aria-label="现场截图原图预览"]')) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        if (canPrev) {
          e.preventDefault();
          onPrev();
        }
      } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        if (canNext) {
          e.preventDefault();
          onNext();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [canNext, canPrev, onClose, onNext, onPrev]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="废纸篓记录详情"
      data-trash-detail-modal="true"
      onClick={onClose}
      className="qb-modal-fade fixed inset-0 z-30 flex items-center justify-center p-5"
      style={{ backgroundColor: "var(--modal-backdrop)" }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="qb-drawer-detail-sheet flex h-[min(86vh,660px)] w-full max-w-[640px] flex-col overflow-hidden rounded-[14px]"
      >
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-3"
          style={{ borderBottom: "1px solid var(--border-hairline)" }}
        >
          <div className="flex min-w-0 items-center gap-2 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
            <Trash2 size={12.5} className="shrink-0" />
            <span>废纸篓只读回看</span>
            <span aria-hidden="true" style={{ opacity: 0.45 }}>
              ·
            </span>
            <span
              className="qb-mono shrink-0"
              style={remainingDays <= 3 ? { color: "var(--accent-beacon)" } : undefined}
            >
              剩 {remainingDays} 天自动清除
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {(canPrev || canNext) && (
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  aria-label="上一条废稿"
                  title="上一条 (←)"
                  disabled={!canPrev}
                  onClick={onPrev}
                  className="qb-icon-btn h-6 w-6 disabled:opacity-35"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <ChevronLeft size={13.5} />
                </button>
                <button
                  type="button"
                  aria-label="下一条废稿"
                  title="下一条 (→)"
                  disabled={!canNext}
                  onClick={onNext}
                  className="qb-icon-btn h-6 w-6 disabled:opacity-35"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <ChevronRight size={13.5} />
                </button>
              </div>
            )}

            <button
              type="button"
              aria-label="关闭详情"
              title="关闭 (Esc)"
              onClick={onClose}
              className="qb-icon-btn h-7 w-7"
              style={{ color: "var(--text-muted)" }}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div ref={scrollRef} data-detail-scroll="true" className="h-full overflow-y-auto">
            <div className="mx-auto flex min-h-full w-full max-w-[640px] flex-col px-8 pt-6 pb-5">
              <QuestionDetailContent
                key={record.id}
                recordKey={record.id}
                readOnly
                rawInput={record.rawInput}
                onSaveBeaconText={onSaveBeaconText}
                userNote={record.userNote}
                restoredQuestion={record.restoredQuestion}
                topicTags={record.topicTags}
                availableTags={availableTags}
                contextText={record.contextText}
                imagePath={record.imagePath}
                sourceApp={record.sourceApp}
                sourceTitle={record.sourceTitle}
                sourceAnchor={record.sourceAnchor}
                onOpenAnchor={(anchor) => void onOpenAnchor(anchor)}
              />
            </div>
          </div>
        </div>

        <DetailActionBar
          centered
          left={
            <button
              type="button"
              disabled={busy}
              onClick={() => void onPermanentlyDelete()}
              className="qb-transition -ml-2 inline-flex h-[30px] cursor-pointer items-center rounded-[7px] border-0 bg-transparent px-2 text-[12px] font-medium hover:bg-[var(--status-failed-bg)]"
              style={{ color: "var(--accent-challenge)" }}
            >
              彻底清除
            </button>
          }
          right={
            <button
              type="button"
              disabled={busy}
              onClick={() => void onRestore()}
              className="qb-btn-primary inline-flex h-[32px] cursor-pointer items-center justify-center gap-1.5 rounded-[8px] px-3.5 text-[12px] font-medium"
            >
              <RotateCcw size={13} />
              <span>捡回草稿</span>
            </button>
          }
        />
      </div>
    </div>
  );
}

export function RecordsTabView({
  drawerRecords,
  drawerGroups,
  unfiledSortOrder,
  trashedRecords,
  availableTags,
  loading,
  showLoadingHint,
  needsApiKey,
  escapeTargetName,
  composingDraft,
  onExportRecord,
  onTrashRecord,
  onRestoreFromTrash,
  onPermanentlyDelete,
  onEmptyTrash,
  onRetryRecord,
  onReanalyzeWithHint,
  onSaveBeaconText,
  onSaveUserNote,
  onSaveBeaconTags,
  onMarkRecordViewed,
  onEscapeRecord,
  onCopyMarkdown,
  onQuickCopyCard,
  onOpenAnchor,
  onCreateDrawerGroup,
  onRenameDrawerGroup,
  onDeleteDrawerGroup,
  onMoveBeaconToGroup,
  onMoveBeaconToDraft,
  onReorderDrawerGroups,
  onStartBlankDraft,
  onCancelBlankDraft,
  onCommitBlankDraft,
  onGoSettings,
  onDetailOpenChange,
}: RecordsTabViewProps) {
  const [inTrash, setInTrash] = useState(false);
  const [trashQuery, setTrashQuery] = useState("");
  const [trashDetailId, setTrashDetailId] = useState<number | null>(null);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const [trashBusyId, setTrashBusyId] = useState<number | null>(null);

  const [query, setQuery] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [tagSuggestOpen, setTagSuggestOpen] = useState(false);
  const [showSinglesInSuggest, setShowSinglesInSuggest] = useState(false);
  // 正常态视角："draft" = 上方前场草稿（默认），"unfiled" = 下方抽屉未分组，number = 某分组 id
  const [activeBucket, setActiveBucket] = useState<DrawerBucket>("draft");
  // 搜索态二次聚焦：null = 全部命中，"draft" / "unfiled" / number = 仅该区命中
  const [searchFocusBucket, setSearchFocusBucket] = useState<DrawerBucket | null>(null);
  // 居中详情浮笺当前记录 id
  const [detailRecordId, setDetailRecordId] = useState<number | null>(null);
  const [editingGroupId, setEditingGroupId] = useState<number | null>(null);
  const [settlingBucket, setSettlingBucket] = useState<DrawerBucket | null>(null);
  const [copiedCardId, setCopiedCardId] = useState<number | null>(null);
  const [searchFlashing, setSearchFlashing] = useState(false);

  const [dragPayload, setDragPayload] = useState<DrawerDragPayload | null>(null);
  const [dropTarget, setDropTarget] = useState<DrawerDropTarget | null>(null);
  const [stackDropCardId, setStackDropCardId] = useState<number | null>(null);
  const [isTwoColumn, setIsTwoColumn] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 821px)").matches : true,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const media = window.matchMedia("(min-width: 821px)");
    const onChange = (event: MediaQueryListEvent) => setIsTwoColumn(event.matches);
    setIsTwoColumn(media.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const searchBoxContainerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const trashSearchInputRef = useRef<HTMLInputElement | null>(null);
  const searchFlashTimerRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);

  const triggerSearchFlash = useCallback(() => {
    if (searchFlashTimerRef.current !== null) {
      window.clearTimeout(searchFlashTimerRef.current);
      searchFlashTimerRef.current = null;
    }
    setSearchFlashing(false);
    window.requestAnimationFrame(() => {
      setSearchFlashing(true);
      searchFlashTimerRef.current = window.setTimeout(() => {
        searchFlashTimerRef.current = null;
        setSearchFlashing(false);
      }, 540);
    });
  }, []);

  const triggerGroupSettle = useCallback((bucket: DrawerBucket) => {
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    setSettlingBucket(null);
    window.requestAnimationFrame(() => {
      setSettlingBucket(bucket);
      settleTimerRef.current = window.setTimeout(() => {
        settleTimerRef.current = null;
        setSettlingBucket(null);
      }, 280);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (searchFlashTimerRef.current !== null) {
        window.clearTimeout(searchFlashTimerRef.current);
      }
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
      }
    };
  }, []);

  // 通知父窗口浮笺是否打开，控制 Esc / N 快捷键优先级
  useEffect(() => {
    onDetailOpenChange?.(
      detailRecordId !== null ||
        trashDetailId !== null ||
        editingGroupId !== null ||
        composingDraft ||
        tagSuggestOpen,
    );
    return () => {
      onDetailOpenChange?.(false);
    };
  }, [
    composingDraft,
    detailRecordId,
    editingGroupId,
    onDetailOpenChange,
    tagSuggestOpen,
    trashDetailId,
  ]);

  // 标签筛选浮层：点击外部、按 Esc 或切入废纸篓/详情时自动收起
  useEffect(() => {
    if (!tagSuggestOpen) {
      setShowSinglesInSuggest(false);
      return;
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (
        target instanceof Node &&
        searchBoxContainerRef.current &&
        !searchBoxContainerRef.current.contains(target)
      ) {
        setTagSuggestOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setTagSuggestOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [tagSuggestOpen]);

  useEffect(() => {
    if (inTrash || detailRecordId !== null || composingDraft) {
      setTagSuggestOpen(false);
    }
  }, [composingDraft, detailRecordId, inTrash]);

  // Ctrl+K 快速聚焦搜索框（活跃抽屉与废纸篓均可使用）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const input = inTrash ? trashSearchInputRef.current : searchInputRef.current;
        input?.focus();
        input?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inTrash]);

  const groupMap = useMemo(() => {
    const map = new Map<number, DrawerGroupItem>();
    for (const g of drawerGroups) map.set(g.id, g);
    return map;
  }, [drawerGroups]);

  // 若当前选中的分组被删除，自然回落至抽屉「未分组」
  useEffect(() => {
    if (typeof activeBucket === "number" && !groupMap.has(activeBucket)) {
      setActiveBucket("unfiled");
    }
    if (typeof searchFocusBucket === "number" && !groupMap.has(searchFocusBucket)) {
      setSearchFocusBucket(null);
    }
  }, [activeBucket, groupMap, searchFocusBucket]);

  const resolveRecordBucket = useCallback(
    (rec: BeaconRecordItem): DrawerBucket => {
      if (rec.drawerGroupId !== null && groupMap.has(rec.drawerGroupId)) {
        return rec.drawerGroupId;
      }
      return isDraftStatus(rec.status) ? "draft" : "unfiled";
    },
    [groupMap],
  );

  // 三分归属：前场草稿 / 抽屉未分组（含 14 天沉降） / 抽屉自定义分组
  const { draftRecords, unfiledRecords, recordsByGroupId, unreadDraftCount } = useMemo(() => {
    const drafts: BeaconRecordItem[] = [];
    const unfiled: BeaconRecordItem[] = [];
    const byGroup = new Map<number, BeaconRecordItem[]>();
    let unread = 0;
    for (const rec of drawerRecords) {
      const bucket = resolveRecordBucket(rec);
      if (typeof bucket === "number") {
        const list = byGroup.get(bucket);
        if (list) list.push(rec);
        else byGroup.set(bucket, [rec]);
      } else if (bucket === "draft") {
        drafts.push(rec);
        if (isUnreadDraftRecord(rec)) {
          unread += 1;
        }
      } else {
        unfiled.push(rec);
      }
    }
    return {
      draftRecords: drafts,
      unfiledRecords: unfiled,
      recordsByGroupId: byGroup,
      unreadDraftCount: unread,
    };
  }, [drawerRecords, resolveRecordBucket]);

  const isHashPrefixSearch = useMemo(
    () => tagSuggestOpen && /^[#＃]/.test(query.trim()),
    [query, tagSuggestOpen],
  );
  const hashFilterKeyword = useMemo(
    () => (isHashPrefixSearch ? query.trim().replace(/^[#＃]+/, "").trim().toLowerCase() : ""),
    [isHashPrefixSearch, query],
  );
  const { frequentSuggestions, singleSuggestions } = useMemo(() => {
    const frequent: TagStat[] = [];
    const single: TagStat[] = [];
    for (const item of availableTags) {
      if (hashFilterKeyword && !item.tag.toLowerCase().includes(hashFilterKeyword)) {
        continue;
      }
      if (item.count >= 2) frequent.push(item);
      else single.push(item);
    }
    return { frequentSuggestions: frequent, singleSuggestions: single };
  }, [availableTags, hashFilterKeyword]);

  const effectiveQuery = isHashPrefixSearch ? "" : query.trim();
  const searchTokens = useMemo(() => tokenizeSearchQuery(effectiveQuery), [effectiveQuery]);
  const hasActiveFilter = !inTrash && Boolean(effectiveQuery || selectedTags.length > 0);

  // 搜索清空时退出二次聚焦
  useEffect(() => {
    if (!hasActiveFilter && searchFocusBucket !== null) {
      setSearchFocusBucket(null);
    }
  }, [hasActiveFilter, searchFocusBucket]);

  const allSearchMatches = useMemo(() => {
    if (!hasActiveFilter) return [];
    return drawerRecords.filter((rec) => matchesSearchFilter(rec, effectiveQuery, selectedTags));
  }, [drawerRecords, effectiveQuery, hasActiveFilter, selectedTags]);

  const { searchHitCountByGroup, searchDraftHitCount, searchUnfiledHitCount } = useMemo(() => {
    const byGroup = new Map<number, number>();
    let draftCount = 0;
    let unfiledCount = 0;
    for (const rec of allSearchMatches) {
      const bucket = resolveRecordBucket(rec);
      if (typeof bucket === "number") {
        byGroup.set(bucket, (byGroup.get(bucket) ?? 0) + 1);
      } else if (bucket === "draft") {
        draftCount += 1;
      } else {
        unfiledCount += 1;
      }
    }
    return {
      searchHitCountByGroup: byGroup,
      searchDraftHitCount: draftCount,
      searchUnfiledHitCount: unfiledCount,
    };
  }, [allSearchMatches, resolveRecordBucket]);

  const visibleRecords = useMemo(() => {
    if (hasActiveFilter) {
      if (searchFocusBucket === "draft") {
        return allSearchMatches.filter((rec) => resolveRecordBucket(rec) === "draft");
      }
      if (searchFocusBucket === "unfiled") {
        return allSearchMatches.filter((rec) => resolveRecordBucket(rec) === "unfiled");
      }
      if (typeof searchFocusBucket === "number") {
        return allSearchMatches.filter((rec) => rec.drawerGroupId === searchFocusBucket);
      }
      return allSearchMatches;
    }
    if (activeBucket === "draft") return draftRecords;
    if (activeBucket === "unfiled") return unfiledRecords;
    return recordsByGroupId.get(activeBucket) ?? [];
  }, [
    activeBucket,
    allSearchMatches,
    draftRecords,
    hasActiveFilter,
    recordsByGroupId,
    resolveRecordBucket,
    searchFocusBucket,
    unfiledRecords,
  ]);

  const openDetailRecord = useCallback(
    (rec: BeaconRecordItem) => {
      setDetailRecordId(rec.id);
      if (isUnreadDraftRecord(rec)) {
        onMarkRecordViewed(rec.id);
      }
    },
    [onMarkRecordViewed],
  );

  const detailRecord = useMemo(() => {
    if (detailRecordId === null) return null;
    return drawerRecords.find((r) => r.id === detailRecordId) ?? null;
  }, [detailRecordId, drawerRecords]);

  // 如果打开详情的记录已被移出抽屉或删除，自动关闭浮笺
  useEffect(() => {
    if (detailRecordId !== null && !detailRecord) {
      setDetailRecordId(null);
    }
  }, [detailRecord, detailRecordId]);

  const detailIndexInVisible = useMemo(() => {
    if (!detailRecord) return -1;
    return visibleRecords.findIndex((r) => r.id === detailRecord.id);
  }, [detailRecord, visibleRecords]);

  const toggleSelectedTag = useCallback(
    (tag: string) => {
      const normalized = tag.trim();
      if (!normalized) return;
      const lower = normalized.toLowerCase();
      setSearchFocusBucket(null);
      if (selectedTags.some((item) => item.toLowerCase() === lower)) {
        setSelectedTags((prev) => prev.filter((t) => t.toLowerCase() !== lower));
      } else {
        setSelectedTags((prev) => [...prev, normalized]);
        triggerSearchFlash();
      }
    },
    [selectedTags, triggerSearchFlash],
  );

  const handleQuickCopy = async (rec: BeaconRecordItem) => {
    await onQuickCopyCard(formatCardQuickCopy(rec));
    setCopiedCardId(rec.id);
    window.setTimeout(() => {
      setCopiedCardId((prev) => (prev === rec.id ? null : prev));
    }, 1500);
  };

  const handleCreateGroupAction = useCallback(
    async (beaconIds: number[] = []) => {
      const palette = getNextDrawerPalette(drawerGroups);
      const created = await onCreateDrawerGroup("新建分组", palette, beaconIds);
      if (!created) return;
      setInTrash(false);
      setConfirmEmptyTrash(false);
      setTrashDetailId(null);
      if (!hasActiveFilter) {
        setActiveBucket(created.id);
      }
      setEditingGroupId(created.id);
      triggerGroupSettle(created.id);
    },
    [drawerGroups, hasActiveFilter, onCreateDrawerGroup, triggerGroupSettle],
  );

  const handleMoveToGroupWithSettle = useCallback(
    async (beaconId: number, groupId: number | null) => {
      await onMoveBeaconToGroup(beaconId, groupId);
      triggerGroupSettle(groupId === null ? "unfiled" : groupId);
    },
    [onMoveBeaconToGroup, triggerGroupSettle],
  );

  const handleMoveToDraftWithSettle = useCallback(
    async (beaconId: number) => {
      await onMoveBeaconToDraft(beaconId);
      triggerGroupSettle("draft");
    },
    [onMoveBeaconToDraft, triggerGroupSettle],
  );

  const orderedDrawerBuckets = useMemo<("unfiled" | number)[]>(() => {
    if (unfiledSortOrder === null) {
      return ["unfiled", ...drawerGroups.map((g) => g.id)];
    }
    const entries: { bucket: "unfiled" | number; order: number; rank: number }[] = [
      { bucket: "unfiled", order: unfiledSortOrder, rank: 0 },
      ...drawerGroups.map((g, idx) => ({
        bucket: g.id as "unfiled" | number,
        order: g.sortOrder,
        rank: idx + 1,
      })),
    ];
    entries.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.rank - b.rank));
    return entries.map((e) => e.bucket);
  }, [drawerGroups, unfiledSortOrder]);

  const handleReorderBucketsAction = useCallback(
    async (
      sourceBucket: "unfiled" | number,
      targetBucket: "unfiled" | number,
      position: "before" | "after",
    ) => {
      if (sourceBucket === targetBucket) return;
      if (
        !orderedDrawerBuckets.includes(sourceBucket) ||
        !orderedDrawerBuckets.includes(targetBucket)
      ) {
        return;
      }
      const remaining = orderedDrawerBuckets.filter((b) => b !== sourceBucket);
      const targetIndex = remaining.indexOf(targetBucket);
      if (targetIndex === -1) return;
      const insertIndex = position === "before" ? targetIndex : targetIndex + 1;
      remaining.splice(insertIndex, 0, sourceBucket);
      if (remaining.every((b, idx) => b === orderedDrawerBuckets[idx])) return;
      const serialized = remaining.map((b) => (b === "unfiled" ? null : b));
      await onReorderDrawerGroups(serialized);
    },
    [onReorderDrawerGroups, orderedDrawerBuckets],
  );

  const handleDeleteGroupAction = useCallback(
    async (groupId: number) => {
      const target = groupMap.get(groupId);
      if (!target) return;
      await onDeleteDrawerGroup(groupId, target.name);
      if (activeBucket === groupId) {
        setActiveBucket("unfiled");
      }
      if (searchFocusBucket === groupId) {
        setSearchFocusBucket(null);
      }
    },
    [activeBucket, groupMap, onDeleteDrawerGroup, searchFocusBucket],
  );

  const clearDragState = useCallback(() => {
    setDragPayload(null);
    setDropTarget(null);
    setStackDropCardId(null);
  }, []);

  // 废纸篓搜索过滤与居中只读浮笺（保留完整 30 天软删能力）
  const effectiveTrashQuery = trashQuery.trim();
  const trashSearchTokens = useMemo(
    () => tokenizeSearchQuery(effectiveTrashQuery),
    [effectiveTrashQuery],
  );

  const visibleTrashedRecords = useMemo(() => {
    if (!effectiveTrashQuery) return trashedRecords;
    return trashedRecords.filter((rec) => matchesSearchFilter(rec, effectiveTrashQuery, []));
  }, [effectiveTrashQuery, trashedRecords]);

  const trashDetailRecord = useMemo(() => {
    if (trashDetailId === null) return null;
    return trashedRecords.find((r) => r.id === trashDetailId) ?? null;
  }, [trashDetailId, trashedRecords]);

  useEffect(() => {
    if (trashDetailId !== null && !trashDetailRecord) {
      setTrashDetailId(null);
    }
  }, [trashDetailId, trashDetailRecord]);

  const trashDetailIndexInVisible = useMemo(() => {
    if (!trashDetailRecord) return -1;
    return visibleTrashedRecords.findIndex((r) => r.id === trashDetailRecord.id);
  }, [trashDetailRecord, visibleTrashedRecords]);

  useEffect(() => {
    if (!inTrash) {
      setConfirmEmptyTrash(false);
      setTrashDetailId(null);
    }
  }, [inTrash]);

  const runTrashAction = async (id: number, fn: () => Promise<void>) => {
    if (trashBusyId !== null) return;
    setTrashBusyId(id);
    try {
      await fn();
    } finally {
      setTrashBusyId(null);
    }
  };

  if (
    loading &&
    drawerRecords.length === 0 &&
    drawerGroups.length === 0 &&
    trashedRecords.length === 0
  ) {
    if (!showLoadingHint) {
      return <div className="h-full" />;
    }
    return (
      <div
        className="flex h-full items-center justify-center text-[13px]"
        style={{ color: "var(--text-muted)" }}
      >
        正在拉开抽屉...
      </div>
    );
  }

  // 抽屉完全为空（无记录且无分组，且未在废纸篓视图）：延续既有引导，底部 100% 留白，废纸篓入口置于右上角
  if (!inTrash && drawerRecords.length === 0 && drawerGroups.length === 0) {
    const isCompletelyEmpty = trashedRecords.length === 0;
    return (
      <div className="qb-drawer-dot-grid qb-drawer-empty-state relative flex h-full flex-col items-center justify-center px-8 text-center">
        {trashedRecords.length > 0 && (
          <div className="absolute top-3.5 right-4">
            <button
              type="button"
              data-drawer-trash-btn="true"
              onClick={() => setInTrash(true)}
              className="qb-transition inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border-0 bg-transparent px-2.5 py-1.5 text-[12px] hover:bg-[var(--bg-subtle)]"
              style={{ color: "var(--text-muted)" }}
            >
              <Trash2 size={13} />
              <span>废纸篓</span>
              <span className="qb-mono text-[11px] opacity-80">{trashedRecords.length}</span>
            </button>
          </div>
        )}

        <div
          className="mb-4 flex h-12 w-12 items-center justify-center rounded-full"
          style={{ backgroundColor: "var(--bg-subtle)", color: "var(--text-muted)" }}
        >
          <Inbox size={20} />
        </div>
        <h3 className="m-0 text-[16px] font-semibold" style={{ color: "var(--text-primary)" }}>
          {isCompletelyEmpty ? "暂无记录" : "草稿还是空的"}
        </h3>
        <p
          className="mt-2 mb-5 max-w-[380px] text-[13px] leading-[1.6]"
          style={{ color: "var(--text-secondary)" }}
        >
          双击右 Alt 打开记录框，或直接写一条新草稿
        </p>
        <button
          type="button"
          data-compose-draft-btn="true"
          onClick={onStartBlankDraft}
          className="qb-btn-primary inline-flex h-[36px] cursor-pointer items-center gap-1.5 rounded-[8px] px-4 text-[13px] font-medium"
        >
          <Sparkles size={14} />
          <span>{isCompletelyEmpty ? "写第一条草稿" : "写一条草稿"}</span>
        </button>

        {composingDraft && (
          <ComposeDraftModal
            onCancel={onCancelBlankDraft}
            onCommit={async (raw, note) => {
              await onCommitBlankDraft(raw, note);
              setActiveBucket("draft");
            }}
          />
        )}
      </div>
    );
  }

  const activeGroup =
    typeof activeBucket === "number" ? groupMap.get(activeBucket) ?? null : null;
  const focusedSearchGroup =
    typeof searchFocusBucket === "number" ? groupMap.get(searchFocusBucket) ?? null : null;

  return (
    <div
      data-drawer-workbench="true"
      className="qb-drawer-dot-grid relative flex h-full overflow-hidden"
    >
      {/* 左主翼：活跃双列纸卡流 或 同台废纸篓双列褪色纸卡流 */}
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {inTrash ? (
          <div
            data-drawer-trash-view="true"
            className={`qb-scroll flex-1 overflow-y-auto px-6 pt-4 ${
              visibleTrashedRecords.length === 0 ? "pb-0" : "pb-8"
            }`}
          >
            <div className="flex min-h-full flex-col">
            {/* 顶栏与草稿页同高 38px：废纸篓搜索框 + 克制清空纸篓 */}
            <div className="mb-4 flex shrink-0 items-center gap-2">
              <div
                className="qb-search-box flex min-h-[38px] min-w-0 flex-1 items-center gap-1.5 rounded-[9px] px-3 py-1.5"
                style={{ backgroundColor: "var(--bg-elevated)" }}
              >
                <Search size={14} className="shrink-0" style={{ color: "var(--text-muted)" }} />
                <input
                  ref={trashSearchInputRef}
                  type="text"
                  aria-label="搜索废纸篓记录"
                  value={trashQuery}
                  onChange={(e) => setTrashQuery(e.target.value)}
                  placeholder="搜索废纸篓中的记录…"
                  className="min-w-[80px] flex-1 border-0 bg-transparent text-[13px] outline-none select-text"
                  style={{ color: "var(--text-primary)" }}
                />
                {trashQuery.length > 0 && (
                  <button
                    type="button"
                    aria-label="清空废纸篓搜索"
                    title="清空搜索"
                    onClick={() => {
                      setTrashQuery("");
                      trashSearchInputRef.current?.focus();
                    }}
                    className="qb-transition inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent hover:bg-[var(--bg-subtle)]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              {trashedRecords.length > 0 &&
                (confirmEmptyTrash ? (
                  <div
                    className="inline-flex h-[38px] shrink-0 items-center gap-1.5 rounded-[9px] px-2.5"
                    style={{
                      backgroundColor: "var(--status-failed-bg)",
                      border: "1px solid var(--status-failed-border)",
                    }}
                  >
                    <button
                      type="button"
                      disabled={trashBusyId !== null}
                      onClick={() =>
                        void runTrashAction(-1, async () => {
                          await onEmptyTrash();
                          setConfirmEmptyTrash(false);
                        })
                      }
                      className="qb-transition cursor-pointer rounded-[6px] border-0 px-2 py-1 text-[11.5px] font-medium"
                      style={{ backgroundColor: "var(--accent-challenge)", color: "#ffffff" }}
                    >
                      确认清空
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmEmptyTrash(false)}
                      className="cursor-pointer border-0 bg-transparent px-1.5 py-1 text-[11.5px]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmEmptyTrash(true)}
                    className="qb-btn-secondary inline-flex h-[38px] shrink-0 cursor-pointer items-center rounded-[9px] px-3 text-[12px] font-medium"
                  >
                    清空纸篓
                  </button>
                ))}
            </div>

            {/* 废纸篓视角标题行（中性克制，零报错红条） */}
            <div className="mb-3 flex shrink-0 items-center justify-between gap-3">
              <div className="flex min-w-0 items-baseline gap-2">
                <Trash2
                  size={13.5}
                  className="shrink-0 self-center"
                  style={{ color: "var(--text-muted)" }}
                />
                <span
                  className="text-[13px] leading-[18px] font-semibold"
                  style={{ color: "var(--text-primary)" }}
                >
                  废纸篓
                </span>
                <span
                  className="qb-mono text-[12px] leading-[18px]"
                  style={{ color: "var(--text-muted)" }}
                >
                  {visibleTrashedRecords.length}
                </span>
              </div>
              <span
                className="shrink-0 text-[11px] leading-[18px]"
                style={{ color: "var(--text-faint)" }}
              >
                30 天后静默清除 · 悬停一键捡回
              </span>
            </div>

            {/* 废纸篓空态 或 双列褪色虚线纸卡 */}
            {visibleTrashedRecords.length === 0 ? (
              <div
                data-trash-empty-state="true"
                className="qb-drawer-empty-state flex flex-1 flex-col items-center justify-center rounded-[10px] px-6 text-center"
              >
                <div
                  className="mb-3 flex h-11 w-11 items-center justify-center rounded-full"
                  style={{ backgroundColor: "var(--bg-subtle)", color: "var(--text-muted)" }}
                >
                  <Trash2 size={18} />
                </div>
                <div className="text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {effectiveTrashQuery ? "没有匹配的废稿" : "废纸篓为空"}
                </div>
                <p
                  className="mt-1.5 max-w-[320px] text-[12px] leading-[1.6]"
                  style={{ color: "var(--text-muted)" }}
                >
                  {effectiveTrashQuery
                    ? "换个关键词试试，或清空搜索条件。"
                    : "移入的记录保留 30 天，到期后静默清除，期间随时可捡回。"}
                </p>
              </div>
            ) : (
              (() => {
                const renderTrashCard = (rec: BeaconRecordItem) => {
                  const recGroup =
                    rec.drawerGroupId !== null ? groupMap.get(rec.drawerGroupId) ?? null : null;
                  const primaryTitle = getPrimaryQuestionTitle(
                    rec.rawInput,
                    rec.restoredQuestion,
                    rec.contextText,
                    Boolean(rec.imagePath),
                  );
                  const listSource = formatListSourceName(rec.sourceTitle, rec.sourceApp);
                  const fullSource = formatSourceName(rec.sourceTitle, rec.sourceApp);
                  const hasImage = Boolean(rec.imagePath);
                  const cleanedContext = rec.contextText?.replace(/\s+/g, " ").trim() ?? "";
                  const contextSnippet =
                    trashSearchTokens.length > 0
                      ? findContextSnippet(rec.contextText, trashSearchTokens)
                      : null;
                  const distinctContext =
                    cleanedContext &&
                    cleanedContext !== primaryTitle &&
                    !primaryTitle.startsWith(cleanedContext.slice(0, 48))
                      ? cleanedContext
                      : "";
                  const displayContext = contextSnippet ?? distinctContext;
                  const notePreview = formatNoteCardPreview(rec.userNote);
                  const remainingDays = getTrashRemainingDays(rec.trashedAt);
                  const busy = trashBusyId === rec.id;

                  return (
                    <div
                      key={rec.id}
                      role="button"
                      tabIndex={0}
                      data-trash-card-id={rec.id}
                      onClick={() => setTrashDetailId(rec.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setTrashDetailId(rec.id);
                        }
                      }}
                      className="qb-drawer-trash-card"
                    >
                      <div
                        className="line-clamp-3 text-[13.5px] font-medium leading-[1.56] tracking-[-0.005em]"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {trashSearchTokens.length > 0
                          ? renderHighlightedText(primaryTitle, trashSearchTokens)
                          : primaryTitle}
                      </div>

                      {(hasImage || displayContext) &&
                        (hasImage && displayContext ? (
                          <div className="relative flex items-center gap-2.5 pl-2.5">
                            <span aria-hidden="true" className="qb-drawer-whisper-spine" />
                            <div
                              className="line-clamp-2 min-w-0 flex-1 text-[11.5px] leading-[1.5]"
                              style={{ color: "var(--text-muted)" }}
                            >
                              {trashSearchTokens.length > 0
                                ? renderHighlightedText(displayContext, trashSearchTokens)
                                : displayContext}
                            </div>
                            <DrawerCardThumb
                              beaconId={rec.id}
                              imagePath={rec.imagePath!}
                              width={60}
                              height={38}
                            />
                          </div>
                        ) : hasImage ? (
                          <div className="relative flex items-center gap-2.5 pl-2.5">
                            <span aria-hidden="true" className="qb-drawer-whisper-spine" />
                            <DrawerCardThumb
                              beaconId={rec.id}
                              imagePath={rec.imagePath!}
                              width={64}
                              height={40}
                            />
                            <div
                              className="min-w-0 flex-1 text-[11px] leading-[1.45]"
                              style={{ color: "var(--text-muted)" }}
                            >
                              <div className="truncate" title={fullSource}>
                                {listSource ?? "画面现场"}
                              </div>
                              <div className="text-[10.5px]" style={{ color: "var(--text-faint)" }}>
                                截图现场
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div
                            className="relative pl-2.5 text-[11.5px] leading-[1.5]"
                            style={{ color: "var(--text-muted)" }}
                          >
                            <span aria-hidden="true" className="qb-drawer-whisper-spine" />
                            <div className="line-clamp-2">
                              {trashSearchTokens.length > 0
                                ? renderHighlightedText(displayContext, trashSearchTokens)
                                : displayContext}
                            </div>
                          </div>
                        ))}

                      {notePreview && (
                        <div
                          className="flex items-start gap-1.5 text-[11.5px] leading-[1.5]"
                          style={{ color: "var(--text-muted)" }}
                        >
                          <PenLine
                            size={10.5}
                            className="mt-[3px] shrink-0"
                            style={{ color: "var(--text-faint)" }}
                          />
                          <div className="line-clamp-2 min-w-0 flex-1">
                            {trashSearchTokens.length > 0
                              ? renderHighlightedText(notePreview, trashSearchTokens)
                              : notePreview}
                          </div>
                        </div>
                      )}

                      <div
                        className="mt-auto flex min-h-[24px] items-center justify-between gap-2 pt-0.5 text-[11px]"
                        style={{ color: "var(--text-faint)" }}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          {recGroup && (
                            <>
                              <span
                                className="inline-flex max-w-[100px] shrink-0 items-center gap-1"
                                style={{ color: "var(--text-muted)" }}
                              >
                                <span
                                  aria-hidden="true"
                                  className="h-[5px] w-[5px] shrink-0 rounded-full"
                                  style={{ backgroundColor: `var(--drawer-${recGroup.palette}-ac)` }}
                                />
                                <span className="truncate">{recGroup.name}</span>
                              </span>
                              <span aria-hidden="true" style={{ opacity: 0.45 }}>
                                ·
                              </span>
                            </>
                          )}
                          {!hasImage && listSource && (
                            <>
                              <span
                                className="max-w-[110px] truncate"
                                title={fullSource}
                                style={{ color: "var(--text-muted)", opacity: 0.85 }}
                              >
                                {listSource}
                              </span>
                              <span aria-hidden="true" style={{ opacity: 0.45 }}>
                                ·
                              </span>
                            </>
                          )}
                          <span
                            className="qb-mono shrink-0 text-[10.5px]"
                            style={
                              remainingDays <= 3
                                ? { color: "var(--accent-beacon)", fontWeight: 500 }
                                : undefined
                            }
                          >
                            剩 {remainingDays} 天
                          </span>
                        </div>

                        <div
                          className="qb-drawer-trash-card-actions flex shrink-0 items-center gap-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            disabled={busy}
                            data-trash-restore-btn={rec.id}
                            aria-label="捡回草稿"
                            title="捡回草稿"
                            onClick={() =>
                              void runTrashAction(rec.id, () => onRestoreFromTrash(rec.id))
                            }
                            className="qb-transition inline-flex h-[24px] cursor-pointer items-center gap-1 rounded-[6px] border-0 px-2 text-[11px] font-medium hover:opacity-85"
                            style={{
                              backgroundColor: "var(--bg-subtle)",
                              color: "var(--text-primary)",
                            }}
                          >
                            <RotateCcw size={11} />
                            <span>捡回</span>
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            data-trash-purge-btn={rec.id}
                            aria-label="彻底清除"
                            title="彻底清除"
                            onClick={() =>
                              void runTrashAction(rec.id, () => onPermanentlyDelete(rec.id))
                            }
                            className="qb-transition inline-flex h-[24px] w-[24px] cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent hover:bg-[var(--status-failed-bg)] hover:text-[var(--accent-challenge)]"
                            style={{ color: "var(--text-muted)" }}
                          >
                            <X size={12} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                };

                if (isTwoColumn) {
                  const leftColumn = visibleTrashedRecords.filter((_, idx) => idx % 2 === 0);
                  const rightColumn = visibleTrashedRecords.filter((_, idx) => idx % 2 === 1);
                  return (
                    <div className="qb-drawer-masonry" data-trash-card-grid="true">
                      <div className="qb-drawer-masonry-col">
                        {leftColumn.map(renderTrashCard)}
                      </div>
                      <div className="qb-drawer-masonry-col">
                        {rightColumn.map(renderTrashCard)}
                      </div>
                    </div>
                  );
                }

                return (
                  <div className="qb-drawer-grid-single" data-trash-card-grid="true">
                    {visibleTrashedRecords.map(renderTrashCard)}
                  </div>
                );
              })()
            )}
            </div>
          </div>
        ) : (
          <div
            className={`qb-scroll flex-1 overflow-y-auto px-6 pt-4 ${
              visibleRecords.length === 0 ? "pb-0" : "pb-8"
            }`}
          >
          <div className="flex min-h-full flex-col">
          {/* 通栏搜索框 + 轻量「+ 写草稿」入口 */}
          <div className="mb-4 flex shrink-0 items-center gap-2">
            <div ref={searchBoxContainerRef} className="relative min-w-0 flex-1">
              <div
                className={`qb-search-box flex min-h-[38px] min-w-0 flex-wrap items-center gap-1.5 rounded-[9px] px-3 py-1.5 ${
                  searchFlashing ? "qb-search-flash" : ""
                }`}
                style={{ backgroundColor: "var(--bg-elevated)" }}
              >
                <Search size={14} className="shrink-0" style={{ color: "var(--text-muted)" }} />

                {selectedTags.map((tag) => (
                  <span
                    key={tag}
                    data-selected-tag={tag}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-[5px] px-1.5 py-[1px] text-[11px] font-medium"
                    style={{
                      backgroundColor: "var(--status-ready-bg)",
                      color: "var(--status-ready-fg)",
                      border: "1px solid var(--status-ready-border)",
                    }}
                  >
                    <span style={{ color: "var(--accent-beacon)" }}>#</span>
                    <span>{tag}</span>
                    <button
                      type="button"
                      aria-label={`取消标签筛选 ${tag}`}
                      title={`取消 #${tag}`}
                      onClick={() => toggleSelectedTag(tag)}
                      className="ml-0.5 inline-flex h-3.5 w-3.5 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 hover:opacity-75"
                      style={{ color: "inherit" }}
                    >
                      <X size={9.5} />
                    </button>
                  </span>
                ))}

                <input
                  ref={searchInputRef}
                  type="text"
                  aria-label="搜索记录或标签"
                  value={query}
                  onChange={(e) => {
                    const nextValue = e.target.value;
                    setQuery(nextValue);
                    if (/^[#＃]/.test(nextValue.trim()) && availableTags.length > 0) {
                      setTagSuggestOpen(true);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Backspace" && query === "" && selectedTags.length > 0) {
                      e.preventDefault();
                      setSelectedTags((prev) => prev.slice(0, -1));
                    } else if (e.key === "Escape" && tagSuggestOpen) {
                      e.preventDefault();
                      e.stopPropagation();
                      setTagSuggestOpen(false);
                    }
                  }}
                  placeholder={
                    selectedTags.length > 0
                      ? "继续输入关键词（支持多词乱序匹配）…"
                      : "搜索想法、摘录、批注或标签…"
                  }
                  className="min-w-[80px] flex-1 border-0 bg-transparent text-[13px] outline-none select-text"
                  style={{ color: "var(--text-primary)" }}
                />

                {(query.length > 0 || selectedTags.length > 0) && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    title="清空搜索与标签筛选"
                    onClick={() => {
                      setQuery("");
                      setSelectedTags([]);
                      setSearchFocusBucket(null);
                      setTagSuggestOpen(false);
                      searchInputRef.current?.focus();
                    }}
                    className="qb-transition inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent hover:bg-[var(--bg-subtle)]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    <X size={12} />
                  </button>
                )}

                {availableTags.length > 0 && (
                  <button
                    type="button"
                    data-tag-filter-trigger="true"
                    aria-label="按标签筛选"
                    aria-expanded={tagSuggestOpen}
                    title="按 # 标签筛选（支持多选叠加，也可输入 # 唤起）"
                    onClick={() => setTagSuggestOpen((v) => !v)}
                    className="qb-transition inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] border-0 p-0 hover:bg-[var(--bg-subtle)]"
                    style={{
                      backgroundColor: tagSuggestOpen ? "var(--bg-subtle)" : "transparent",
                      color:
                        tagSuggestOpen || selectedTags.length > 0
                          ? "var(--accent-beacon)"
                          : "var(--text-muted)",
                    }}
                  >
                    <Hash size={13} />
                  </button>
                )}
              </div>

              {tagSuggestOpen && availableTags.length > 0 && (
                <div
                  data-tag-filter-popover="true"
                  className="qb-tag-popover qb-scroll absolute right-0 left-0 z-30 mt-1.5 max-h-[300px] overflow-y-auto rounded-[10px] p-2.5"
                  role="region"
                  aria-label="标签筛选列表"
                >
                  <div
                    className="mb-2 flex items-center justify-between px-0.5 text-[11px]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    <span>
                      {frequentSuggestions.length > 0
                        ? "高频主题（≥ 2 条 · 支持多选叠加）"
                        : "全部标签（支持多选叠加）"}
                    </span>
                    <button
                      type="button"
                      onClick={() => setTagSuggestOpen(false)}
                      className="cursor-pointer border-0 bg-transparent p-0 text-[11px] hover:opacity-80"
                      style={{ color: "var(--text-muted)" }}
                    >
                      收起
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {(frequentSuggestions.length > 0
                      ? frequentSuggestions
                      : singleSuggestions
                    ).map((item) => {
                      const picked = selectedTags.some(
                        (t) => t.toLowerCase() === item.tag.toLowerCase(),
                      );
                      return (
                        <button
                          key={item.tag}
                          type="button"
                          data-suggest-tag={item.tag}
                          onClick={() => {
                            toggleSelectedTag(item.tag);
                            if (/^[#＃]/.test(query.trim())) setQuery("");
                          }}
                          className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px]"
                          style={{
                            backgroundColor: picked
                              ? "var(--status-ready-bg)"
                              : "var(--bg-subtle)",
                            color: picked
                              ? "var(--status-ready-fg)"
                              : "var(--text-primary)",
                            border: picked
                              ? "1px solid var(--status-ready-border)"
                              : "1px solid var(--border-hairline)",
                            fontWeight: picked ? 500 : 400,
                          }}
                        >
                          <span style={{ color: "var(--accent-beacon)" }}>#</span>
                          <span>{item.tag}</span>
                          <span className="qb-mono text-[10.5px] opacity-65">{item.count}</span>
                        </button>
                      );
                    })}
                    {frequentSuggestions.length === 0 && singleSuggestions.length === 0 && (
                      <span className="px-1 text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                        没有匹配的标签
                      </span>
                    )}
                  </div>

                  {frequentSuggestions.length > 0 && singleSuggestions.length > 0 && (
                    <div
                      className="mt-2.5 pt-2"
                      style={{ borderTop: "1px solid var(--border-hairline)" }}
                    >
                      {!showSinglesInSuggest && !hashFilterKeyword ? (
                        <button
                          type="button"
                          onClick={() => setShowSinglesInSuggest(true)}
                          className="cursor-pointer border-0 bg-transparent p-0 text-[11.5px] hover:opacity-80"
                          style={{ color: "var(--text-muted)" }}
                        >
                          展开其余 {singleSuggestions.length} 个单次标签 ▾
                        </button>
                      ) : (
                        <div className="flex flex-wrap gap-1.5">
                          {singleSuggestions.map((item) => {
                            const picked = selectedTags.some(
                              (t) => t.toLowerCase() === item.tag.toLowerCase(),
                            );
                            return (
                              <button
                                key={item.tag}
                                type="button"
                                data-suggest-tag={item.tag}
                                onClick={() => {
                                  toggleSelectedTag(item.tag);
                                  if (/^[#＃]/.test(query.trim())) setQuery("");
                                }}
                                className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-0.5 text-[11.5px]"
                                style={{
                                  backgroundColor: picked
                                    ? "var(--status-ready-bg)"
                                    : "transparent",
                                  color: picked
                                    ? "var(--status-ready-fg)"
                                    : "var(--text-secondary)",
                                  border: picked
                                    ? "1px solid var(--status-ready-border)"
                                    : "1px solid var(--border-hairline)",
                                }}
                              >
                                <span className="opacity-65">#</span>
                                <span>{item.tag}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              data-compose-draft-btn="true"
              title="写一条草稿 (N)"
              onClick={onStartBlankDraft}
              className="qb-btn-paper inline-flex h-[38px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[9px] px-3 text-[12px] font-medium"
            >
              <Plus size={13} />
              <span>写草稿</span>
            </button>
          </div>

          {/* 视角标题行 */}
          <div className="mb-3 flex shrink-0 items-center justify-between gap-3">
            <div className="flex min-w-0 items-baseline gap-2">
              {hasActiveFilter ? (
                <>
                  <span
                    className="truncate text-[13px] leading-[18px] font-semibold"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {searchFocusBucket === "draft"
                      ? "草稿内命中"
                      : searchFocusBucket === "unfiled"
                        ? "未分组内命中"
                        : focusedSearchGroup
                          ? `「${focusedSearchGroup.name}」内命中`
                          : "全部命中"}
                  </span>
                  <span
                    className="qb-mono text-[12px] leading-[18px]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {visibleRecords.length}
                  </span>
                  {searchFocusBucket !== null && (
                    <button
                      type="button"
                      onClick={() => setSearchFocusBucket(null)}
                      className="qb-transition cursor-pointer self-center rounded-full border-0 px-2 py-0.5 text-[11px] font-medium hover:opacity-85"
                      style={{
                        backgroundColor: "var(--bg-subtle)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      看全部命中（{allSearchMatches.length}）
                    </button>
                  )}
                </>
              ) : activeGroup ? (
                <>
                  <span
                    aria-hidden="true"
                    className="h-[7px] w-[7px] shrink-0 self-center rounded-full"
                    style={{ backgroundColor: `var(--drawer-${activeGroup.palette}-ac)` }}
                  />
                  <span
                    className="truncate text-[13px] leading-[18px] font-semibold"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {activeGroup.name}
                  </span>
                  <span
                    className="qb-mono text-[12px] leading-[18px]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {visibleRecords.length}
                  </span>
                </>
              ) : activeBucket === "unfiled" ? (
                <>
                  <span
                    aria-hidden="true"
                    className="h-[7px] w-[7px] shrink-0 self-center rounded-full"
                    style={{ backgroundColor: "var(--text-muted)" }}
                  />
                  <span
                    className="text-[13px] leading-[18px] font-semibold"
                    style={{ color: "var(--text-primary)" }}
                  >
                    未分组
                  </span>
                  <span
                    className="qb-mono text-[12px] leading-[18px]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {visibleRecords.length}
                  </span>
                </>
              ) : (
                <>
                  <span
                    aria-hidden="true"
                    className="h-[7px] w-[7px] shrink-0 self-center rounded-full"
                    style={{
                      backgroundColor:
                        unreadDraftCount > 0 ? "var(--accent-beacon)" : "var(--text-muted)",
                    }}
                  />
                  <span
                    className="text-[13px] leading-[18px] font-semibold"
                    style={{ color: "var(--text-primary)" }}
                  >
                    草稿
                  </span>
                  <span
                    className="qb-mono text-[12px] leading-[18px]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {visibleRecords.length}
                  </span>
                  {unreadDraftCount > 0 && (
                    <span
                      data-draft-unread-summary="true"
                      className="inline-flex shrink-0 self-center items-center rounded-full px-2 py-[1px] text-[11px] font-medium"
                      style={{
                        backgroundColor: "var(--accent-beacon-bg)",
                        color: "var(--accent-beacon)",
                      }}
                    >
                      {unreadDraftCount} 条未浏览
                    </span>
                  )}
                  <span
                    aria-hidden="true"
                    className="h-[10px] w-[1px] shrink-0 self-center"
                    style={{ backgroundColor: "var(--border-input)" }}
                  />
                  <span
                    className="truncate text-[11.5px] leading-[18px]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    14 天未动自然沉降至抽屉
                  </span>
                </>
              )}
            </div>

            {!hasActiveFilter && (
              <span
                className="shrink-0 text-[11px]"
                style={{ color: "var(--text-faint)" }}
              >
                {activeGroup
                  ? "拖至右侧换组、退回未分组或移回草稿"
                  : visibleRecords.length >= 2
                    ? "叠放建组 / 拖入右侧 →"
                    : visibleRecords.length === 1
                      ? "拖入右侧抽屉 →"
                      : ""}
              </span>
            )}
          </div>

          {/* 卡片网格或空态 */}
          {visibleRecords.length === 0 ? (
            <div
              data-drawer-empty-state="true"
              className="qb-drawer-empty-state flex flex-1 flex-col items-center justify-center rounded-[10px] px-6 text-center"
            >
              <div className="text-[13px] font-medium" style={{ color: "var(--text-secondary)" }}>
                {hasActiveFilter
                  ? "没有匹配的记录"
                  : activeGroup
                    ? `「${activeGroup.name}」里还没有记录`
                    : activeBucket === "unfiled"
                      ? "未分组里还没有记录"
                      : "草稿已整理清空"}
              </div>
              <p
                className="mt-1.5 max-w-[340px] text-[12px] leading-[1.6]"
                style={{ color: "var(--text-muted)" }}
              >
                {hasActiveFilter
                  ? "换个关键词试试，支持空格分隔多词乱序匹配。"
                  : activeGroup
                    ? "从「草稿」「未分组」或其他分组把卡片拖到右侧这个纸叠上即可收入。"
                    : activeBucket === "unfiled"
                      ? "草稿中 14 天未动的记录会自动静默沉降到这里，也可以直接拖卡收入。"
                      : "点击右侧抽屉继续回看，或点上方「+ 写草稿」记下一条。"}
              </p>
            </div>
          ) : (
            <>
              {(() => {
                const renderDrawerCard = (rec: BeaconRecordItem) => {
                  const recBucket = resolveRecordBucket(rec);
                  const recGroup =
                    typeof recBucket === "number" ? groupMap.get(recBucket) ?? null : null;
                  const isUnread = recBucket === "draft" && isUnreadDraftRecord(rec);
                  const primaryTitle = getPrimaryQuestionTitle(
                    rec.rawInput,
                    rec.restoredQuestion,
                    rec.contextText,
                    Boolean(rec.imagePath),
                  );
                  const listSource = formatListSourceName(rec.sourceTitle, rec.sourceApp);
                  const fullSource = formatSourceName(rec.sourceTitle, rec.sourceApp);
                  const hasImage = Boolean(rec.imagePath);
                  const cleanedContext = rec.contextText?.replace(/\s+/g, " ").trim() ?? "";
                  const contextSnippet =
                    hasActiveFilter && searchTokens.length > 0
                      ? findContextSnippet(rec.contextText, searchTokens)
                      : null;
                  const distinctContext =
                    cleanedContext &&
                    cleanedContext !== primaryTitle &&
                    !primaryTitle.startsWith(cleanedContext.slice(0, 48))
                      ? cleanedContext
                      : "";
                  const displayContext = contextSnippet ?? distinctContext;
                  const notePreview = formatNoteCardPreview(rec.userNote);
                  const sourceShownInContext = hasImage && !displayContext && Boolean(listSource);

                  const isDraggingThisCard =
                    dragPayload?.kind === "card" && dragPayload.beaconId === rec.id;
                  const canStackDropOnThisCard =
                    !hasActiveFilter &&
                    (activeBucket === "draft" || activeBucket === "unfiled") &&
                    recBucket === activeBucket &&
                    dragPayload?.kind === "card" &&
                    dragPayload.sourceBucket === activeBucket &&
                    dragPayload.beaconId !== rec.id;
                  const isStackDropActive =
                    canStackDropOnThisCard && stackDropCardId === rec.id;
                  const isCopied = copiedCardId === rec.id;
                  const statusInlineHint =
                    rec.status === "queued" || rec.status === "processing"
                      ? "整理中"
                      : rec.status === "failed"
                        ? "整理失败"
                        : recBucket === "unfiled" && rec.status === "expired"
                          ? "自然沉降"
                          : null;

                  return (
                    <div
                      key={rec.id}
                      role="button"
                      tabIndex={0}
                      data-drawer-card-id={rec.id}
                      data-palette={recGroup?.palette}
                      data-unread={isUnread ? "true" : undefined}
                      data-dragging={isDraggingThisCard ? "true" : undefined}
                      data-stack-drop={isStackDropActive ? "true" : undefined}
                      data-copied={isCopied ? "true" : undefined}
                      draggable
                      onClick={() => openDetailRecord(rec)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openDetailRecord(rec);
                        }
                      }}
                      onDragStart={(e) => {
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", `card:${rec.id}`);
                        setDragPayload({
                          kind: "card",
                          beaconId: rec.id,
                          sourceBucket: recBucket,
                        });
                      }}
                      onDragEnd={clearDragState}
                      onDragOver={(e) => {
                        if (!canStackDropOnThisCard) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                        if (stackDropCardId !== rec.id) {
                          setStackDropCardId(rec.id);
                        }
                      }}
                      onDragLeave={(e) => {
                        if (
                          stackDropCardId === rec.id &&
                          !e.currentTarget.contains(e.relatedTarget as Node | null)
                        ) {
                          setStackDropCardId(null);
                        }
                      }}
                      onDrop={(e) => {
                        if (!canStackDropOnThisCard || dragPayload?.kind !== "card") return;
                        e.preventDefault();
                        const draggedId = dragPayload.beaconId;
                        clearDragState();
                        void handleCreateGroupAction([draggedId, rec.id]);
                      }}
                      className="qb-drawer-card"
                    >
                      {/* 搜索态轻标所属区/分组（常态隐藏，让原话成为第一视觉落点） */}
                      {hasActiveFilter && (
                        <div className="flex items-center gap-1.5 text-[11px]">
                          {recGroup ? (
                            <span className="inline-flex min-w-0 items-center gap-1 font-medium">
                              <span
                                aria-hidden="true"
                                className="h-[5.5px] w-[5.5px] shrink-0 rounded-full"
                                style={{
                                  backgroundColor: `var(--drawer-${recGroup.palette}-ac)`,
                                }}
                              />
                              <span
                                className="truncate"
                                style={{ color: `var(--drawer-${recGroup.palette}-ac)` }}
                              >
                                {recGroup.name}
                              </span>
                            </span>
                          ) : recBucket === "draft" ? (
                            <span
                              className="inline-flex shrink-0 items-center gap-1"
                              style={{ color: "var(--accent-beacon)" }}
                            >
                              <span
                                aria-hidden="true"
                                className="h-[5.5px] w-[5.5px] shrink-0 rounded-full"
                                style={{ backgroundColor: "var(--accent-beacon)" }}
                              />
                              <span>草稿</span>
                            </span>
                          ) : (
                            <span
                              className="inline-flex shrink-0 items-center gap-1"
                              style={{ color: "var(--text-muted)" }}
                            >
                              <span
                                aria-hidden="true"
                                className="h-[5.5px] w-[5.5px] shrink-0 rounded-full"
                                style={{ backgroundColor: "var(--text-muted)" }}
                              />
                              <span>未分组</span>
                            </span>
                          )}
                        </div>
                      )}

                      {/* 第一层：用户原话（100% 全宽零挤压） */}
                      <div
                        className="line-clamp-3 text-[14px] font-semibold leading-[1.48] tracking-[-0.005em]"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {isStackDropActive
                          ? "松手将这两张合并为新分组"
                          : hasActiveFilter
                            ? renderHighlightedText(primaryTitle, searchTokens)
                            : primaryTitle}
                      </div>

                      {/* 第二层：B2-1 去框轻脊现场（零卡套卡，16:10 柔雾微图） */}
                      {!isStackDropActive && (hasImage || displayContext) && (
                        hasImage && displayContext ? (
                          <div className="relative flex items-center gap-2.5 pl-2.5">
                            <span aria-hidden="true" className="qb-drawer-whisper-spine" />
                            <div
                              className="line-clamp-2 min-w-0 flex-1 text-[11.5px] leading-[1.5]"
                              style={{ color: "var(--text-muted)" }}
                            >
                              {hasActiveFilter
                                ? renderHighlightedText(displayContext, searchTokens)
                                : displayContext}
                            </div>
                            <DrawerCardThumb
                              beaconId={rec.id}
                              imagePath={rec.imagePath!}
                              width={60}
                              height={38}
                            />
                          </div>
                        ) : hasImage ? (
                          <div className="relative flex items-center gap-2.5 pl-2.5">
                            <span aria-hidden="true" className="qb-drawer-whisper-spine" />
                            <DrawerCardThumb
                              beaconId={rec.id}
                              imagePath={rec.imagePath!}
                              width={64}
                              height={40}
                            />
                            <div
                              className="min-w-0 flex-1 text-[11px] leading-[1.45]"
                              style={{ color: "var(--text-muted)" }}
                            >
                              <div className="truncate" title={fullSource}>
                                {listSource ?? "画面现场"}
                              </div>
                              <div className="text-[10.5px]" style={{ color: "var(--text-faint)" }}>
                                截图现场
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div
                            className="relative pl-2.5 text-[11.5px] leading-[1.5]"
                            style={{ color: "var(--text-muted)" }}
                          >
                            <span aria-hidden="true" className="qb-drawer-whisper-spine" />
                            <div className="line-clamp-2">
                              {hasActiveFilter
                                ? renderHighlightedText(displayContext, searchTokens)
                                : displayContext}
                            </div>
                          </div>
                        )
                      )}

                      {/* 第三层：个人批注轻回声（素纸轻墨，与外部现场分层） */}
                      {!isStackDropActive && notePreview && (
                        <div
                          className="flex items-start gap-1.5 text-[11.5px] leading-[1.5]"
                          style={{ color: "var(--text-muted)" }}
                        >
                          <PenLine
                            size={10.5}
                            className="mt-[3px] shrink-0"
                            style={{ color: "var(--text-faint)" }}
                          />
                          <div className="line-clamp-2 min-w-0 flex-1">
                            {hasActiveFilter
                              ? renderHighlightedText(notePreview, searchTokens)
                              : notePreview}
                          </div>
                        </div>
                      )}

                      {/* 第四层：静默底脚 + 右下角轻图标复制钮 */}
                      <div
                        className="mt-auto flex min-h-[22px] items-center justify-between gap-2 pt-0.5 text-[11px]"
                        style={{ color: "var(--text-faint)" }}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          {!sourceShownInContext && listSource && (
                            <>
                              <span
                                className="max-w-[140px] truncate"
                                title={fullSource}
                                style={{ color: "var(--text-muted)", opacity: 0.9 }}
                              >
                                {hasActiveFilter
                                  ? renderHighlightedText(listSource, searchTokens)
                                  : listSource}
                              </span>
                              <span aria-hidden="true" style={{ opacity: 0.45 }}>
                                ·
                              </span>
                            </>
                          )}
                          <span
                            className="qb-mono shrink-0 text-[10.5px]"
                            title={formatShortTime(rec.createdAt)}
                            style={
                              isUnread
                                ? { color: "var(--drawer-unread-time)", fontWeight: 500 }
                                : undefined
                            }
                          >
                            {formatCompactDate(rec.createdAt)}
                          </span>
                          {statusInlineHint && (
                            <>
                              <span aria-hidden="true" style={{ opacity: 0.45 }}>
                                ·
                              </span>
                              <span
                                className="shrink-0 text-[10.5px]"
                                style={{
                                  color:
                                    rec.status === "failed"
                                      ? "var(--accent-challenge)"
                                      : "var(--text-muted)",
                                }}
                              >
                                {statusInlineHint}
                              </span>
                            </>
                          )}
                        </div>

                        <div className="relative flex h-[22px] min-w-[26px] shrink-0 items-center justify-end">
                          <button
                            type="button"
                            data-card-copy-btn={rec.id}
                            data-copied={isCopied ? "true" : undefined}
                            aria-label={isCopied ? "已复制" : "复制原文与选区"}
                            title={isCopied ? "已复制" : "复制原文与选区"}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleQuickCopy(rec);
                            }}
                            className="qb-drawer-card-copy absolute right-0 inline-flex h-[24px] w-[24px] cursor-pointer items-center justify-center rounded-[6px] border-0 p-0"
                          >
                            {isCopied ? <Check size={12.5} /> : <Copy size={12.5} />}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                };

                if (isTwoColumn) {
                  const leftColumn = visibleRecords.filter((_, idx) => idx % 2 === 0);
                  const rightColumn = visibleRecords.filter((_, idx) => idx % 2 === 1);
                  return (
                    <div className="qb-drawer-masonry" data-drawer-card-grid="true">
                      <div className="qb-drawer-masonry-col">
                        {leftColumn.map(renderDrawerCard)}
                      </div>
                      <div className="qb-drawer-masonry-col">
                        {rightColumn.map(renderDrawerCard)}
                      </div>
                    </div>
                  );
                }

                return (
                  <div className="qb-drawer-grid-single" data-drawer-card-grid="true">
                    {visibleRecords.map(renderDrawerCard)}
                  </div>
                );
              })()}
            </>
          )}
          </div>
        </div>
        )}
      </section>

      {/* 右翼：上方前场草稿（A2 微散活页叠）+ 渐隐细金线 + 下方后场抽屉（未分组 + 彩色纸叠）+ 底部通栏废纸篓 */}
      <DrawerGroupRail
        groups={drawerGroups}
        orderedDrawerBuckets={orderedDrawerBuckets}
        draftRecords={draftRecords}
        unfiledRecords={unfiledRecords}
        recordsByGroupId={recordsByGroupId}
        unreadDraftCount={unreadDraftCount}
        activeBucket={activeBucket}
        inTrash={inTrash}
        searchMode={hasActiveFilter}
        searchFocusBucket={searchFocusBucket}
        searchDraftHitCount={searchDraftHitCount}
        searchUnfiledHitCount={searchUnfiledHitCount}
        searchHitCountByGroup={searchHitCountByGroup}
        trashedCount={trashedRecords.length}
        editingGroupId={editingGroupId}
        settlingBucket={settlingBucket}
        dragPayload={dragPayload}
        dropTarget={dropTarget}
        onSelectDraft={() => {
          if (inTrash) {
            setInTrash(false);
            setConfirmEmptyTrash(false);
            setTrashDetailId(null);
            setActiveBucket("draft");
            return;
          }
          if (hasActiveFilter) {
            setSearchFocusBucket((prev) => (prev === "draft" ? null : "draft"));
          } else {
            setActiveBucket("draft");
          }
        }}
        onSelectUnfiled={() => {
          if (inTrash) {
            setInTrash(false);
            setConfirmEmptyTrash(false);
            setTrashDetailId(null);
            setActiveBucket("unfiled");
            return;
          }
          if (hasActiveFilter) {
            setSearchFocusBucket((prev) => (prev === "unfiled" ? null : "unfiled"));
          } else {
            setActiveBucket("unfiled");
          }
        }}
        onSelectGroup={(groupId) => {
          if (inTrash) {
            setInTrash(false);
            setConfirmEmptyTrash(false);
            setTrashDetailId(null);
            setActiveBucket(groupId);
            return;
          }
          if (hasActiveFilter) {
            setSearchFocusBucket((prev) => (prev === groupId ? null : groupId));
          } else {
            setActiveBucket(groupId);
          }
        }}
        onOpenTrash={() => {
          setDetailRecordId(null);
          setEditingGroupId(null);
          setConfirmEmptyTrash(false);
          setInTrash(true);
        }}
        onCreateGroup={handleCreateGroupAction}
        onStartEditGroup={setEditingGroupId}
        onRenameGroup={onRenameDrawerGroup}
        onDeleteGroup={handleDeleteGroupAction}
        onDropCardToDraft={handleMoveToDraftWithSettle}
        onDropCardToUnfiled={(beaconId) => handleMoveToGroupWithSettle(beaconId, null)}
        onDropCardToGroup={(beaconId, groupId) => handleMoveToGroupWithSettle(beaconId, groupId)}
        onDropCardToTrash={onTrashRecord}
        onReorderBuckets={handleReorderBucketsAction}
        onDragDrawerBucketStart={(bucket) => setDragPayload({ kind: "drawer-bucket", bucket })}
        onDragEnd={clearDragState}
        onSetDropTarget={setDropTarget}
      />

      {/* 废纸篓居中暖纸只读详情浮笺 */}
      {inTrash && trashDetailRecord && (
        <TrashDetailModal
          record={trashDetailRecord}
          availableTags={availableTags}
          busy={trashBusyId === trashDetailRecord.id}
          canPrev={trashDetailIndexInVisible > 0}
          canNext={
            trashDetailIndexInVisible >= 0 &&
            trashDetailIndexInVisible < visibleTrashedRecords.length - 1
          }
          onPrev={() => {
            if (trashDetailIndexInVisible > 0) {
              setTrashDetailId(visibleTrashedRecords[trashDetailIndexInVisible - 1].id);
            }
          }}
          onNext={() => {
            if (
              trashDetailIndexInVisible >= 0 &&
              trashDetailIndexInVisible < visibleTrashedRecords.length - 1
            ) {
              setTrashDetailId(visibleTrashedRecords[trashDetailIndexInVisible + 1].id);
            }
          }}
          onClose={() => setTrashDetailId(null)}
          onRestore={() =>
            runTrashAction(trashDetailRecord.id, () => onRestoreFromTrash(trashDetailRecord.id))
          }
          onPermanentlyDelete={() =>
            runTrashAction(trashDetailRecord.id, () => onPermanentlyDelete(trashDetailRecord.id))
          }
          onSaveBeaconText={onSaveBeaconText}
          onOpenAnchor={onOpenAnchor}
        />
      )}

      {/* 居中暖纸详情浮笺（保持底层状态不销毁） */}
      {detailRecord && (
        <DrawerDetailModal
          record={detailRecord}
          availableTags={availableTags}
          activeTags={selectedTags}
          needsApiKey={needsApiKey}
          escapeTargetName={escapeTargetName}
          canPrev={detailIndexInVisible > 0}
          canNext={
            detailIndexInVisible >= 0 && detailIndexInVisible < visibleRecords.length - 1
          }
          onPrev={() => {
            if (detailIndexInVisible > 0) {
              openDetailRecord(visibleRecords[detailIndexInVisible - 1]);
            }
          }}
          onNext={() => {
            if (
              detailIndexInVisible >= 0 &&
              detailIndexInVisible < visibleRecords.length - 1
            ) {
              openDetailRecord(visibleRecords[detailIndexInVisible + 1]);
            }
          }}
          onClose={() => setDetailRecordId(null)}
          onExportRecord={onExportRecord}
          onTrashRecord={onTrashRecord}
          onRetryRecord={onRetryRecord}
          onReanalyzeWithHint={onReanalyzeWithHint}
          onSaveBeaconText={onSaveBeaconText}
          onSaveUserNote={onSaveUserNote}
          onSaveBeaconTags={onSaveBeaconTags}
          onEscapeRecord={onEscapeRecord}
          onCopyMarkdown={onCopyMarkdown}
          onOpenAnchor={onOpenAnchor}
          onClickTag={toggleSelectedTag}
          onGoSettings={onGoSettings}
        />
      )}

      {/* 轻量写草稿浮笺 */}
      {composingDraft && (
        <ComposeDraftModal
          onCancel={onCancelBlankDraft}
          onCommit={async (raw, note) => {
            await onCommitBlankDraft(raw, note);
            setActiveBucket("draft");
          }}
        />
      )}
    </div>
  );
}
