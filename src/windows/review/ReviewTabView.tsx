import {
  AlertTriangle,
  ArrowUpRight,
  Bookmark,
  FolderOpen,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Settings as SettingsIcon,
  Sparkles,
} from "lucide-react";
import { useEffect, useRef } from "react";
import type { AiGenerateMode, DiscardReason, ReviewCardItem } from "../../shared/types";
import {
  formatShortTime,
  formatSourceName,
  getPrimaryQuestionTitle,
} from "./helpers";
import { QuestionDetailContent } from "./QuestionDetailContent";

interface ReviewTabViewProps {
  loading: boolean;
  cards: ReviewCardItem[];
  currentCard: ReviewCardItem | null;
  currentIndex: number;
  totalInRun: number;
  sessionExported: number;
  sessionArchived: number;
  expanded: boolean;
  queueCollapsed: boolean;
  escapeTargetName: string;
  onSelectCard: (id: number) => void;
  onToggleQueueCollapsed: () => void;
  onToggleExpanded: () => void;
  busyAction: boolean;
  queuedCount: number;
  failedCount: number;
  needsApiKey: boolean;
  aiGenerateMode: AiGenerateMode;
  onGenerateAiCurrent: () => void;
  onExport: () => void;
  onArchive: (reason: DiscardReason) => void;
  onSaveBeaconText: (id: number, text: string) => Promise<void>;
  onSaveUserNote: (note: string) => Promise<void>;
  onReanalyzeWithHint: (hint: string) => Promise<void>;
  onEscapeCurrent: () => void;
  onRetryFailed: () => void;
  onOpenAnchor: (anchor: string) => void;
  onClickTag: (tag: string) => void;
  onGoRecords: () => void;
  onGoSettings: () => void;
  onClose: () => void;
}

export function ReviewTabView({
  loading,
  cards,
  currentCard,
  currentIndex,
  totalInRun,
  sessionExported,
  sessionArchived,
  expanded,
  queueCollapsed,
  escapeTargetName,
  onSelectCard,
  onToggleQueueCollapsed,
  onToggleExpanded,
  busyAction,
  queuedCount,
  failedCount,
  needsApiKey,
  aiGenerateMode,
  onGenerateAiCurrent,
  onExport,
  onArchive,
  onSaveBeaconText,
  onSaveUserNote,
  onReanalyzeWithHint,
  onEscapeCurrent,
  onRetryFailed,
  onOpenAnchor,
  onClickTag,
  onGoRecords,
  onGoSettings,
  onClose,
}: ReviewTabViewProps) {
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [currentCard?.id, queueCollapsed]);

  if (loading) {
    return (
      <div
        className="flex h-full items-center justify-center gap-2 text-[13px]"
        style={{ color: "var(--text-muted)" }}
      >
        <Loader2 size={15} className="animate-spin" />
        <span>正在加载待批阅问题...</span>
      </div>
    );
  }

  const activeQueuedCount = needsApiKey ? 0 : queuedCount;

  // 顶部状态引导条：仅在无卡片或队列收起且存在后台整理/失败任务时出现；缺密钥不再用顶部横幅施压
  const showTopBanner =
    (!currentCard || queueCollapsed) && (activeQueuedCount > 0 || failedCount > 0);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {showTopBanner && (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-6 py-2 text-[12px]"
          style={{
            backgroundColor: "var(--bg-subtle)",
            borderBottom: "1px solid var(--border-hairline)",
            color: "var(--text-secondary)",
          }}
        >
          <div className="flex flex-wrap items-center gap-3">
            {activeQueuedCount > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <Loader2
                  size={13}
                  className="animate-spin"
                  style={{ color: "var(--accent-beacon)" }}
                />
                <span>后台正在整理 {activeQueuedCount} 条新问题，完成后会自动加入这里</span>
              </span>
            )}
            {failedCount > 0 && (
              <span
                className="inline-flex items-center gap-1.5"
                style={{ color: "var(--accent-challenge)" }}
              >
                <AlertTriangle size={13} />
                <span>有 {failedCount} 条整理失败</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {failedCount > 0 && (
              <button
                type="button"
                onClick={onRetryFailed}
                className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[6px] border-0 px-2.5 py-1 text-[12px] font-medium"
                style={{ backgroundColor: "var(--accent-beacon)", color: "#fff" }}
              >
                <RefreshCw size={12} />
                <span>重试失败</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* 主体：有待批阅时呈“可折叠左队列 + 右专注批阅卡”，0 条时全宽居中清空态 */}
      {currentCard ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* 左侧可折叠待批队列栏 */}
          {!queueCollapsed && (
            <aside
              className="flex w-[248px] shrink-0 flex-col overflow-hidden"
              style={{ borderRight: "1px solid var(--border-hairline)" }}
            >
              <div
                className="flex shrink-0 items-center justify-between gap-2 px-3.5 py-2.5 text-[12px]"
                style={{ borderBottom: "1px solid var(--border-hairline)" }}
              >
                <div className="flex items-center gap-1.5 font-medium" style={{ color: "var(--text-secondary)" }}>
                  <span>待批队列</span>
                  <span
                    className="qb-mono text-[11px]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {cards.length} 条
                  </span>
                </div>
                <button
                  type="button"
                  title="收起列表，专注单卡批阅 ( [ )"
                  aria-label="收起待批队列"
                  onClick={onToggleQueueCollapsed}
                  className="qb-transition inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent hover:opacity-80"
                  style={{ color: "var(--text-muted)" }}
                >
                  <PanelLeftClose size={14} />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-2">
                <div className="flex flex-col gap-1">
                  {cards.map((card) => {
                    const active = card.id === currentCard.id;
                    const primaryTitle = getPrimaryQuestionTitle(
                      card.rawInput,
                      card.restoredQuestion,
                      card.contextText,
                      Boolean(card.imagePath),
                    );
                    const sourceName = formatSourceName(card.sourceTitle, card.sourceApp);
                    return (
                      <button
                        key={card.id}
                        ref={active ? activeItemRef : null}
                        type="button"
                        onClick={() => onSelectCard(card.id)}
                        className="qb-transition relative flex w-full cursor-pointer flex-col gap-1 rounded-[9px] border-0 px-3 py-2.5 text-left"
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
                          className="line-clamp-2 text-[13px] font-medium leading-[1.45]"
                          style={{
                            color: active ? "var(--text-primary)" : "var(--text-secondary)",
                          }}
                        >
                          {primaryTitle}
                        </div>
                        <div
                          className="flex items-center justify-between gap-2 text-[11px]"
                          style={{ color: "var(--text-muted)" }}
                        >
                          <span className="truncate">{sourceName}</span>
                          <span className="qb-mono shrink-0 text-[10.5px] opacity-85">
                            {formatShortTime(card.createdAt)}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 队列底部轻量后台状态提示 */}
              {(activeQueuedCount > 0 || failedCount > 0) && (
                <div
                  className="flex shrink-0 flex-col gap-1.5 px-3.5 py-2.5 text-[11.5px]"
                  style={{
                    borderTop: "1px solid var(--border-hairline)",
                    color: "var(--text-muted)",
                  }}
                >
                  {activeQueuedCount > 0 && (
                    <div className="flex items-center gap-1.5">
                      <Loader2
                        size={12}
                        className="shrink-0 animate-spin"
                        style={{ color: "var(--accent-beacon)" }}
                      />
                      <span>另有 {activeQueuedCount} 条整理中...</span>
                    </div>
                  )}
                  {failedCount > 0 && (
                    <div className="flex items-center justify-between gap-2">
                      <span style={{ color: "var(--accent-challenge)" }}>
                        {failedCount} 条整理失败
                      </span>
                      <button
                        type="button"
                        onClick={onRetryFailed}
                        className="qb-transition cursor-pointer rounded-[5px] border-0 px-2 py-0.5 text-[11px] font-medium"
                        style={{
                          backgroundColor: "var(--bg-subtle)",
                          color: "var(--text-primary)",
                        }}
                      >
                        重试
                      </button>
                    </div>
                  )}
                </div>
              )}
            </aside>
          )}

          {/* 右侧专注批阅区 */}
          <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="flex-1 overflow-y-auto">
              <div className="mx-auto flex min-h-full w-full max-w-[640px] flex-col px-8 pt-7 pb-8">
                <QuestionDetailContent
                  key={currentCard.id}
                  recordKey={currentCard.id}
                  rawInput={currentCard.rawInput}
                  onSaveBeaconText={onSaveBeaconText}
                  userNote={currentCard.userNote}
                  restoredQuestion={currentCard.restoredQuestion}
                  hookSentence={currentCard.hookSentence}
                  coreInsights={currentCard.coreInsights.slice(0, 3)}
                  modules={currentCard.modules}
                  topicTags={currentCard.topicTags}
                  contextText={currentCard.contextText}
                  imagePath={currentCard.imagePath}
                  sourceApp={currentCard.sourceApp}
                  sourceTitle={currentCard.sourceTitle}
                  sourceAnchor={currentCard.sourceAnchor}
                  createdAt={currentCard.createdAt}
                  modulesExpanded={expanded}
                  onToggleModules={onToggleExpanded}
                  showSpaceShortcut
                  onOpenAnchor={onOpenAnchor}
                  onClickTag={onClickTag}
                  onSaveUserNote={onSaveUserNote}
                  onReanalyzeWithHint={currentCard.hookSentence ? onReanalyzeWithHint : undefined}
                  emptyNotice={
                    needsApiKey ? (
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
                        <span>未配置 AI，暂以本地记录模式运行</span>
                        <span
                          className="font-medium"
                          style={{ color: "var(--accent-beacon)" }}
                        >
                          去开启 AI 线索 →
                        </span>
                      </button>
                    ) : !currentCard.rawInput.trim() &&
                      !currentCard.contextText?.trim() &&
                      Boolean(currentCard.imagePath) ? (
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
                    ) : aiGenerateMode === "manual" || activeQueuedCount === 0 ? (
                      <button
                        type="button"
                        disabled={busyAction}
                        onClick={onGenerateAiCurrent}
                        className="qb-transition inline-flex cursor-pointer items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] hover:opacity-90 disabled:cursor-default disabled:opacity-50"
                        style={{
                          backgroundColor: "var(--bg-subtle)",
                          color: "var(--text-secondary)",
                          border: "1px solid var(--border-hairline)",
                        }}
                      >
                        <Sparkles
                          size={12}
                          className="shrink-0"
                          style={{ color: "var(--accent-beacon)" }}
                        />
                        <span>
                          {aiGenerateMode === "manual"
                            ? "当前为按需模式，尚未消耗 AI 额度"
                            : "暂未自动生成 AI 线索"}
                        </span>
                        <span
                          className="font-medium"
                          style={{ color: "var(--accent-beacon)" }}
                        >
                          生成 AI 线索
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
                  }
                  metaPrefix={
                    <div className="flex shrink-0 items-center gap-2">
                      {queueCollapsed && (
                        <button
                          type="button"
                          title="展开待批队列 ( [ )"
                          aria-label="展开待批队列"
                          onClick={onToggleQueueCollapsed}
                          className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[6px] border-0 px-2 py-0.5 text-[11px] font-medium hover:opacity-85"
                          style={{
                            backgroundColor: "var(--bg-subtle)",
                            color: "var(--text-secondary)",
                          }}
                        >
                          <PanelLeftOpen size={12} />
                          <span>列表 ({cards.length})</span>
                        </button>
                      )}
                      <span
                        className="qb-mono text-[11.5px] font-medium"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {currentIndex + 1} / {cards.length}
                      </span>
                    </div>
                  }
                />
              </div>
            </div>

            {/* 底部流转操作栏：左辅助延伸，右终态批阅决策 */}
            <footer
              className="flex h-[58px] shrink-0 items-center justify-between gap-2 px-6 text-[12px]"
              style={{ borderTop: "1px solid var(--border-hairline)" }}
            >
              <button
                type="button"
                disabled={busyAction}
                title={`携带原文、你的批注与线索，在 ${escapeTargetName} 中继续追问`}
                onClick={onEscapeCurrent}
                className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[8px] border-0 bg-transparent px-2 py-1.5 font-medium hover:opacity-80"
                style={{ color: "var(--text-muted)" }}
              >
                <ArrowUpRight size={13} />
                <span>去问 AI</span>
              </button>

              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={busyAction}
                  title="完成批阅，可在「全部记录」中回看或按 Ctrl+Z 撤销"
                  onClick={() => onArchive("low_value")}
                  className="qb-btn-secondary inline-flex h-[34px] min-w-[68px] cursor-pointer items-center justify-center rounded-[8px] px-4 text-[12.5px] font-medium"
                >
                  <span>标为已阅</span>
                </button>

                <button
                  type="button"
                  disabled={busyAction}
                  title="写入本地 Markdown 笔记并标记为「已存笔记」"
                  onClick={onExport}
                  className="qb-btn-primary inline-flex h-[34px] cursor-pointer items-center justify-center gap-1.5 rounded-[8px] px-4 text-[12.5px] font-medium"
                >
                  <Bookmark size={13} />
                  <span>存为笔记</span>
                </button>
              </div>
            </footer>
          </section>
        </div>
      ) : (
        /* 0 条待批阅：干净居中的清空收尾态 */
        <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
          <div
            className="mb-4 flex h-12 w-12 items-center justify-center rounded-full"
            style={{
              backgroundColor: "var(--bg-subtle)",
              color: activeQueuedCount > 0 ? "var(--accent-beacon)" : "var(--text-muted)",
            }}
          >
            {activeQueuedCount > 0 ? (
              <Loader2 size={20} className="animate-spin" />
            ) : (
              <Sparkles size={20} />
            )}
          </div>

          <h2
            className="m-0 text-[18px] font-semibold"
            style={{ color: "var(--text-primary)" }}
          >
            {totalInRun > 0
              ? `本次 ${totalInRun} 条思考已全部闭环`
              : activeQueuedCount > 0
                ? `后台正在整理 ${activeQueuedCount} 条新想法`
                : "此刻暂无待批阅内容"}
          </h2>

          <p
            className="mt-2 mb-6 max-w-[440px] text-[13px] leading-[1.6]"
            style={{ color: "var(--text-secondary)" }}
          >
            {totalInRun > 0
              ? `本次存为笔记 ${sessionExported} 条，标为已阅 ${sessionArchived} 条。所有记录随时可在「全部记录」中回看。`
              : activeQueuedCount > 0
                ? "你可以先继续手头工作，AI 整理完线索后会自动出现在这里，也可以先去「全部记录」查看刚记下的原话。"
                : "专注当下主线，随时双击右 Alt 或点击右侧停靠小块卸下闪过的疑问、直觉或灵感；历史轨迹都会保存在「全部记录」中。"}
          </p>

          <div className="flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={onGoRecords}
              className="qb-transition inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border-0 px-4 py-2 text-[13px] font-medium"
              style={{
                backgroundColor: "var(--accent-beacon)",
                color: "#fff",
              }}
            >
              <FolderOpen size={14} />
              <span>查看全部记录</span>
            </button>

            {needsApiKey && (
              <button
                type="button"
                onClick={onGoSettings}
                className="qb-transition inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border-0 px-4 py-2 text-[13px] font-medium"
                style={{
                  backgroundColor: "var(--bg-subtle)",
                  color: "var(--text-primary)",
                }}
              >
                <SettingsIcon size={14} />
                <span>先配置 AI 模型</span>
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              className="qb-transition cursor-pointer rounded-[8px] border-0 px-4 py-2 text-[13px] font-medium"
              style={{
                backgroundColor: "var(--bg-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              Esc 返回工作
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
