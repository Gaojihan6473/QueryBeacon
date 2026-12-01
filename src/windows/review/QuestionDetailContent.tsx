import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  RefreshCw,
  X,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { ipc } from "../../shared/ipc";
import type { PerspectiveModule } from "../../shared/types";
import {
  formatContextTime,
  formatSourceName,
  getAiSubQuestion,
  getFlagBadgeLabel,
  getPrimaryQuestionTitle,
} from "./helpers";
import { MarkdownNoteEditor } from "./MarkdownNoteEditor";
import { useAutosavedText } from "./useAutosavedText";

interface QuestionDetailContentProps {
  recordKey: number;
  rawInput: string;
  userNote?: string | null;
  restoredQuestion?: string | null;
  hookSentence?: string | null;
  coreInsights: string[];
  modules: PerspectiveModule[];
  topicTags: string[];
  contextText?: string | null;
  imagePath?: string | null;
  sourceApp: string;
  sourceTitle: string;
  sourceAnchor?: string | null;
  createdAt: number;
  metaPrefix?: ReactNode;
  emptyNotice?: ReactNode;
  modulesExpanded: boolean;
  onToggleModules: () => void;
  showSpaceShortcut?: boolean;
  onOpenAnchor: (anchor: string) => void;
  onSaveBeaconText: (id: number, text: string) => Promise<void>;
  onSaveUserNote?: (note: string) => Promise<void>;
  onReanalyzeWithHint?: (hint: string) => Promise<void>;
  activeTagQuery?: string;
  onClickTag?: (tag: string) => void;
}

type AiTabKey = "core" | number;

const CONTEXT_COLLAPSE_THRESHOLD = 110;

const prepareBeaconText = (text: string) => text.trim() || null;

function BeaconTextEditor({
  title,
  onSave,
}: {
  title: string;
  onSave: (text: string) => Promise<void>;
}) {
  const [focused, setFocused] = useState(false);
  const { draft, saveState, updateDraft, flush, beginComposition, endComposition } =
    useAutosavedText(title, onSave, prepareBeaconText);

  return (
    <div>
      <textarea
        aria-label="记录正文"
        rows={3}
        spellCheck={false}
        value={draft}
        placeholder="写下记录正文…"
        className="block max-h-[55vh] min-h-[1.45em] w-full resize-none rounded-sm border-0 bg-transparent p-0 text-[21px] font-semibold leading-[1.45] tracking-[-0.015em] text-[var(--text-primary)] outline-none [field-sizing:content] focus:bg-[var(--bg-subtle-soft)]"
        onChange={(event) => updateDraft(event.currentTarget.value)}
        onCompositionStart={beginComposition}
        onCompositionEnd={(event) => endComposition(event.currentTarget.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          flush();
        }}
      />
      {focused && saveState !== "idle" && (
        <div className="qb-note-status" role="status">
          {saveState === "saving" ? "正在保存正文…" : "正文已自动保存"}
        </div>
      )}
      {!draft.trim() && (
        <div className="qb-note-status" role="status">正文不能为空</div>
      )}
    </div>
  );
}

/**
 * 统一的思考详情阅读视图（待批阅 & 全部记录共用）
 * 方案 B「零剧透白纸 · 视角轻切换」：
 * - 首屏 0% AI 剧透：元信息 -> 用户原始想法 -> 轻纸现场贴条 -> 安静留白手写批注区
 * - 底部停靠极轻 AI 折叠胶囊（Space 一键切换），展开后以分段 Tab 切换核心线索与各视角模块
 */
export function QuestionDetailContent({
  recordKey,
  rawInput,
  userNote,
  restoredQuestion,
  hookSentence,
  coreInsights,
  modules,
  topicTags,
  contextText,
  imagePath,
  sourceApp,
  sourceTitle,
  sourceAnchor,
  createdAt,
  metaPrefix,
  emptyNotice,
  modulesExpanded,
  onToggleModules,
  showSpaceShortcut = false,
  onOpenAnchor,
  onSaveBeaconText,
  onSaveUserNote,
  onReanalyzeWithHint,
  activeTagQuery,
  onClickTag,
}: QuestionDetailContentProps) {
  const [showFullContext, setShowFullContext] = useState(false);
  const [activeAiTab, setActiveAiTab] = useState<AiTabKey>("core");
  const [hintOpen, setHintOpen] = useState(false);
  const [hintDraft, setHintDraft] = useState("");
  const [submittingHint, setSubmittingHint] = useState(false);
  const [imageDataUrl, setImageDataUrl] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    if (!imagePath) {
      setImageDataUrl(null);
      setLightboxOpen(false);
      return;
    }
    let active = true;
    void ipc
      .getBeaconImageDataUrl(recordKey)
      .then((url) => {
        if (active) setImageDataUrl(url);
      })
      .catch(() => {
        if (active) setImageDataUrl(null);
      });
    return () => {
      active = false;
    };
  }, [imagePath, recordKey]);

  useEffect(() => {
    if (!lightboxOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setLightboxOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [lightboxOpen]);

  useEffect(() => {
    if (!modulesExpanded) {
      setActiveAiTab("core");
      setHintOpen(false);
    }
  }, [modulesExpanded]);

  const handleSubmitHint = async () => {
    if (!onReanalyzeWithHint || submittingHint) return;
    const cleaned = hintDraft.trim();
    if (!cleaned) return;
    setSubmittingHint(true);
    try {
      await onReanalyzeWithHint(cleaned);
      setHintDraft("");
      setHintOpen(false);
    } finally {
      setSubmittingHint(false);
    }
  };

  const hasImage = Boolean(imagePath);
  const primaryTitle = getPrimaryQuestionTitle(rawInput, restoredQuestion, contextText, hasImage);
  const flagBadge = getFlagBadgeLabel(rawInput, contextText, hasImage);
  const aiSubQuestion = getAiSubQuestion(rawInput, restoredQuestion);
  const sourceName = formatSourceName(sourceTitle, sourceApp);
  const trimmedContext = contextText?.trim() ?? "";
  const isLongContext =
    trimmedContext.length > CONTEXT_COLLAPSE_THRESHOLD || trimmedContext.includes("\n");
  const activeModule: PerspectiveModule | null =
    typeof activeAiTab === "number" ? (modules[activeAiTab] ?? null) : null;

  return (
    <div className="flex flex-1 flex-col select-text">
      {/* 上半白纸主区：先 100% 面对自己的原话、现场与此刻想法 */}
      <div className="flex flex-col">
        {/* 顶部极简单行元信息（状态/进度 · 来源 · 回跳原文 · 时间） */}
        <div
          className="mb-5 flex items-center justify-between gap-3 text-[12px]"
          style={{ color: "var(--text-muted)" }}
        >
          <div className="flex min-w-0 items-center gap-2">
            {metaPrefix}
            {metaPrefix && <span className="opacity-45">·</span>}
            <span className="truncate" title={sourceName}>
              {sourceName}
            </span>
            {flagBadge && (
              <span
                className="shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                style={{
                  backgroundColor: "var(--bg-subtle)",
                  color: "var(--text-secondary)",
                }}
              >
                {flagBadge}
              </span>
            )}
            {sourceAnchor && (
              <button
                type="button"
                onClick={() => onOpenAnchor(sourceAnchor)}
                title={`打开来源：${sourceAnchor}`}
                className="qb-transition inline-flex shrink-0 cursor-pointer items-center gap-0.5 border-0 bg-transparent p-0 text-[11.5px] font-medium hover:opacity-80"
                style={{ color: "var(--accent-beacon)" }}
              >
                <span>打开原文</span>
                <ExternalLink size={11} />
              </button>
            )}
          </div>
          <span className="shrink-0 tabular-nums">{formatContextTime(createdAt)}</span>
        </div>

        {/* L1：绝对主视觉 —— 用户自己的原始想法 */}
        <BeaconTextEditor
          title={primaryTitle}
          onSave={(text) => onSaveBeaconText(recordKey, text)}
        />

        {/* L2：情境记忆轻纸贴条（左文右图，0.5 秒唤起当时视觉与文字现场） */}
        {(trimmedContext.length > 0 || Boolean(imageDataUrl)) && (
          <div
            className="mt-4 flex items-start justify-between gap-3.5 rounded-[10px] px-3.5 py-2.5"
            style={{ backgroundColor: "var(--bg-subtle-soft)" }}
          >
            <div className="min-w-0 flex-1">
              {trimmedContext.length > 0 ? (
                <>
                  <div
                    className={`text-[12.5px] leading-[1.68] whitespace-pre-wrap ${
                      !showFullContext && isLongContext ? "line-clamp-2" : ""
                    }`}
                    style={{ color: "var(--text-secondary)" }}
                  >
                    “{trimmedContext}”
                  </div>
                  {isLongContext && (
                    <button
                      type="button"
                      onClick={() => setShowFullContext((v) => !v)}
                      className="qb-transition mt-1 inline-flex cursor-pointer items-center gap-0.5 border-0 bg-transparent p-0 text-[11px] font-medium hover:opacity-85"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <span>
                        {showFullContext
                          ? "收起现场片段"
                          : `展开全部现场（${trimmedContext.length} 字）`}
                      </span>
                      {showFullContext ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                    </button>
                  )}
                </>
              ) : (
                <div className="space-y-0.5 text-[12px]" style={{ color: "var(--text-secondary)" }}>
                  <div className="font-medium" style={{ color: "var(--text-muted)" }}>
                    捕获现场画面
                  </div>
                  <div>已附带当时的屏幕画面，点击右侧缩略图可放大查看细节。</div>
                </div>
              )}
            </div>

            {imageDataUrl && (
              <button
                type="button"
                aria-label="放大查看现场截图"
                title="点击放大查看现场截图"
                onClick={() => setLightboxOpen(true)}
                className="qb-transition group relative h-[66px] w-[114px] shrink-0 cursor-pointer overflow-hidden rounded-[8px] border p-0.5 hover:opacity-95"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-hairline)",
                }}
              >
                <img
                  src={imageDataUrl}
                  alt="现场截图缩略图"
                  className="h-full w-full rounded-[6px] object-cover"
                />
                <span
                  className="pointer-events-none absolute right-1 bottom-1 rounded px-1.5 py-[1px] text-[10px] font-medium text-white opacity-80 group-hover:opacity-100"
                  style={{ backgroundColor: "rgba(28, 25, 23, 0.72)" }}
                >
                  放大
                </span>
              </button>
            )}
          </div>
        )}

        {lightboxOpen && imageDataUrl && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="现场截图原图预览"
            onClick={() => setLightboxOpen(false)}
            className="fixed inset-0 z-50 flex items-center justify-center p-6"
            style={{ backgroundColor: "rgba(18, 17, 15, 0.74)" }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="flex max-h-[86vh] max-w-[88vw] flex-col gap-2.5 rounded-[14px] border p-3 shadow-2xl"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-float)",
              }}
            >
              <div className="flex items-center justify-between gap-4 text-[12px]">
                <span className="truncate font-medium" style={{ color: "var(--text-secondary)" }}>
                  现场截图 · {sourceName}
                </span>
                <button
                  type="button"
                  aria-label="关闭截图预览"
                  onClick={() => setLightboxOpen(false)}
                  className="qb-transition inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent hover:opacity-80"
                  style={{ color: "var(--text-muted)" }}
                >
                  <X size={14} />
                </button>
              </div>
              <img
                src={imageDataUrl}
                alt="现场截图原图"
                className="max-h-[76vh] max-w-[84vw] rounded-[8px] object-contain"
              />
            </div>
          </div>
        )}

        {/* L3：个人想法 / 批注（大块安静白纸手写区，始终排在 AI 之前） */}
        {onSaveUserNote && (
          <MarkdownNoteEditor
            value={userNote ?? ""}
            onSave={onSaveUserNote}
            onOpenLink={onOpenAnchor}
          />
        )}
      </div>

      {/* 下半区：收起态底部优雅停靠留白，展开态紧随自然排布避免把面板顶到底栏 */}
      <div className={modulesExpanded ? "mt-5" : "mt-auto pt-8"}>
        {hookSentence ? (
          <div className="flex flex-col">
            {/* 折叠胶囊触发行 */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={onToggleModules}
                className="qb-transition inline-flex cursor-pointer items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] font-medium hover:opacity-90"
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
                <span>{modulesExpanded ? "收起 AI 辅助线索" : "查看 AI 辅助线索"}</span>
                {!modulesExpanded && modules.length > 0 && (
                  <span className="text-[11px] opacity-65">· {modules.length} 个视角</span>
                )}
                {showSpaceShortcut && (
                  <span
                    className="qb-mono ml-0.5 rounded-[5px] px-1.5 py-[1px] text-[10.5px]"
                    style={{
                      backgroundColor: "var(--bg-canvas)",
                      color: "var(--text-muted)",
                      border: "1px solid var(--border-hairline)",
                    }}
                  >
                    Space
                  </span>
                )}
              </button>

              {modulesExpanded && onReanalyzeWithHint && (
                <button
                  type="button"
                  onClick={() => setHintOpen((v) => !v)}
                  className="qb-transition inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[11.5px] font-medium hover:opacity-85"
                  style={{ color: "var(--text-muted)" }}
                >
                  <RefreshCw size={11} />
                  <span>{hintOpen ? "收起补充" : "理解跑偏？补词重算"}</span>
                </button>
              )}
            </div>

            {/* 展开态：原地补词重算输入框 + 分段 Tab 参考区 */}
            {modulesExpanded && (
              <div
                className="mt-3 pt-3.5"
                style={{ borderTop: "1px solid var(--border-hairline)" }}
              >
                {hintOpen && onReanalyzeWithHint && (
                  <div
                    className="mb-3 flex items-center gap-2 rounded-[8px] px-2.5 py-2"
                    style={{
                      backgroundColor: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                    }}
                  >
                    <input
                      type="text"
                      autoFocus
                      value={hintDraft}
                      onChange={(e) => setHintDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleSubmitHint();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setHintOpen(false);
                        }
                      }}
                      placeholder="补充一句背景或关键词，回车让 AI 重新整理..."
                      className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] outline-none select-text"
                      style={{ color: "var(--text-primary)" }}
                    />
                    <button
                      type="button"
                      disabled={!hintDraft.trim() || submittingHint}
                      onClick={() => void handleSubmitHint()}
                      className="qb-transition shrink-0 cursor-pointer rounded-[6px] border-0 px-2.5 py-1 text-[11.5px] font-medium disabled:cursor-default disabled:opacity-45"
                      style={{ backgroundColor: "var(--accent-beacon)", color: "#fff" }}
                    >
                      {submittingHint ? "提交中..." : "重新整理"}
                    </button>
                  </div>
                )}

                {/* 分段 Tab 导航栏（有多个视角时展示切换栏；极简提醒模式隐藏多余 Tab 栏） */}
                {modules.length > 0 && (
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1 text-[12px]">
                      <button
                        type="button"
                        onClick={() => setActiveAiTab("core")}
                        className="qb-transition cursor-pointer rounded-[7px] border-0 px-2.5 py-1 font-medium"
                        style={{
                          backgroundColor:
                            activeAiTab === "core" ? "var(--bg-subtle)" : "transparent",
                          color:
                            activeAiTab === "core"
                              ? "var(--text-primary)"
                              : "var(--text-muted)",
                        }}
                      >
                        核心线索
                      </button>

                      {modules.map((mod, idx) => {
                        const isActive = activeAiTab === idx;
                        const isChallenge = mod.kind === "challenge";
                        return (
                          <button
                            key={`${mod.kind}-${idx}`}
                            type="button"
                            onClick={() => setActiveAiTab(idx)}
                            className="qb-transition cursor-pointer rounded-[7px] border-0 px-2.5 py-1 font-medium"
                            style={{
                              backgroundColor: isActive ? "var(--bg-subtle)" : "transparent",
                              color: isActive
                                ? isChallenge
                                  ? "var(--accent-challenge)"
                                  : "var(--text-primary)"
                                : "var(--text-muted)",
                            }}
                          >
                            {mod.label}
                          </button>
                        );
                      })}
                    </div>

                    <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      仅供参考
                    </span>
                  </div>
                )}

                {/* Tab 内容面板（紧凑轻量，不拉长整屏瀑布） */}
                <div
                  className="rounded-[10px] px-4 py-3.5 text-[13px] leading-[1.7]"
                  style={{
                    backgroundColor: "var(--bg-subtle-soft)",
                    color: "var(--text-secondary)",
                  }}
                >
                  {activeAiTab === "core" || !activeModule ? (
                    <div className="flex flex-col gap-2.5">
                      {aiSubQuestion && (
                        <div className="text-[12px] leading-[1.55]" style={{ color: "var(--text-muted)" }}>
                          切入点：{aiSubQuestion}
                        </div>
                      )}
                      <p
                        className="m-0 text-[14px] font-medium leading-[1.65]"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {hookSentence}
                      </p>
                      {coreInsights.length > 0 && (
                        <ul
                          className="m-0 flex list-disc flex-col gap-1.5 pl-4 text-[13px] leading-[1.68]"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {coreInsights.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      )}
                      {topicTags.length > 0 && (
                        <div className="mt-1 flex flex-wrap gap-x-2.5 gap-y-1">
                          {topicTags.map((tag, idx) => {
                            const normalizedTag = tag.trim().toLowerCase();
                            const isActive =
                              Boolean(activeTagQuery) &&
                              activeTagQuery!.trim().toLowerCase() === normalizedTag;
                            if (!onClickTag) {
                              return (
                                <span
                                  key={idx}
                                  className="text-[11px]"
                                  style={{ color: "var(--text-muted)" }}
                                >
                                  #{tag}
                                </span>
                              );
                            }
                            return (
                              <button
                                key={idx}
                                type="button"
                                data-topic-tag={tag}
                                data-active={isActive ? "true" : "false"}
                                aria-pressed={isActive}
                                title={
                                  isActive
                                    ? `取消按「${tag}」筛选`
                                    : `在全部记录中搜索「${tag}」`
                                }
                                onClick={() => onClickTag(tag)}
                                className="qb-topic-tag"
                              >
                                <span className="qb-topic-tag-hash" aria-hidden="true">
                                  #
                                </span>
                                <span>{tag}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div
                      className="pl-3"
                      style={{
                        borderLeft:
                          activeModule.kind === "challenge"
                            ? "2px solid var(--accent-challenge)"
                            : "2px solid var(--accent-beacon)",
                      }}
                    >
                      <div
                        className="mb-1 text-[12px] font-semibold"
                        style={{
                          color:
                            activeModule.kind === "challenge"
                              ? "var(--accent-challenge)"
                              : "var(--text-primary)",
                        }}
                      >
                        {activeModule.label}
                      </div>
                      <div className="whitespace-pre-wrap">{activeModule.content}</div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          emptyNotice
        )}
      </div>
    </div>
  );
}
