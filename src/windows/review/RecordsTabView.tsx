import {
  ArrowUpRight,
  Bookmark,
  Check,
  Copy,
  Download,
  FolderOpen,
  Hash,
  Inbox,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BeaconRecordItem, BeaconStatus } from "../../shared/types";
import {
  computeTagStats,
  formatShortTime,
  formatSourceName,
  formatRecordAsMarkdown,
  getPrimaryQuestionTitle,
  STATUS_META,
  type TagSaveUndoInfo,
} from "./helpers";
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
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [searchFlashing, setSearchFlashing] = useState(false);
  const searchBoxContainerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchFlashTimerRef = useRef<number | null>(null);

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

  const editedSelection = selectedId !== null && selectedId === editedTextId
    ? records.find((record) => record.id === selectedId && matchesFilter(record.status, filter))
    : undefined;

  useEffect(() => {
    if (editedSelection) return;
    if (filtered.length === 0) {
      setSelectedId(null);
      return;
    }
    if (selectedId === null || !filtered.some((r) => r.id === selectedId)) {
      setSelectedId(filtered[0].id);
    }
  }, [editedSelection, filtered, selectedId]);

  useEffect(() => {
    setConfirmDeleteId(null);
    setModulesExpanded(false);
  }, [selectedId]);

  const selected = editedSelection ?? filtered.find((r) => r.id === selectedId) ?? null;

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
          {/* 左侧记录列表：以用户原文为绝对视觉主角，收敛为清爽 2 层 */}
          <aside
            className="flex w-[272px] shrink-0 flex-col overflow-y-auto p-2"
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
              <div className="flex flex-col gap-1">
                {filtered.map((rec) => {
                  const active = rec.id === selectedId;
                  const primaryTitle = getPrimaryQuestionTitle(
                    rec.rawInput,
                    rec.restoredQuestion,
                    rec.contextText,
                    Boolean(rec.imagePath),
                  );
                  const sourceName = formatSourceName(rec.sourceTitle, rec.sourceApp);
                  return (
                    <button
                      key={rec.id}
                      type="button"
                      onClick={() => {
                        setEditedTextId(null);
                        setSelectedId(rec.id);
                      }}
                      className="qb-transition relative flex w-full cursor-pointer flex-col gap-1.5 rounded-[9px] border-0 px-3 py-2.5 text-left"
                      style={{
                        backgroundColor: active ? "var(--bg-subtle)" : "transparent",
                      }}
                    >
                      {active && (
                        <span
                          className="pointer-events-none absolute top-2.5 bottom-2.5 left-0 w-[3px] rounded-r-full"
                          style={{ backgroundColor: "var(--text-primary)" }}
                        />
                      )}
                      <div
                        className="line-clamp-2 text-[13.5px] font-medium leading-[1.45]"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {primaryTitle}
                      </div>
                      <div
                        className="flex items-center justify-between gap-2 text-[11px]"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <StatusBadge status={rec.status} variant="compact" />
                          <span className="truncate">{sourceName}</span>
                        </div>
                        <span className="qb-mono shrink-0 text-[10.5px] opacity-85">
                          {formatShortTime(rec.createdAt)}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </aside>

          {/* 右侧完整详情视图：统一 4 级视觉金字塔 */}
          <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {selected ? (
              <>
                <div className="flex-1 overflow-y-auto">
                  <div className="flex min-h-full flex-col px-8 pt-7 pb-8">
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
                    hookSentence={selected.hookSentence}
                    coreInsights={selected.coreInsights}
                    modules={selected.modules}
                    topicTags={selected.topicTags}
                    availableTags={tagStats.all}
                    contextText={selected.contextText}
                    imagePath={selected.imagePath}
                    sourceApp={selected.sourceApp}
                    sourceTitle={selected.sourceTitle}
                    sourceAnchor={selected.sourceAnchor}
                    createdAt={selected.createdAt}
                    modulesExpanded={modulesExpanded}
                    onToggleModules={() => setModulesExpanded((v) => !v)}
                    onOpenAnchor={(anchor) => void onOpenAnchor(anchor)}
                    activeTags={selectedTags}
                    onClickTag={handleClickTag}
                    onSaveUserNote={(note) => onSaveUserNote(selected.id, note)}
                    onSaveTags={(tags, undoInfo) =>
                      onSaveBeaconTags(selected.id, tags, undoInfo)
                    }
                    onReanalyzeWithHint={
                      selected.hookSentence
                        ? (hint) => onReanalyzeWithHint(selected.id, hint)
                        : undefined
                    }
                    metaPrefix={<StatusBadge status={selected.status} variant="quiet" />}
                    emptyNotice={
                      selected.status === "failed" ||
                      selected.status === "escalated" ||
                      selected.status === "queued" ||
                      selected.status === "processing" ? (
                        <div
                          className="rounded-[10px] px-4 py-3 text-[13px] leading-[1.6]"
                          style={{
                            backgroundColor: "var(--bg-subtle)",
                            color: "var(--text-secondary)",
                          }}
                        >
                          {selected.status === "failed"
                            ? "这条记录的 AI 整理失败了。你可以点击下方「重新整理」，或先去「设置 → AI 模型配置」测试接口连接。"
                            : selected.status === "escalated"
                              ? "这条记录当时直接按 Shift+Enter 去问了 AI，未在后台生成离线线索。如需补充 AI 线索，可点击下方「加入整理」。"
                              : "后台正在整理这条问题，完成后会自动生成核心线索与拓展视角。"}
                        </div>
                      ) : needsApiKey ? (
                        <button
                          type="button"
                          onClick={onGoSettings}
                          className="qb-transition inline-flex cursor-pointer items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] hover:opacity-90"
                          style={{
                            backgroundColor: "var(--bg-subtle)",
                            color: "var(--text-secondary)",
                            border: "1px solid var(--border-hairline)",
                          }}
                        >
                          <span
                            className="inline-block h-1.5 w-1.5 shrink-0 rounded-full opacity-55"
                            style={{ backgroundColor: "var(--text-muted)" }}
                          />
                          <span>当前未启用 AI 线索</span>
                          <span
                            className="font-medium"
                            style={{ color: "var(--accent-beacon)" }}
                          >
                            去设置开启 →
                          </span>
                        </button>
                      ) : selected.status === "ready" ? (
                        !selected.rawInput.trim() &&
                        !selected.contextText?.trim() &&
                        Boolean(selected.imagePath) ? (
                          <button
                            type="button"
                            onClick={onGoSettings}
                            className="qb-transition inline-flex cursor-pointer items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] hover:opacity-90"
                            style={{
                              backgroundColor: "var(--bg-subtle)",
                              color: "var(--text-secondary)",
                              border: "1px solid var(--border-hairline)",
                            }}
                          >
                            <span
                              className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
                              style={{ backgroundColor: "var(--accent-beacon)" }}
                            />
                            <span>纯图记录需视觉模型分析（切换模型后自动补算）</span>
                            <span
                              className="font-medium"
                              style={{ color: "var(--accent-beacon)" }}
                            >
                              检查模型设置 →
                            </span>
                          </button>
                        ) : (
                          <span
                            className="inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px]"
                            style={{
                              backgroundColor: "var(--bg-subtle)",
                              color: "var(--text-secondary)",
                              border: "1px solid var(--border-hairline)",
                            }}
                          >
                            <Loader2
                              size={12}
                              className="shrink-0 animate-spin"
                              style={{ color: "var(--accent-beacon)" }}
                            />
                            <span>正在为这条记录生成 AI 辅助线索…</span>
                          </span>
                        )
                      ) : (
                        <button
                          type="button"
                          disabled={busyId === selected.id}
                          onClick={() => void runAction(selected.id, () => onRetryRecord(selected.id))}
                          className="qb-transition inline-flex cursor-pointer items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] hover:opacity-90 disabled:cursor-default disabled:opacity-50"
                          style={{
                            backgroundColor: "var(--bg-subtle)",
                            color: "var(--text-secondary)",
                            border: "1px solid var(--border-hairline)",
                          }}
                        >
                          <Sparkles size={12} style={{ color: "var(--accent-beacon)" }} />
                          <span>未生成 AI 线索</span>
                          <span
                            className="font-medium"
                            style={{ color: "var(--accent-beacon)" }}
                          >
                            生成 AI 辅助线索
                          </span>
                        </button>
                      )
                    }
                  />
                  </div>
                </div>

                {/* 底部主次分明操作栏：左侧决策动作，右侧轻量工具 */}
                <div
                  className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-6 py-3 text-[12px]"
                  style={{ borderTop: "1px solid var(--border-hairline)" }}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(selected.status === "failed" ||
                      (selected.status === "escalated" && !needsApiKey)) && (
                      <button
                        type="button"
                        disabled={busyId === selected.id}
                        onClick={() => void runAction(selected.id, () => onRetryRecord(selected.id))}
                        className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[7px] border-0 px-3 py-1.5 font-medium"
                        style={{ backgroundColor: "var(--accent-beacon)", color: "#fff" }}
                      >
                        <RefreshCw size={12} />
                        <span>{selected.status === "failed" ? "重新整理" : "加入整理"}</span>
                      </button>
                    )}

                    {selected.status !== "exported" &&
                      selected.status !== "queued" &&
                      selected.status !== "processing" && (
                      <button
                        type="button"
                        disabled={busyId === selected.id}
                        onClick={() => void runAction(selected.id, () => onExportRecord(selected.id))}
                        className="qb-btn-primary inline-flex cursor-pointer items-center gap-1.5 rounded-[7px] px-3 py-1.5 font-medium"
                      >
                        <Bookmark size={12} />
                        <span>存为笔记</span>
                      </button>
                    )}

                    {selected.status === "exported" && (
                      <button
                        type="button"
                        disabled={busyId === selected.id}
                        onClick={() => void runAction(selected.id, () => onExportRecord(selected.id))}
                        className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[7px] border-0 px-3 py-1.5 font-medium"
                        style={{ backgroundColor: "var(--bg-subtle)", color: "var(--text-primary)" }}
                      >
                        <Download size={12} />
                        <span>重新导出 MD</span>
                      </button>
                    )}

                    {(selected.status === "archived" || selected.status === "expired") && (
                      <button
                        type="button"
                        disabled={busyId === selected.id}
                        onClick={() =>
                          void runAction(selected.id, () => onRestoreToReady(selected.id))
                        }
                        className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[7px] border-0 px-3 py-1.5 font-medium"
                        style={{ backgroundColor: "var(--bg-subtle)", color: "var(--text-primary)" }}
                      >
                        <RotateCcw size={12} />
                        <span>恢复到待批阅</span>
                      </button>
                    )}

                    {selected.status === "ready" && (
                      <button
                        type="button"
                        disabled={busyId === selected.id}
                        onClick={() =>
                          void runAction(selected.id, () => onArchiveRecord(selected.id))
                        }
                        className="qb-btn-secondary inline-flex cursor-pointer items-center gap-1 rounded-[7px] px-3 py-1.5 font-medium"
                      >
                        <span>标为已阅</span>
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={busyId === selected.id}
                      onClick={() => void runAction(selected.id, () => onEscapeRecord(selected.id))}
                      title={`携带上下文，在 ${escapeTargetName} 中继续追问`}
                      className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[7px] border-0 px-2.5 py-1.5 font-medium"
                      style={{ backgroundColor: "var(--bg-subtle)", color: "var(--text-secondary)" }}
                    >
                      <ArrowUpRight size={13} />
                      <span>去问 AI</span>
                    </button>
                  </div>

                  {/* 右侧轻量工具按钮：复制 + 二次确认删除 */}
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void handleCopy(selected)}
                      className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[7px] border-0 bg-transparent px-2 py-1.5 font-medium hover:opacity-80"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {copiedId === selected.id ? <Check size={12} /> : <Copy size={12} />}
                      <span>{copiedId === selected.id ? "已复制" : "复制"}</span>
                    </button>

                    {confirmDeleteId === selected.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busyId === selected.id}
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
                          className="qb-transition cursor-pointer rounded-[7px] border-0 px-2 py-1.5 text-[12px]"
                          style={{
                            backgroundColor: "var(--bg-subtle)",
                            color: "var(--text-secondary)",
                          }}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        title="删除记录，5 秒内可撤销"
                        onClick={() => setConfirmDeleteId(selected.id)}
                        className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[7px] border-0 bg-transparent px-2 py-1.5 hover:opacity-80"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <Trash2 size={13} />
                        <span>删除</span>
                      </button>
                    )}
                  </div>
                </div>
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
