import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { BeaconRecordItem } from "../../shared/types";
import { AiClueDrawer } from "./AiClueDrawer";
import {
  ActionIconButton,
  ActionTextButton,
  DetailActionBar,
  type DetailAiTriggerState,
} from "./DetailActionBar";
import {
  formatContextTime,
  formatRecordForMarkdownCopy,
  type TagSaveUndoInfo,
  type TagStat,
} from "./helpers";
import { QuestionDetailContent } from "./QuestionDetailContent";

interface DrawerDetailModalProps {
  record: BeaconRecordItem;
  availableTags: TagStat[];
  activeTags: string[];
  needsApiKey: boolean;
  escapeTargetName: string;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onExportRecord: (id: number) => Promise<void>;
  onTrashRecord: (id: number) => Promise<void>;
  onRetryRecord: (id: number) => Promise<void>;
  onReanalyzeWithHint: (id: number, hint: string) => Promise<void>;
  onSaveBeaconText: (id: number, text: string) => Promise<void>;
  onSaveUserNote: (id: number, note: string) => Promise<void>;
  onSaveBeaconTags: (id: number, tags: string[], undoInfo?: TagSaveUndoInfo) => Promise<void>;
  onEscapeRecord: (id: number) => Promise<void>;
  onCopyMarkdown: (text: string) => Promise<void>;
  onOpenAnchor: (target: string) => Promise<void>;
  onClickTag: (tag: string) => void;
  onGoSettings: () => void;
}

export function DrawerDetailModal({
  record,
  availableTags,
  activeTags,
  needsApiKey,
  escapeTargetName,
  canPrev,
  canNext,
  onPrev,
  onNext,
  onClose,
  onExportRecord,
  onTrashRecord,
  onRetryRecord,
  onReanalyzeWithHint,
  onSaveBeaconText,
  onSaveUserNote,
  onSaveBeaconTags,
  onEscapeRecord,
  onCopyMarkdown,
  onOpenAnchor,
  onClickTag,
  onGoSettings,
}: DrawerDetailModalProps) {
  const [modulesExpanded, setModulesExpanded] = useState(false);
  const [drawerInset, setDrawerInset] = useState(0);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);
  const aiPanelId = useId();

  useLayoutEffect(() => {
    setModulesExpanded(false);
    setCopied(false);
    if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
  }, [record.id]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (document.querySelector('[role="dialog"][aria-label="现场截图原图预览"]')) return;
      if (document.querySelector('[data-tag-editor="true"]')) return;

      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const inInput = tag === "input" || tag === "textarea" || tag === "select";

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (inInput) {
          target?.blur();
          return;
        }
        if (modulesExpanded) {
          setModulesExpanded(false);
          return;
        }
        onClose();
        return;
      }

      if (inInput) return;

      if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        if (canPrev) {
          e.preventDefault();
          onPrev();
        }
      } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        if (canNext) {
          e.preventDefault();
          onNext();
        }
      } else if (e.key === " ") {
        if (record.hookSentence) {
          e.preventDefault();
          setModulesExpanded((v) => !v);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [canNext, canPrev, modulesExpanded, onClose, onNext, onPrev, record.hookSentence]);

  const runAction = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    await onCopyMarkdown(formatRecordForMarkdownCopy(record));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const aiTrigger: DetailAiTriggerState =
    record.status === "queued" || record.status === "processing"
      ? {
          kind: "loading",
          tooltip: "后台正在整理核心线索与拓展视角，完成后自动更新",
        }
      : record.status === "failed"
        ? {
            kind: "failed",
            disabled: busy,
            onRetry: () => void runAction(() => onRetryRecord(record.id)),
          }
        : record.hookSentence
          ? {
              kind: "ready",
              expanded: modulesExpanded,
              onToggle: () => setModulesExpanded((v) => !v),
              controlsId: aiPanelId,
            }
          : needsApiKey
            ? { kind: "needs_api_key", onOpenSettings: onGoSettings }
            : {
                kind: "generate",
                tooltip:
                  record.status === "escalated"
                    ? "当时直接去问了 AI，点击原地补充离线 AI 线索"
                    : "暂未生成 AI 线索，点击立即生成",
                disabled: busy,
                onClick: () => void runAction(() => onRetryRecord(record.id)),
              };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="记录详情"
      data-drawer-detail-modal="true"
      onClick={() => {
        if (document.activeElement instanceof HTMLTextAreaElement) {
          document.activeElement.blur();
        }
        onClose();
      }}
      className="qb-modal-fade fixed inset-0 z-30 flex items-center justify-center p-5"
      style={{ backgroundColor: "var(--modal-backdrop)" }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="qb-drawer-detail-sheet flex h-[min(86vh,680px)] w-full max-w-[640px] flex-col overflow-hidden rounded-[14px]"
      >
        {/* 浮笺顶栏：创建时间 + 上下切换 + 关闭 */}
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-6 py-3"
          style={{ borderBottom: "1px solid var(--border-hairline)" }}
        >
          <span className="qb-mono text-[11px]" style={{ color: "var(--text-muted)" }}>
            {formatContextTime(record.createdAt)}
          </span>

          <div className="flex items-center gap-2">
            {(canPrev || canNext) && (
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  aria-label="上一条记录"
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
                  aria-label="下一条记录"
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
              onClick={() => {
                if (document.activeElement instanceof HTMLTextAreaElement) {
                  document.activeElement.blur();
                }
                onClose();
              }}
              className="qb-icon-btn h-7 w-7"
              style={{ color: "var(--text-muted)" }}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* 纸面正文 + 底部 AI 线索抽屉 */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div
            ref={detailScrollRef}
            data-detail-scroll="true"
            className="h-full overflow-y-auto"
            style={drawerInset > 0 ? { paddingBottom: drawerInset } : undefined}
          >
            <div className="mx-auto flex min-h-full w-full max-w-[640px] flex-col px-8 pt-6 pb-5">
              <QuestionDetailContent
                key={record.id}
                recordKey={record.id}
                rawInput={record.rawInput}
                onSaveBeaconText={(id, text) => onSaveBeaconText(id, text)}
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
                activeTags={activeTags}
                onClickTag={onClickTag}
                onSaveUserNote={(note) => onSaveUserNote(record.id, note)}
                onSaveTags={(tags, undoInfo) => onSaveBeaconTags(record.id, tags, undoInfo)}
                metaPrefix={
                  record.exportedAt ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {record.exportedPath ? (
                        <button
                          type="button"
                          onClick={() => void onOpenAnchor(record.exportedPath ?? "")}
                          title="打开本地 Markdown 笔记"
                          className="qb-transition inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[6px] border-0 px-2 py-[2px] text-[11px] font-medium hover:opacity-85"
                          style={{
                            backgroundColor: "var(--status-exported-bg)",
                            color: "var(--status-exported-fg)",
                          }}
                        >
                          <span>已导出笔记</span>
                          <ExternalLink size={10} />
                        </button>
                      ) : (
                        <span
                          className="inline-flex shrink-0 items-center rounded-[6px] px-2 py-[2px] text-[11px] font-medium"
                          style={{
                            backgroundColor: "var(--status-exported-bg)",
                            color: "var(--status-exported-fg)",
                          }}
                        >
                          已导出笔记
                        </span>
                      )}
                    </div>
                  ) : undefined
                }
              />
            </div>
          </div>

          {record.hookSentence && (
            <AiClueDrawer
              key={record.id}
              id={aiPanelId}
              expanded={modulesExpanded}
              centered
              rawInput={record.rawInput}
              restoredQuestion={record.restoredQuestion}
              hookSentence={record.hookSentence}
              coreInsights={record.coreInsights}
              modules={record.modules}
              onHeightChange={setDrawerInset}
              onRequestClose={() => setModulesExpanded(false)}
              onReanalyzeWithHint={(hint) => onReanalyzeWithHint(record.id, hint)}
              onEscapeToAi={() => void runAction(() => onEscapeRecord(record.id))}
              escapeTargetName={escapeTargetName}
            />
          )}
        </div>

        {/* 底部融合操作栏 */}
        <DetailActionBar
          centered
          left={
            <div className="-ml-2 flex items-center gap-0.5">
              <ActionTextButton
                label={copied ? "已复制" : "复制"}
                tooltip={copied ? "已复制 Markdown" : "复制 Markdown"}
                tooltipAlign="left"
                active={copied}
                disabled={busy}
                onClick={() => void handleCopy()}
                icon={copied ? <Check size={13.5} /> : <Copy size={13.5} />}
              />
              <ActionTextButton
                label={record.exportedAt ? "重新导出" : "导出"}
                tooltip={
                  record.exportedAt
                    ? "重新导出本地 Markdown 文件"
                    : "导出为本地 Markdown 笔记"
                }
                disabled={busy}
                onClick={() => void runAction(() => onExportRecord(record.id))}
                icon={<Download size={13.5} />}
              />
            </div>
          }
          aiTrigger={aiTrigger}
          right={
            <ActionIconButton
              label="扔进废纸篓"
              tooltip="扔进废纸篓（30 天内随时可捡回）"
              tone="danger"
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  await onTrashRecord(record.id);
                  onClose();
                })
              }
            >
              <Trash2 size={14} />
            </ActionIconButton>
          }
        />
      </div>
    </div>
  );
}
