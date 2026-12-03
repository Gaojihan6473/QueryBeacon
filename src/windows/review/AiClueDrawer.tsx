import { ArrowUpRight, RefreshCw } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PerspectiveModule } from "../../shared/types";
import { getAiSubQuestion } from "./helpers";

type AiTabKey = "core" | number;

interface AiClueDrawerProps {
  id?: string;
  expanded: boolean;
  centered?: boolean;
  rawInput: string;
  restoredQuestion?: string | null;
  hookSentence: string;
  coreInsights: string[];
  modules: PerspectiveModule[];
  onHeightChange?: (height: number) => void;
  onRequestClose?: () => void;
  onReanalyzeWithHint?: (hint: string) => Promise<void>;
  onEscapeToAi?: () => void;
  escapeTargetName?: string;
}

/**
 * 紧贴详情底栏上沿的实体底部半窗（待批阅 & 全部记录共用）
 * - 方案 A「去盒化 · 轻纸笺」：直接印在微抬升纸面上，字号降尺退居轻参考配角
 * - 纯 GPU 合成层 translate3d(0, 100% <-> 0, 0) 自下而上抽出 / 自上而下推回
 * - 点击抽屉外任意区域（排除底栏 AI 线索开关本身）自动平滑收起
 */
export function AiClueDrawer({
  id,
  expanded,
  centered = false,
  rawInput,
  restoredQuestion,
  hookSentence,
  coreInsights,
  modules,
  onHeightChange,
  onRequestClose,
  onReanalyzeWithHint,
  onEscapeToAi,
  escapeTargetName,
}: AiClueDrawerProps) {
  const [activeAiTab, setActiveAiTab] = useState<AiTabKey>("core");
  const [hintOpen, setHintOpen] = useState(false);
  const [hintDraft, setHintDraft] = useState("");
  const [submittingHint, setSubmittingHint] = useState(false);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const panelInnerRef = useRef<HTMLDivElement | null>(null);
  const hintInnerRef = useRef<HTMLDivElement | null>(null);
  const hintInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const inner = panelInnerRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (inner) {
      inner.inert = !expanded;
    }

    if (!expanded && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setActiveAiTab("core");
      setHintOpen(false);
    }
  }, [expanded]);

  useEffect(() => {
    if (!expanded || !onRequestClose) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (drawerRef.current?.contains(target)) return;
      if (target.closest('[data-ai-trigger="ready"]')) return;
      onRequestClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [expanded, onRequestClose]);

  useLayoutEffect(() => {
    if (!onHeightChange) return;
    if (!expanded) {
      onHeightChange(0);
      return;
    }
    const node = drawerRef.current;
    if (!node) return;
    const sync = () => onHeightChange(Math.ceil(node.getBoundingClientRect().height));
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => {
      observer.disconnect();
      onHeightChange(0);
    };
  }, [expanded, onHeightChange]);

  useEffect(() => {
    const inner = hintInnerRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (inner) {
      inner.inert = !hintOpen;
    }
    if (hintOpen && expanded) {
      const frame = window.requestAnimationFrame(() => {
        hintInputRef.current?.focus({ preventScroll: true });
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [hintOpen, expanded]);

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

  const aiSubQuestion = getAiSubQuestion(rawInput, restoredQuestion);
  const activeModule: PerspectiveModule | null =
    typeof activeAiTab === "number" ? (modules[activeAiTab] ?? null) : null;

  return (
    <div
      ref={drawerRef}
      id={id}
      data-ai-disclosure="true"
      data-expanded={expanded ? "true" : "false"}
      className="qb-ai-drawer select-text"
      onTransitionEnd={(event) => {
        if (
          event.target === event.currentTarget &&
          event.propertyName === "transform" &&
          !expanded
        ) {
          setActiveAiTab("core");
          setHintOpen(false);
        }
      }}
    >
      <div
        ref={panelInnerRef}
        aria-hidden={!expanded}
        className="qb-ai-drawer-sheet"
      >
        <div className={`w-full px-8 pt-2.5 pb-2 ${centered ? "mx-auto max-w-[640px]" : ""}`}>
          {/* 顶栏收口：左侧下划线轻 Tab（或核心线索标题），右侧极简操作 */}
          {(modules.length > 0 || onReanalyzeWithHint || onEscapeToAi) && (
            <div
              className="flex flex-wrap items-end justify-between gap-2 border-b"
              style={{ borderColor: "var(--border-hairline-soft)" }}
            >
              <div className="flex flex-wrap items-center gap-4 text-[11.5px]">
                {modules.length > 0 ? (
                  <>
                    <button
                      type="button"
                      data-active={activeAiTab === "core" ? "true" : undefined}
                      onClick={() => setActiveAiTab("core")}
                      className="qb-ai-tab"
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
                          data-active={isActive ? "true" : undefined}
                          data-tone={isChallenge ? "challenge" : undefined}
                          onClick={() => setActiveAiTab(idx)}
                          className="qb-ai-tab"
                        >
                          {mod.label}
                        </button>
                      );
                    })}
                  </>
                ) : (
                  <span
                    className="pt-1 pb-2 text-[11.5px] font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    核心线索
                  </span>
                )}
              </div>

              {(onReanalyzeWithHint || onEscapeToAi) && (
                <div className="flex shrink-0 items-center gap-1 pb-1.5">
                  {onReanalyzeWithHint && (
                    <button
                      type="button"
                      onClick={() => setHintOpen((v) => !v)}
                      title="理解跑偏？补充一句背景词让 AI 重算"
                      className="qb-btn-ghost-muted inline-flex cursor-pointer items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium"
                      style={
                        hintOpen
                          ? {
                              backgroundColor: "var(--status-ready-bg)",
                              color: "var(--status-ready-fg)",
                            }
                          : undefined
                      }
                    >
                      <RefreshCw size={10.5} />
                      <span>{hintOpen ? "收起" : "补词重算"}</span>
                    </button>
                  )}
                  {onEscapeToAi && (
                    <button
                      type="button"
                      title={`携带原文、你的批注与线索，在 ${escapeTargetName ?? "外部 AI"} 中继续追问`}
                      onClick={onEscapeToAi}
                      className="qb-btn-ghost-muted inline-flex cursor-pointer items-center gap-0.5 rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium"
                    >
                      <span>去问 AI</span>
                      <ArrowUpRight size={11} />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 原地补词重算输入框（平滑展开/收起） */}
          {onReanalyzeWithHint && (
            <div
              data-open={hintOpen ? "true" : "false"}
              className="qb-ai-hint-disclosure"
            >
              <div className="min-h-0 overflow-hidden">
                <div
                  ref={hintInnerRef}
                  aria-hidden={!hintOpen}
                  className="qb-ai-hint-inner mt-2.5 flex items-center gap-2 rounded-[8px] px-2.5 py-1.5"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    border: "1px solid var(--border-hairline)",
                  }}
                >
                  <input
                    ref={hintInputRef}
                    type="text"
                    value={hintDraft}
                    onChange={(e) => setHintDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleSubmitHint();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        setHintOpen(false);
                      }
                    }}
                    placeholder="补充一句背景或关键词，回车重新整理..."
                    className="min-w-0 flex-1 border-0 bg-transparent text-[12px] outline-none select-text"
                    style={{ color: "var(--text-primary)" }}
                  />
                  <button
                    type="button"
                    disabled={!hintDraft.trim() || submittingHint}
                    onClick={() => void handleSubmitHint()}
                    className="qb-transition shrink-0 cursor-pointer rounded-[6px] border-0 px-2 py-0.5 text-[11px] font-medium disabled:cursor-default disabled:opacity-45"
                    style={{ backgroundColor: "var(--accent-beacon)", color: "#fff" }}
                  >
                    {submittingHint ? "提交中..." : "重算"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 去盒化轻纸笺内容区（超出上限时内部滚动） */}
          <div className="max-h-[min(36vh,260px)] overflow-y-auto pt-3 pb-1.5">
            {activeAiTab === "core" || !activeModule ? (
              <div className="flex flex-col gap-2">
                {aiSubQuestion && (
                  <div
                    className="pl-2.5 text-[11.5px] leading-[1.5]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    切入点：{aiSubQuestion}
                  </div>
                )}
                <p className="qb-ai-hook m-0 text-[12.8px] font-medium leading-[1.58]">
                  {hookSentence}
                </p>
                {coreInsights.length > 0 && (
                  <ul className="qb-ai-insights m-0 flex list-none flex-col gap-1.5 pl-2.5">
                    {coreInsights.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <div
                className="relative pl-2.5"
                style={{
                  borderLeft:
                    activeModule.kind === "challenge"
                      ? "2px solid var(--accent-challenge)"
                      : "2px solid var(--clip-spine)",
                }}
              >
                <div
                  className="mb-1 text-[11.5px] font-semibold"
                  style={{
                    color:
                      activeModule.kind === "challenge"
                        ? "var(--accent-challenge)"
                        : "var(--text-primary)",
                  }}
                >
                  {activeModule.label}
                </div>
                <div
                  className="text-[12.2px] leading-[1.64] whitespace-pre-wrap"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {activeModule.content}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
