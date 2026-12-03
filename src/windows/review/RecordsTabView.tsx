import {
  Bookmark,
  Check,
  Copy,
  Download,
  FolderOpen,
  Hash,
  Image as ImageIcon,
  Inbox,
  RotateCcw,
  Search,
  Sparkles,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BeaconRecordItem, BeaconStatus } from "../../shared/types";
import {
  computeTagStats,
  formatClockTime,
  formatDateGroupLabel,
  formatListSourceName,
  formatRecordAsMarkdown,
  formatSourceName,
  getDateGroupKey,
  getPrimaryQuestionTitle,
  STATUS_META,
  type TagSaveUndoInfo,
} from "./helpers";
import { AiClueDrawer } from "./AiClueDrawer";
import { ActionIconButton, DetailActionBar, type DetailAiTriggerState } from "./DetailActionBar";
import { QuestionDetailContent } from "./QuestionDetailContent";
import { StatusBadge, StatusDot } from "./StatusBadge";

type FilterKey =
  | "all"
  | "ready"
  | "exported"
  | "archived"
  | "expired"
  | "escalated"
  | "processing"
  | "failed";

interface RecordsTabViewProps {
  records: BeaconRecordItem[];
  loading: boolean;
  showLoadingHint: boolean;
  needsApiKey: boolean;
  escapeTargetName: string;
  onExportRecord: (id: number) => Promise<void>;
  onArchiveRecord: (id: number) => Promise<void>;
  onRestoreToReady: (id: number) => Promise<void>;
  onRetryRecord: (id: number) => Promise<void>;
  onReanalyzeWithHint: (id: number, hint: string) => Promise<void>;
  onSaveBeaconText: (id: number, text: string) => Promise<void>;
  onSaveUserNote: (id: number, note: string) => Promise<void>;
  onSaveBeaconTags: (id: number, tags: string[], undoInfo?: TagSaveUndoInfo) => Promise<void>;
  onDeleteRecord: (id: number) => Promise<void>;
  onEscapeRecord: (id: number) => Promise<void>;
  onCopyMarkdown: (text: string) => Promise<void>;
  onOpenAnchor: (target: string) => Promise<void>;
  onOpenExportDir: () => Promise<void>;
  onTriggerCapture: () => Promise<void>;
  onGoSettings: () => void;
  initialTagSearch?: { tag: string; recordId?: number } | null;
  onConsumeInitialTagSearch?: () => void;
}

function matchesFilter(status: BeaconStatus, filter: FilterKey): boolean {
  if (filter === "all") return true;
  if (filter === "processing") return status === "queued" || status === "processing";
  return status === filter;
}

export function RecordsTabView({
  records,
  loading,
  showLoadingHint,
  needsApiKey,
  escapeTargetName,
  onExportRecord,
  onArchiveRecord,
  onRestoreToReady,
  onRetryRecord,
  onReanalyzeWithHint,
  onSaveBeaconText,
  onSaveUserNote,
  onSaveBeaconTags,
  onDeleteRecord,
  onEscapeRecord,
  onCopyMarkdown,
  onOpenAnchor,
  onOpenExportDir,
  onTriggerCapture,
  onGoSettings,
  initialTagSearch,
  onConsumeInitialTagSearch,
}: RecordsTabViewProps) {
  const [filter, setFilter] = useState<FilterKey>("all");
  const [query, setQuery] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>(() =>
    initialTagSearch?.tag ? [initialTagSearch.tag.trim()].filter(Boolean) : [],
  );
  const [tagSuggestOpen, setTagSuggestOpen] = useState(false);
  const [showSinglesInSuggest, setShowSinglesInSuggest] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(
    () => initialTagSearch?.recordId ?? null,
  );
  const [editedTextId, setEditedTextId] = useState<number | null>(null);
  const [modulesExpanded, setModulesExpanded] = useState(false);
  const [drawerInset, setDrawerInset] = useState(0);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [searchFlashing, setSearchFlashing] = useState(false);
  const searchBoxContainerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);
  const searchFlashTimerRef = useRef<number | null>(null);
  const aiPanelId = useId();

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

  useEffect(() => {
    return () => {
      if (searchFlashTimerRef.current !== null) {
        window.clearTimeout(searchFlashTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!tagSuggestOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      if (
        searchBoxContainerRef.current &&
        !searchBoxContainerRef.current.contains(event.target as Node)
      ) {
        setTagSuggestOpen(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, [tagSuggestOpen]);

  useEffect(() => {
    if (!initialTagSearch) return;
    const cleaned = initialTagSearch.tag.trim();
    setEditedTextId(null);
    setFilter("all");
    setQuery("");
    setSelectedTags(cleaned ? [cleaned] : []);
    setTagSuggestOpen(false);
    if (initialTagSearch.recordId !== undefined) {
      setSelectedId(initialTagSearch.recordId);
    }
    triggerSearchFlash();
    onConsumeInitialTagSearch?.();
  }, [initialTagSearch, onConsumeInitialTagSearch, triggerSearchFlash]);

  const toggleSelectedTag = useCallback(
    (tag: string, resetFilterOnAdd = false) => {
      const normalized = tag.trim();
      if (!normalized) return;
      const lower = normalized.toLowerCase();
      setEditedTextId(null);
      setSelectedTags((prev) => {
        const exists = prev.some((t) => t.toLowerCase() === lower);
        if (exists) {
          return prev.filter((t) => t.toLowerCase() !== lower);
        }
        if (resetFilterOnAdd) {
          setFilter("all");
        }
        triggerSearchFlash();
        return [...prev, normalized];
      });
    },
    [triggerSearchFlash],
  );

  const handleClickTag = useCallback(
    (tag: string) => {
      setTagSuggestOpen(false);
      toggleSelectedTag(tag, true);
    },
    [toggleSelectedTag],
  );

  const tagStats = useMemo(() => computeTagStats(records), [records]);

  const isHashPrefixSearch = useMemo(
    () => tagSuggestOpen && /^[#＃]/.test(query.trim()),
    [query, tagSuggestOpen],
  );

  const hashFilterKeyword = useMemo(
    () => (isHashPrefixSearch ? query.trim().replace(/^[#＃]+/, "").trim().toLowerCase() : ""),
    [isHashPrefixSearch, query],
  );

  const frequentSuggestions = useMemo(
    () =>
      tagStats.frequent.filter(
        (item) => !hashFilterKeyword || item.tag.toLowerCase().includes(hashFilterKeyword),
      ),
    [hashFilterKeyword, tagStats.frequent],
  );

  const singleSuggestions = useMemo(
    () =>
      tagStats.single.filter(
        (item) => !hashFilterKeyword || item.tag.toLowerCase().includes(hashFilterKeyword),
      ),
    [hashFilterKeyword, tagStats.single],
  );

  const matchedByContent = useMemo(() => {
    const q = isHashPrefixSearch ? "" : query.trim().toLowerCase();
    const requiredTags = selectedTags.map((t) => t.trim().toLowerCase()).filter(Boolean);
    return records.filter((rec) => {
      if (requiredTags.length > 0) {
        const recordTagsLower = new Set(rec.topicTags.map((t) => t.trim().toLowerCase()));
        if (!requiredTags.every((t) => recordTagsLower.has(t))) return false;
      }
      if (!q) return true;
      const haystack = [
        rec.rawInput,
        rec.userNote ?? "",
        rec.restoredQuestion ?? "",
        rec.hookSentence ?? "",
        rec.sourceTitle,
        rec.sourceApp,
        rec.topicTags.join(" "),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [isHashPrefixSearch, query, records, selectedTags]);

  const counts = useMemo(() => {
    const c = {
      all: matchedByContent.length,
      ready: 0,
      exported: 0,
      archived: 0,
      expired: 0,
      escalated: 0,
      processing: 0,
      failed: 0,
    };
    for (const r of matchedByContent) {
      if (r.status === "queued" || r.status === "processing") c.processing++;
      else if (r.status === "failed") c.failed++;
      else if (r.status === "ready") c.ready++;
      else if (r.status === "exported") c.exported++;
      else if (r.status === "archived") c.archived++;
      else if (r.status === "expired") c.expired++;
      else if (r.status === "escalated") c.escalated++;
    }
    return c;
  }, [matchedByContent]);

  const filtered = useMemo(
    () => matchedByContent.filter((rec) => matchesFilter(rec.status, filter)),
    [filter, matchedByContent],
  );

  const groupedFiltered = useMemo(() => {
    const groups: { key: string; label: string; items: BeaconRecordItem[] }[] = [];
    for (const rec of filtered) {
      const key = getDateGroupKey(rec.createdAt);
      const last = groups[groups.length - 1];
      if (last && last.key === key) {
        last.items.push(rec);
      } else {
        groups.push({
          key,
          label: formatDateGroupLabel(rec.createdAt),
          items: [rec],
        });
      }
    }
    return groups;
  }, [filtered]);

  const editedSelection = selectedId !== null && selectedId === editedTextId
    ? records.find((record) => record.id === selectedId && matchesFilter(record.status, filter))
    : undefined;

  const selected = editedSelection ?? filtered.find((r) => r.id === selectedId) ?? filtered[0];
  const activeId = selected?.id ?? null;

  useEffect(() => {
    setSelectedId(activeId);
  }, [activeId]);

  useLayoutEffect(() => {
    setConfirmDeleteId(null);
    setModulesExpanded(false);
    if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
  }, [activeId]);

  // 常驻高频状态；“整理中 / 整理失败 / 已自动归档”按需出现，平时为 0 时不制造视觉噪音
  const filterChips = useMemo(() => {
    const base: {
      key: FilterKey;
      label: string;
      count: number;
      status?: BeaconStatus;
      alert?: boolean;
    }[] = [
      { key: "all", label: "全部", count: counts.all },
      { key: "ready", label: "待批阅", count: counts.ready, status: "ready" },
      { key: "exported", label: "已存笔记", count: counts.exported, status: "exported" },
      { key: "archived", label: STATUS_META.archived.label, count: counts.archived, status: "archived" },
      { key: "escalated", label: "已问 AI", count: counts.escalated, status: "escalated" },
    ];
    if (counts.expired > 0 || filter === "expired") {
      base.push({ key: "expired", label: "已自动归档", count: counts.expired, status: "expired" });
    }
    if (counts.processing > 0 || filter === "processing") {
      base.push({ key: "processing", label: "整理中", count: counts.processing, status: "processing" });
    }
    if (counts.failed > 0 || filter === "failed") {
      base.push({ key: "failed", label: "整理失败", count: counts.failed, status: "failed", alert: true });
    }
    return base;
  }, [counts, filter]);

  const runAction = async (id: number, fn: () => Promise<void>) => {
    if (busyId !== null) return;
    setBusyId(id);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  };

  const handleCopy = async (rec: BeaconRecordItem) => {
    await onCopyMarkdown(formatRecordAsMarkdown(rec));
    setCopiedId(rec.id);
    window.setTimeout(() => {
      setCopiedId((prev) => (prev === rec.id ? null : prev));
    }, 1500);
  };

  if (loading && records.length === 0) {
    if (!showLoadingHint) {
      return <div className="h-full" />;
    }
    return (
      <div
        className="flex h-full items-center justify-center text-[13px]"
        style={{ color: "var(--text-muted)" }}
      >
        正在加载历史记录...
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 顶部搜索（方案 B 内联 #tag Token）与精简状态筛选栏 */}
      <div
        className="flex shrink-0 flex-col gap-2.5 px-5 py-3"
        style={{ borderBottom: "1px solid var(--border-hairline)" }}
      >
        <div className="flex items-center gap-2">
          <div ref={searchBoxContainerRef} className="relative min-w-0 flex-1">
            <div
              className={`qb-search-box flex flex-wrap items-center gap-1.5 rounded-[8px] px-3 py-1.5 ${
                searchFlashing ? "qb-search-flash" : ""
              }`}
            >
              <Search size={14} className="shrink-0" style={{ color: "var(--text-muted)" }} />

              {selectedTags.map((tag) => (
                <span
                  key={tag}
                  data-selected-tag={tag}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-[6px] px-1.5 py-[1px] text-[11.5px] font-medium"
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
                    <X size={10} />
                  </button>
                </span>
              ))}

              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => {
                  const nextValue = e.target.value;
                  setEditedTextId(null);
                  setQuery(nextValue);
                  if (/^[#＃]/.test(nextValue.trim()) && tagStats.all.length > 0) {
                    setTagSuggestOpen(true);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Backspace" && query === "" && selectedTags.length > 0) {
                    e.preventDefault();
                    setEditedTextId(null);
                    setSelectedTags((prev) => prev.slice(0, -1));
                  } else if (e.key === "Escape" && tagSuggestOpen) {
                    e.preventDefault();
                    e.stopPropagation();
                    setTagSuggestOpen(false);
                  }
                }}
                placeholder={
                  selectedTags.length > 0
                    ? "继续输入关键词，或按 Backspace 移除标签..."
                    : "搜索记过的问题、想法、批注，或输入 # 选标签..."
                }
                className="min-w-[120px] flex-1 border-0 bg-transparent text-[13px] outline-none select-text"
                style={{ color: "var(--text-primary)" }}
              />

              {(query.length > 0 || selectedTags.length > 0) && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  title="清空搜索与标签筛选"
                  onClick={() => {
                    setEditedTextId(null);
                    setQuery("");
                    setSelectedTags([]);
                    setTagSuggestOpen(false);
                    searchInputRef.current?.focus();
                  }}
                  className="qb-transition inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent hover:bg-[var(--bg-subtle)]"
                  style={{ color: "var(--text-muted)" }}
                >
                  <X size={12} />
                </button>
              )}

              {tagStats.all.length > 0 && (
                <button
                  type="button"
                  aria-label="按标签筛选"
                  aria-expanded={tagSuggestOpen}
                  title="选择 # 标签筛选（支持多选叠加）"
                  onClick={() => setTagSuggestOpen((v) => !v)}
                  className="qb-transition inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-[6px] border-0 px-1.5 py-0.5 text-[11.5px] font-medium hover:opacity-90"
                  style={{
                    backgroundColor: tagSuggestOpen ? "var(--bg-elevated)" : "transparent",
                    color:
                      tagSuggestOpen || selectedTags.length > 0
                        ? "var(--status-ready-fg)"
                        : "var(--text-muted)",
                  }}
                >
                  <Hash size={11} style={{ color: "var(--accent-beacon)" }} />
                  <span>标签</span>
                </button>
              )}
            </div>

            {tagSuggestOpen && tagStats.all.length > 0 && (
              <div
                className="qb-tag-popover absolute right-0 left-0 z-30 mt-1.5 rounded-[10px] p-2.5"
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
            onClick={() => void onOpenExportDir()}
            title="在文件资源管理器中打开本地 Markdown 笔记目录"
            className="qb-transition inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[8px] border-0 px-3 py-1.5 text-[12px] font-medium hover:opacity-85"
            style={{
              backgroundColor: "var(--bg-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <FolderOpen size={13} />
            <span>笔记目录</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {filterChips.map((chip) => {
            const active = filter === chip.key;
            const dotOverride =
              active && (chip.status === "archived" || chip.status === "expired")
                ? "var(--bg-canvas)"
                : undefined;
            const mutedEmpty = !active && chip.count === 0 && chip.key !== "all";
            return (
              <button
                key={chip.key}
                type="button"
                onClick={() => {
                  setEditedTextId(null);
                  setFilter(chip.key);
                }}
                className="qb-transition inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium hover:opacity-90"
                style={{
                  backgroundColor: active
                    ? "var(--text-primary)"
                    : chip.alert
                      ? "var(--status-failed-bg)"
                      : "var(--bg-elevated)",
                  color: active
                    ? "var(--bg-canvas)"
                    : chip.alert
                      ? "var(--status-failed-fg)"
                      : "var(--text-secondary)",
                  border: active
                    ? "1px solid var(--text-primary)"
                    : chip.alert
                      ? "1px solid var(--status-failed-border)"
                      : "1px solid var(--border-float)",
                  opacity: mutedEmpty ? 0.68 : 1,
                }}
              >
                {chip.status && (
                  <StatusDot status={chip.status} size={5.5} colorOverride={dotOverride} />
                )}
                <span>{chip.label}</span>
                <span className="qb-mono text-[11px] opacity-75">{chip.count}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 主体：空态 或 左列表右详情 */}
      {records.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
          <div
            className="mb-4 flex h-12 w-12 items-center justify-center rounded-full"
            style={{ backgroundColor: "var(--bg-subtle)", color: "var(--text-muted)" }}
          >
            <Inbox size={20} />
          </div>
          <h3 className="m-0 text-[16px] font-semibold" style={{ color: "var(--text-primary)" }}>
            还没有记下任何问题
          </h3>
          <p
            className="mt-2 mb-5 max-w-[380px] text-[13px] leading-[1.6]"
            style={{ color: "var(--text-secondary)" }}
          >
            阅读或编码时随时双击右 Alt 或单击右侧停靠小块记下问题，所有记录都会保存在这里，批阅后也不会丢失。
          </p>
          <button
            type="button"
            onClick={() => void onTriggerCapture()}
            className="qb-transition inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border-0 px-4 py-2 text-[13px] font-medium"
            style={{ backgroundColor: "var(--accent-beacon)", color: "#fff" }}
          >
            <Sparkles size={14} />
            <span>记下第一个问题</span>
          </button>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* 左侧记录列表：轻语时间轴，按日轻分组 + 无框语义状态 + 墨色深浅层次 */}
          <aside
            className="flex w-[272px] shrink-0 flex-col overflow-y-auto px-2.5 py-2.5"
            style={{ borderRight: "1px solid var(--border-hairline)" }}
          >
            {filtered.length === 0 ? (
              <div
                className="flex flex-1 items-center justify-center px-4 text-center text-[12px]"
                style={{ color: "var(--text-muted)" }}
              >
                当前筛选条件下没有匹配的记录
              </div>
            ) : (
              <div className="flex flex-col gap-3.5">
                {groupedFiltered.map((group) => (
                  <div key={group.key} className="flex flex-col gap-0.5">
                    <div className="flex items-center gap-2 px-2 pb-1">
                      <span
                        className="text-[10.5px] font-medium tracking-[0.02em]"
                        style={{ color: "var(--text-faint)" }}
                      >
                        {group.label}
                      </span>
                      <span
                        className="h-[1px] flex-1"
                        style={{ backgroundColor: "var(--border-hairline-soft)" }}
                      />
                    </div>

                    {group.items.map((rec) => {
                      const active = rec.id === activeId;
                      const primaryTitle = getPrimaryQuestionTitle(
                        rec.rawInput,
                        rec.restoredQuestion,
                        rec.contextText,
                        Boolean(rec.imagePath),
                      );
                      const listSource = formatListSourceName(rec.sourceTitle, rec.sourceApp);
                      const fullSource = formatSourceName(rec.sourceTitle, rec.sourceApp);
                      const statusMeta = STATUS_META[rec.status] ?? STATUS_META.archived;
                      const isMutedRecord = Boolean(statusMeta.hollowDot);
                      const spineColor = isMutedRecord ? "var(--text-primary)" : statusMeta.dot;
                      const hasNote = Boolean(rec.userNote?.trim());
                      const hasImage = Boolean(rec.imagePath);

                      return (
                        <button
                          key={rec.id}
                          type="button"
                          data-active={active ? "true" : undefined}
                          onClick={() => {
                            setEditedTextId(null);
                            setSelectedId(rec.id);
                          }}
                          className="qb-record-item relative flex w-full cursor-pointer flex-col gap-2 rounded-[9px] border-0 px-3 py-2.5 text-left"
                        >
                          {active && (
                            <span
                              className="pointer-events-none absolute top-2.5 bottom-2.5 left-0 w-[2.5px] rounded-r-full"
                              style={{ backgroundColor: spineColor }}
                            />
                          )}
                          <div
                            className="line-clamp-2 text-[13.5px] leading-[1.48]"
                            style={{
                              color:
                                active || !isMutedRecord
                                  ? "var(--text-primary)"
                                  : "var(--text-archived-title)",
                              fontWeight: active ? 550 : isMutedRecord ? 450 : 500,
                            }}
                          >
                            {primaryTitle}
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <StatusBadge status={rec.status} variant="compact" />
                              {listSource && (
                                <>
                                  <span aria-hidden="true" style={{ color: "var(--text-faint)" }}>
                                    ·
                                  </span>
                                  <span
                                    className="truncate"
                                    title={fullSource}
                                    style={{ color: "var(--text-muted)" }}
                                  >
                                    {listSource}
                                  </span>
                                </>
                              )}
                            </div>
                            <div
                              className="flex shrink-0 items-center gap-1.5"
                              style={{ color: "var(--text-faint)" }}
                            >
                              {hasImage && (
                                <span
                                  className="inline-flex items-center opacity-80"
                                  title="含现场画面"
                                  aria-label="含现场画面"
                                >
                                  <ImageIcon size={11} />
                                </span>
                              )}
                              {hasNote && (
                                <span
                                  className="inline-flex items-center opacity-80"
                                  title="已写批注"
                                  aria-label="已写批注"
                                >
                                  <StickyNote size={11} />
                                </span>
                              )}
                              <span className="qb-mono text-[10.5px]">
                                {formatClockTime(rec.createdAt)}
                              </span>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </aside>

          {/* 右侧完整详情视图：统一 4 级视觉金字塔 */}
          <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {selected ? (
              <>
                <div className="relative min-h-0 flex-1 overflow-hidden">
                  <div
                    ref={detailScrollRef}
                    data-detail-scroll="true"
                    className="h-full overflow-y-auto"
                    style={drawerInset > 0 ? { paddingBottom: drawerInset } : undefined}
                  >
                    <div className="flex min-h-full flex-col px-8 pt-7 pb-5">
                      <QuestionDetailContent
                        key={selected.id}
                        recordKey={selected.id}
                        rawInput={selected.rawInput}
                        onSaveBeaconText={(id, text) => {
                          setEditedTextId(id);
                          return onSaveBeaconText(id, text);
                        }}
                        userNote={selected.userNote}
                        restoredQuestion={selected.restoredQuestion}
                        topicTags={selected.topicTags}
                        availableTags={tagStats.all}
                        contextText={selected.contextText}
                        imagePath={selected.imagePath}
                        sourceApp={selected.sourceApp}
                        sourceTitle={selected.sourceTitle}
                        sourceAnchor={selected.sourceAnchor}
                        onOpenAnchor={(anchor) => void onOpenAnchor(anchor)}
                        activeTags={selectedTags}
                        onClickTag={handleClickTag}
                        onSaveUserNote={(note) => onSaveUserNote(selected.id, note)}
                        onSaveTags={(tags, undoInfo) =>
                          onSaveBeaconTags(selected.id, tags, undoInfo)
                        }
                        metaPrefix={<StatusBadge status={selected.status} variant="quiet" />}
                      />
                    </div>
                  </div>

                  {selected.hookSentence && (
                    <AiClueDrawer
                      key={selected.id}
                      id={aiPanelId}
                      expanded={modulesExpanded}
                      rawInput={selected.rawInput}
                      restoredQuestion={selected.restoredQuestion}
                      hookSentence={selected.hookSentence}
                      coreInsights={selected.coreInsights}
                      modules={selected.modules}
                      onHeightChange={setDrawerInset}
                      onRequestClose={() => setModulesExpanded(false)}
                      onReanalyzeWithHint={(hint) => onReanalyzeWithHint(selected.id, hint)}
                      onEscapeToAi={() =>
                        void runAction(selected.id, () => onEscapeRecord(selected.id))
                      }
                      escapeTargetName={escapeTargetName}
                    />
                  )}
                </div>

                {/* 底部 C1 融合无外框纸面底栏：左极简图标排（删除·恢复·复制），右无框 AI 轻钮 | 终态决策 */}
                {(() => {
                  const isBusy = busyId === selected.id;
                  const showRestore =
                    selected.status === "archived" || selected.status === "expired";
                  const isReady = selected.status === "ready";
                  const isExported = selected.status === "exported";
                  const isPendingAi =
                    selected.status === "queued" || selected.status === "processing";
                  const isImageOnlyWithoutText =
                    !selected.rawInput.trim() &&
                    !selected.contextText?.trim() &&
                    Boolean(selected.imagePath);

                  const leftControls =
                    confirmDeleteId === selected.id ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(selected.id, () => onDeleteRecord(selected.id))
                          }
                          className="qb-transition cursor-pointer rounded-[7px] border-0 px-2.5 py-1.5 text-[12px] font-medium"
                          style={{ backgroundColor: "var(--accent-challenge)", color: "#fff" }}
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="qb-btn-ghost-muted cursor-pointer rounded-[7px] px-2 py-1.5 text-[12px] font-medium"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <div className="-ml-1.5 flex items-center gap-1">
                        <ActionIconButton
                          label="删除"
                          tooltip="删除记录（5 秒内可撤销）"
                          tooltipAlign="left"
                          tone="danger"
                          disabled={isBusy}
                          onClick={() => setConfirmDeleteId(selected.id)}
                        >
                          <Trash2 size={13.5} />
                        </ActionIconButton>

                        {showRestore && (
                          <ActionIconButton
                            label="恢复到待批阅"
                            tooltip="恢复到待批阅"
                            disabled={isBusy}
                            onClick={() =>
                              void runAction(selected.id, () => onRestoreToReady(selected.id))
                            }
                          >
                            <RotateCcw size={13.5} />
                          </ActionIconButton>
                        )}

                        <ActionIconButton
                          label="复制 Markdown"
                          tooltip={copiedId === selected.id ? "已复制" : "复制 Markdown"}
                          active={copiedId === selected.id}
                          onClick={() => void handleCopy(selected)}
                        >
                          {copiedId === selected.id ? (
                            <Check size={13.5} />
                          ) : (
                            <Copy size={13.5} />
                          )}
                        </ActionIconButton>
                      </div>
                    );

                  const aiTrigger: DetailAiTriggerState =
                    selected.status === "failed"
                      ? {
                          kind: "failed",
                          disabled: isBusy,
                          onRetry: () =>
                            void runAction(selected.id, () => onRetryRecord(selected.id)),
                        }
                      : isPendingAi
                        ? { kind: "loading" }
                        : selected.hookSentence
                          ? {
                              kind: "ready",
                              expanded: modulesExpanded,
                              onToggle: () => setModulesExpanded((v) => !v),
                              controlsId: aiPanelId,
                            }
                          : selected.status === "escalated"
                            ? needsApiKey
                              ? { kind: "needs_api_key", onOpenSettings: onGoSettings }
                              : {
                                  kind: "generate",
                                  tooltip: "当时直接去问了 AI，点击补充离线 AI 线索",
                                  disabled: isBusy,
                                  onClick: () =>
                                    void runAction(selected.id, () => onRetryRecord(selected.id)),
                                }
                            : needsApiKey
                              ? { kind: "needs_api_key", onOpenSettings: onGoSettings }
                              : selected.status === "ready"
                                ? isImageOnlyWithoutText
                                  ? { kind: "needs_vision", onOpenSettings: onGoSettings }
                                  : { kind: "loading" }
                                : {
                                    kind: "generate",
                                    tooltip: "暂未生成 AI 线索，点击立即生成",
                                    disabled: isBusy,
                                    onClick: () =>
                                      void runAction(selected.id, () => onRetryRecord(selected.id)),
                                  };

                  let rightControls = null;
                  if (isReady) {
                    rightControls = (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(selected.id, () => onArchiveRecord(selected.id))
                          }
                          className="qb-btn-paper inline-flex h-[32px] min-w-[68px] cursor-pointer items-center justify-center rounded-[8px] px-3.5 text-[12px] font-medium"
                        >
                          <span>标为已阅</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(selected.id, () => onExportRecord(selected.id))
                          }
                          className="qb-btn-primary inline-flex h-[32px] cursor-pointer items-center justify-center gap-1.5 rounded-[8px] px-3.5 text-[12px] font-medium"
                        >
                          <Bookmark size={12.5} />
                          <span>存为笔记</span>
                        </button>
                      </>
                    );
                  } else if (!isPendingAi) {
                    rightControls = (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(selected.id, () => onExportRecord(selected.id))
                        }
                        className="qb-btn-paper inline-flex h-[32px] cursor-pointer items-center justify-center gap-1.5 rounded-[8px] px-3.5 text-[12px] font-medium"
                      >
                        {isExported ? <Download size={12.5} /> : <Bookmark size={12.5} />}
                        <span>{isExported ? "重新导出" : "存为笔记"}</span>
                      </button>
                    );
                  }

                  return (
                    <DetailActionBar
                      left={leftControls}
                      aiTrigger={aiTrigger}
                      right={rightControls}
                    />
                  );
                })()}
              </>
            ) : (
              <div
                className="flex h-full items-center justify-center text-[13px]"
                style={{ color: "var(--text-muted)" }}
              >
                在左侧选择一条记录查看完整内容
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
