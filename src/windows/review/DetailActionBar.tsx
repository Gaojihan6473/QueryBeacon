import { ChevronUp, Loader2, RefreshCw, Sparkles } from "lucide-react";
import type { ReactNode } from "react";

export type DetailAiTriggerState =
  | {
      kind: "ready";
      expanded: boolean;
      onToggle: () => void;
      controlsId?: string;
    }
  | {
      kind: "generate";
      label?: string;
      tooltip: string;
      disabled?: boolean;
      onClick: () => void;
    }
  | {
      kind: "loading";
      tooltip?: string;
    }
  | {
      kind: "failed";
      disabled?: boolean;
      onRetry: () => void;
    }
  | {
      kind: "needs_vision";
      onOpenSettings: () => void;
    }
  | {
      kind: "needs_api_key";
      onOpenSettings: () => void;
    };

function DetailAiTrigger({
  state,
  alignTooltipRight = false,
}: {
  state: DetailAiTriggerState;
  alignTooltipRight?: boolean;
}) {
  const tooltipAlign = alignTooltipRight ? "right" : undefined;

  if (state.kind === "ready") {
    return (
      <button
        type="button"
        aria-expanded={state.expanded}
        aria-controls={state.controlsId}
        data-ai-trigger="ready"
        data-active={state.expanded ? "true" : undefined}
        onClick={state.onToggle}
        className="qb-ai-trigger"
      >
        <span
          aria-hidden="true"
          className="inline-block h-[5.5px] w-[5.5px] shrink-0 rounded-full"
          style={{ backgroundColor: "var(--accent-beacon)" }}
        />
        <span>AI线索</span>
        <ChevronUp
          size={11.5}
          aria-hidden="true"
          className={`qb-capture-selection-chevron -ml-0.5 shrink-0 opacity-70 ${
            state.expanded ? "rotate-180" : ""
          }`}
        />
      </button>
    );
  }

  if (state.kind === "failed") {
    return (
      <button
        type="button"
        disabled={state.disabled}
        data-ai-trigger="failed"
        data-tone="danger"
        data-tooltip="AI 整理失败，点击重新整理"
        data-tooltip-align={tooltipAlign}
        onClick={state.onRetry}
        className="qb-ai-trigger"
      >
        <RefreshCw size={12} className="shrink-0" />
        <span>重新整理</span>
      </button>
    );
  }

  if (state.kind === "generate") {
    return (
      <button
        type="button"
        disabled={state.disabled}
        data-ai-trigger="generate"
        data-tooltip={state.tooltip}
        data-tooltip-align={tooltipAlign}
        onClick={state.onClick}
        className="qb-ai-trigger"
      >
        <Sparkles
          size={12}
          className="shrink-0"
          style={{ color: "var(--accent-beacon)" }}
        />
        <span>{state.label ?? "生成线索"}</span>
      </button>
    );
  }

  if (state.kind === "loading") {
    return (
      <span
        role="status"
        data-ai-trigger="loading"
        data-static="true"
        data-tooltip={state.tooltip ?? "后台正在整理核心线索与拓展视角"}
        data-tooltip-align={tooltipAlign}
        className="qb-ai-trigger"
      >
        <Loader2
          size={12}
          className="shrink-0 animate-spin"
          style={{ color: "var(--accent-beacon)" }}
        />
        <span>整理中</span>
      </span>
    );
  }

  if (state.kind === "needs_vision") {
    return (
      <button
        type="button"
        data-ai-trigger="needs_vision"
        data-tooltip="纯图记录需视觉模型分析，点击检查模型设置"
        data-tooltip-align={tooltipAlign}
        onClick={state.onOpenSettings}
        className="qb-ai-trigger"
      >
        <span
          aria-hidden="true"
          className="inline-block h-[5.5px] w-[5.5px] shrink-0 rounded-full"
          style={{ backgroundColor: "var(--accent-beacon)" }}
        />
        <span>需视觉模型</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      data-ai-trigger="needs_api_key"
      data-muted="true"
      data-tooltip="未配置 AI，暂以本地记录模式运行，点击去设置开启"
      data-tooltip-align={tooltipAlign}
      onClick={state.onOpenSettings}
      className="qb-ai-trigger"
    >
      <span
        aria-hidden="true"
        className="inline-block h-[5px] w-[5px] shrink-0 rounded-full opacity-55"
        style={{ backgroundColor: "var(--text-muted)" }}
      />
      <span>开启AI</span>
    </button>
  );
}

interface DetailActionBarProps {
  left: ReactNode;
  aiTrigger?: DetailAiTriggerState | null;
  right?: ReactNode;
  centered?: boolean;
}

/**
 * 详情页统一的 B2 无外框纸面底栏（待批阅 & 全部记录共用）
 * - 取消通栏硬横线，以柔和纸色渐隐衔接正文，左右 32px 与正文基准线严格齐平
 * - 右侧采用 C1 融合排布：无框 AI 线索触发器 + 极细发丝竖线 + 终态决策按钮
 */
export function DetailActionBar({
  left,
  aiTrigger,
  right,
  centered = false,
}: DetailActionBarProps) {
  const hasRight = Boolean(right);
  const drawerOpen = aiTrigger?.kind === "ready" && aiTrigger.expanded;

  return (
    <footer
      data-drawer-open={drawerOpen ? "true" : undefined}
      className="qb-detail-footer shrink-0 px-8 pt-2.5 pb-4 text-[12px]"
    >
      <div
        className={`flex w-full flex-wrap items-center justify-between gap-3 ${
          centered ? "mx-auto max-w-[640px]" : ""
        }`}
      >
        <div className="flex items-center gap-1">{left}</div>
        <div className="flex items-center gap-2">
          {aiTrigger && (
            <DetailAiTrigger state={aiTrigger} alignTooltipRight={!hasRight} />
          )}
          {aiTrigger && hasRight && (
            <span
              aria-hidden="true"
              className="mx-0.5 inline-block h-[14px] w-[1px] shrink-0 bg-[var(--border-hairline)]"
            />
          )}
          {right}
        </div>
      </div>
    </footer>
  );
}

interface ActionIconButtonProps {
  label: string;
  tooltip?: string;
  tooltipAlign?: "center" | "left";
  tone?: "default" | "danger";
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}

export function ActionIconButton({
  label,
  tooltip,
  tooltipAlign = "center",
  tone = "default",
  active = false,
  disabled = false,
  onClick,
  children,
}: ActionIconButtonProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={label}
      data-tooltip={tooltip ?? label}
      data-tooltip-align={tooltipAlign}
      data-tone={tone}
      data-active={active ? "true" : undefined}
      onClick={onClick}
      className="qb-icon-action"
    >
      {children}
    </button>
  );
}

interface ActionTextButtonProps {
  label: string;
  tooltip?: string;
  tooltipAlign?: "center" | "left";
  tone?: "default" | "danger";
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  icon: ReactNode;
}

/** 左区轻工具图文按钮（如复制、导出），共享 qb-icon-action 交互与悬浮提示契约 */
export function ActionTextButton({
  label,
  tooltip,
  tooltipAlign = "center",
  tone = "default",
  active = false,
  disabled = false,
  onClick,
  icon,
}: ActionTextButtonProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={label}
      data-tooltip={tooltip ?? label}
      data-tooltip-align={tooltipAlign}
      data-tone={tone}
      data-active={active ? "true" : undefined}
      onClick={onClick}
      className="qb-icon-action !w-auto gap-1.5 px-2 text-[12px] font-medium"
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}
