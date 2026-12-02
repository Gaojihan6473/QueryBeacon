import type { BeaconStatus } from "../../shared/types";
import { STATUS_META } from "./helpers";

interface StatusDotProps {
  status: BeaconStatus;
  size?: number;
  colorOverride?: string;
}

/** 方案 A 语义圆点：需关注/已沉淀为实心点，已阅/自动归档为空心圆环 */
export function StatusDot({ status, size = 5.5, colorOverride }: StatusDotProps) {
  const meta = STATUS_META[status] ?? STATUS_META.archived;
  const color = colorOverride ?? meta.dot;

  return (
    <span
      aria-hidden="true"
      className="inline-block shrink-0 rounded-full"
      style={
        meta.hollowDot
          ? {
              width: `${size}px`,
              height: `${size}px`,
              border: `1.5px solid ${color}`,
              boxSizing: "border-box",
            }
          : {
              width: `${size}px`,
              height: `${size}px`,
              backgroundColor: color,
            }
      }
    />
  );
}

interface StatusBadgeProps {
  status: BeaconStatus;
  variant: "compact" | "detail" | "quiet";
}

/** 统一状态徽章：compact 用于左侧列表，quiet 用于右侧详情标签行极轻无框态，detail 保留圆角印章态 */
export function StatusBadge({ status, variant }: StatusBadgeProps) {
  const meta = STATUS_META[status] ?? STATUS_META.archived;

  if (variant === "quiet") {
    return (
      <span
        title={meta.hint}
        className="inline-flex shrink-0 items-center gap-[5px] rounded-[6px] px-2 py-[2px] text-[11.5px] font-medium leading-[1.35]"
        style={{
          backgroundColor: meta.bg,
          color: meta.color,
        }}
      >
        <StatusDot status={status} size={5.5} />
        <span>{meta.label}</span>
      </span>
    );
  }

  if (variant === "compact") {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-[4.5px] rounded-[5px] px-[6px] py-[1px] text-[10.5px] font-medium leading-[1.4]"
        style={{
          backgroundColor: meta.bg,
          color: meta.color,
          border: `1px solid ${meta.border}`,
        }}
      >
        <StatusDot status={status} size={5} />
        <span>{meta.label}</span>
      </span>
    );
  }

  return (
    <span
      title={meta.hint}
      className="inline-flex shrink-0 items-center gap-[6px] rounded-full px-2.5 py-[2.5px] text-[11.5px] font-semibold leading-[1.35]"
      style={{
        backgroundColor: meta.bg,
        color: meta.color,
        border: `1px solid ${meta.border}`,
      }}
    >
      <StatusDot status={status} size={6} />
      <span>{meta.label}</span>
    </span>
  );
}
