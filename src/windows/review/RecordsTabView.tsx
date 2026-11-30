import {
  ArrowUpRight,
  Bookmark,
  Check,
  Copy,
  Download,
  FolderOpen,
  Inbox,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { BeaconRecordItem, BeaconStatus } from "../../shared/types";
import {
  formatShortTime,
  formatSourceName,
  formatRecordAsMarkdown,
  getPrimaryQuestionTitle,
  STATUS_META,
} from "./helpers";
import { QuestionDetailContent } from "./QuestionDetailContent";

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
  escapeTargetName: string;
  onExportRecord: (id: number) => Promise<void>;
  onArchiveRecord: (id: number) => Promise<void>;
  onRestoreToReady: (id: number) => Promise<void>;
  onRetryRecord: (id: number) => Promise<void>;
  onReanalyzeWithHint: (id: number, hint: string) => Promise<void>;
  onSaveBeaconText: (id: number, text: string) => Promise<void>;
  onSaveUserNote: (id: number, note: string) => Promise<void>;
  onDeleteRecord: (id: number) => Promise<void>;
  onEscapeRecord: (id: number) => Promise<void>;
  onCopyMarkdown: (text: string) => Promise<void>;
  onOpenAnchor: (target: string) => Promise<void>;
  onOpenExportDir: () => Promise<void>;
  onTriggerCapture: () => Promise<void>;
}

function matchesFilter(status: BeaconStatus, filter: FilterKey): boolean {
  if (filter === "all") return true;
  if (filter === "processing") return status === "queued" || status === "processing";
  return status === filter;
}

export function RecordsTabView({
  records,
  loading,
  escapeTargetName,
  onExportRecord,
  onArchiveRecord,
  onRestoreToReady,
  onRetryRecord,
  onReanalyzeWithHint,
  onSaveBeaconText,
  onSaveUserNote,
  onDeleteRecord,
  onEscapeRecord,
  onCopyMarkdown,
  onOpenAnchor,
  onOpenExportDir,
  onTriggerCapture,
}: RecordsTabViewProps) {
  const [filter, setFilter] = useState<FilterKey>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [editedTextId, setEditedTextId] = useState<number | null>(null);
  const [modulesExpanded, setModulesExpanded] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const counts = useMemo(() => {
    const c = {
      all: records.length,
      ready: 0,
      exported: 0,
      archived: 0,
      expired: 0,
      escalated: 0,
      processing: 0,
      failed: 0,
    };
    for (const r of records) {
      if (r.status === "queued" || r.status === "processing") c.processing++;
      else if (r.status === "failed") c.failed++;
      else if (r.status === "ready") c.ready++;
      else if (r.status === "exported") c.exported++;
      else if (r.status === "archived") c.archived++;
      else if (r.status === "expired") c.expired++;
      else if (r.status === "escalated") c.escalated++;
    }
    return c;
  }, [records]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return records.filter((rec) => {
      if (!matchesFilter(rec.status, filter)) return false;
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
  }, [filter, query, records]);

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
    const base: { key: FilterKey; label: string; count: number; alert?: boolean }[] = [
      { key: "all", label: "全部", count: counts.all },
      { key: "ready", label: "待批阅", count: counts.ready },
      { key: "exported", label: "已存笔记", count: counts.exported },
      { key: "archived", label: STATUS_META.archived.label, count: counts.archived },
      { key: "escalated", label: "已问 AI", count: counts.escalated },
    ];
    if (counts.expired > 0 || filter === "expired") {
      base.push({ key: "expired", label: "已自动归档", count: counts.expired });
    }
    if (counts.processing > 0 || filter === "processing") {
      base.push({ key: "processing", label: "整理中", count: counts.processing });
    }
    if (counts.failed > 0 || filter === "failed") {
      base.push({ key: "failed", label: "整理失败", count: counts.failed, alert: true });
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

  const selectedMeta = selected ? (STATUS_META[selected.status] ?? STATUS_META.archived) : null;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 顶部搜索与精简状态筛选栏 */}
      <div
        className="flex shrink-0 flex-col gap-2.5 px-5 py-3"
        style={{ borderBottom: "1px solid var(--border-hairline)" }}
      >
        <div className="flex items-center gap-2">
          <div
            className="flex flex-1 items-center gap-2 rounded-[8px] px-3 py-1.5"
            style={{
              backgroundColor: "var(--bg-subtle)",
              border: "1px solid var(--border-hairline)",
            }}
          >
            <Search size={14} style={{ color: "var(--text-muted)" }} />
            <input
              type="text"
              value={query}
              onChange={(e) => {
                setEditedTextId(null);
                setQuery(e.target.value);
              }}
              placeholder="搜索记过的问题、想法、批注或来源..."
              className="w-full border-0 bg-transparent text-[13px] outline-none select-text"
              style={{ color: "var(--text-primary)" }}
            />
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
            return (
              <button
                key={chip.key}
                type="button"
                onClick={() => {
                  setEditedTextId(null);
                  setFilter(chip.key);
                }}
                className="qb-transition inline-flex cursor-pointer items-center gap-1.5 rounded-full border-0 px-2.5 py-1 text-[12px] font-medium"
                style={{
                  backgroundColor: active
                    ? "var(--text-primary)"
                    : chip.alert
                      ? "rgba(234, 88, 12, 0.12)"
                      : "var(--bg-subtle)",
                  color: active
                    ? "var(--bg-canvas)"
                    : chip.alert
                      ? "var(--accent-challenge)"
                      : "var(--text-secondary)",
                }}
              >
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
                  const meta = STATUS_META[rec.status] ?? STATUS_META.archived;
                  const primaryTitle = getPrimaryQuestionTitle(
                    rec.rawInput,
                    rec.restoredQuestion,
                    rec.contextText,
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
                          style={{ backgroundColor: "var(--accent-beacon)" }}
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
                          <span className="shrink-0 font-medium" style={{ color: meta.color }}>
                            {meta.label}
                          </span>
                          <span className="opacity-45">·</span>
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
            {selected && selectedMeta ? (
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
                    contextText={selected.contextText}
                    sourceApp={selected.sourceApp}
                    sourceTitle={selected.sourceTitle}
                    sourceAnchor={selected.sourceAnchor}
                    createdAt={selected.createdAt}
                    modulesExpanded={modulesExpanded}
                    onToggleModules={() => setModulesExpanded((v) => !v)}
                    onOpenAnchor={(anchor) => void onOpenAnchor(anchor)}
                    onSaveUserNote={(note) => onSaveUserNote(selected.id, note)}
                    onReanalyzeWithHint={
                      selected.restoredQuestion
                        ? (hint) => onReanalyzeWithHint(selected.id, hint)
                        : undefined
                    }
                    metaPrefix={
                      <span
                        title={selectedMeta.hint}
                        className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold"
                        style={{
                          backgroundColor: selectedMeta.bg,
                          color: selectedMeta.color,
                        }}
                      >
                        {selectedMeta.label}
                      </span>
                    }
                    emptyNotice={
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
                            ? "这条记录当时直接按 Shift+Enter 去问了 AI，未在后台生成离线总结。如需补充整理卡片，可点击下方「加入整理」。"
                            : "后台正在整理这条问题，完成后会自动生成核心结论与深度分析。"}
                      </div>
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
                    {(selected.status === "failed" || selected.status === "escalated") && (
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

                    {selected.restoredQuestion && selected.status !== "exported" && (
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

                    {selected.status === "exported" && selected.restoredQuestion && (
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
