import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ipc } from "../shared/ipc";
import { applyTheme, subscribeSystemTheme } from "../shared/theme";
import type { EdgeStatePayload, ThemeMode } from "../shared/types";

const INITIAL_EDGE_STATE: EdgeStatePayload = {
  visualState: "idle",
  readyCount: 0,
  estimatedMinutes: 0,
  capturePaused: false,
};

const DRAG_THRESHOLD_PX = 4;

export function EdgeWindow() {
  const [edgeState, setEdgeState] = useState<EdgeStatePayload>(INITIAL_EDGE_STATE);
  const [flashing, setFlashing] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [themeMode, setThemeMode] = useState<ThemeMode>("system");

  const pointerActiveRef = useRef(false);
  const didDragRef = useRef(false);
  const startYRef = useRef(0);
  const rafPendingRef = useRef(false);

  useEffect(() => {
    applyTheme(themeMode);
    return subscribeSystemTheme(themeMode, () => {});
  }, [themeMode]);

  useEffect(() => {
    let active = true;
    let flashTimer: number | undefined;

    void ipc.getEdgeState().then((s) => {
      if (active) setEdgeState(s);
    });
    void ipc.getSettings().then((s) => {
      if (active) setThemeMode(s.theme);
    });

    const unlistenPromises = [
      ipc.onEdgeState((state) => {
        if (active) {
          setEdgeState(state);
        }
      }),
      ipc.onCaptureFlash(() => {
        if (!active) return;
        setFlashing(false);
        window.requestAnimationFrame(() => {
          if (active) setFlashing(true);
        });
        window.clearTimeout(flashTimer);
        flashTimer = window.setTimeout(() => {
          if (active) setFlashing(false);
        }, 620);
      }),
      ipc.onEdgeHover((isHovered) => {
        if (active) setHovered(isHovered);
      }),
      ipc.onEdgeCaptureOpen((isOpen) => {
        if (active) {
          setCaptureOpen(isOpen);
          if (isOpen) {
            setHovered(false);
          }
        }
      }),
      ipc.onThemeChanged((nextTheme) => {
        if (active) setThemeMode(nextTheme);
      }),
    ];

    return () => {
      active = false;
      window.clearTimeout(flashTimer);
      void Promise.all(unlistenPromises).then((fns) => fns.forEach((fn) => fn()));
    };
  }, []);

  const isRevealed = edgeState.visualState === "revealed" && edgeState.readyCount > 0;
  const isLit = isRevealed && !edgeState.capturePaused;
  const showBubble = isLit && hovered && !dragging && !captureOpen;
  const orbCount = isLit ? Math.min(3, Math.max(1, edgeState.readyCount)) : 0;
  const showAmberBeam = !edgeState.capturePaused && (isLit || flashing);
  const showSubtleHoverBeam = !edgeState.capturePaused && !showAmberBeam && (hovered || dragging);

  const handleOpenReview = () => {
    void ipc.openReviewWindow("review");
  };

  const handleTabPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || captureOpen) return;
    e.preventDefault();
    pointerActiveRef.current = true;
    didDragRef.current = false;
    startYRef.current = e.clientY;
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleTabPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (!pointerActiveRef.current) return;

    if (!didDragRef.current) {
      if (Math.abs(e.clientY - startYRef.current) < DRAG_THRESHOLD_PX) {
        return;
      }
      didDragRef.current = true;
      setDragging(true);
      void ipc.beginEdgeDrag();
    }

    if (!rafPendingRef.current) {
      rafPendingRef.current = true;
      window.requestAnimationFrame(() => {
        rafPendingRef.current = false;
        if (pointerActiveRef.current && didDragRef.current) {
          void ipc.updateEdgeDrag();
        }
      });
    }
  };

  const finishTabPointer = (e: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    if (!pointerActiveRef.current) return;
    pointerActiveRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const wasDragging = didDragRef.current;
    didDragRef.current = false;

    if (wasDragging) {
      setDragging(false);
      void ipc.endEdgeDrag();
      return;
    }

    if (!cancelled) {
      void ipc.openCaptureFromEdge();
    }
  };

  const tabWidth = isLit
    ? dragging
      ? 51
      : hovered
        ? 49
        : 34
    : dragging
      ? 44
      : hovered
        ? 42
        : 26;

  return (
    <div className="relative flex h-full w-full items-center justify-end pr-0">
      {/* 仅开灯待阅时在悬停后柔和滑出的快捷批阅胶囊，其余时段收起态保持纯粹零打扰 */}
      <button
        type="button"
        onClick={handleOpenReview}
        className={`qb-transition mr-2.5 flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[12px] font-medium ${
          showBubble
            ? "pointer-events-auto translate-x-0 opacity-100"
            : "pointer-events-none translate-x-1.5 opacity-0"
        }`}
        style={{
          backgroundColor: "var(--bg-elevated)",
          color: "var(--text-primary)",
          border: "1px solid var(--border-float)",
          boxShadow: "var(--shadow-bubble)",
        }}
      >
        <span
          className="inline-block h-1.5 w-1.5 rounded-full"
          style={{ backgroundColor: "var(--dock-orb)" }}
        />
        <span>
          {edgeState.readyCount} 条待批阅 · 约 {Math.max(1, edgeState.estimatedMinutes)} 分钟
        </span>
      </button>

      {/* 右缘实心半环闸门耳片（完整 Q 徽章半嵌右缘，悬停完整滑出；左/上/下严格 10px 等距） */}
      <button
        type="button"
        aria-label="认知信标停靠小块（点击展开捕获窗，按住上下拖动）"
        onPointerDown={handleTabPointerDown}
        onPointerMove={handleTabPointerMove}
        onPointerUp={(e) => finishTabPointer(e, false)}
        onPointerCancel={(e) => finishTabPointer(e, true)}
        className={`qb-dock-tab relative flex shrink-0 items-center justify-start overflow-hidden rounded-l-[12px] rounded-r-none p-0 outline-none ${
          dragging ? "qb-dock-dragging cursor-grabbing" : "cursor-pointer"
        } ${captureOpen ? "qb-dock-yielded" : ""} ${flashing ? "qb-dock-pulse" : ""}`}
        style={{
          width: `${tabWidth}px`,
          height: "48px",
          backgroundColor: isLit ? "var(--dock-bg-lit)" : "var(--dock-bg)",
          border: `1px solid ${isLit ? "var(--dock-border-lit)" : "var(--border-float)"}`,
          borderRight: "none",
          boxShadow: isLit ? "var(--shadow-dock-lit)" : "var(--shadow-dock)",
        }}
      >
        {/* 开灯待阅态：紧贴耳片左缘内侧的极细光纤轨 + 1-3 颗克制微光粒 */}
        {orbCount > 0 && (
          <span
            className="pointer-events-none relative ml-[5px] mr-[6px] flex h-[28px] w-[5px] shrink-0 flex-col items-center justify-center"
            aria-hidden="true"
          >
            <span
              className="absolute inset-y-0.5 w-[1px] rounded-full"
              style={{ backgroundColor: "var(--dock-rail)" }}
            />
            <span className="relative z-10 flex flex-col items-center gap-[4px]">
              {Array.from({ length: orbCount }, (_, idx) => (
                <span
                  key={idx}
                  className={`qb-dock-orb block h-[3px] w-[3px] rounded-full ${
                    idx === 1 ? "qb-dock-orb-delay-1" : idx === 2 ? "qb-dock-orb-delay-2" : ""
                  }`}
                  style={{
                    backgroundColor: "var(--dock-orb)",
                    boxShadow: "0 0 3px var(--dock-orb-glow)",
                  }}
                />
              ))}
            </span>
          </span>
        )}

        {/* 完整原厂品牌 Q Logo（viewBox 精确贴合四块几何包围盒，收起半嵌右缘，悬停完整滑出） */}
        <svg
          viewBox="204 224 640 576"
          fill="none"
          shapeRendering="geometricPrecision"
          aria-hidden="true"
          className="qb-dock-mark pointer-events-none h-[28px] w-[31px] shrink-0"
          style={{
            marginLeft: orbCount > 0 ? "0px" : "9px",
            opacity: edgeState.capturePaused ? 0.45 : 1,
          }}
        >
          <g transform="translate(-20, 0)">
            {/* 右上深岩灰臂（悬停抽出时完整呈现闭合 Q 轮廓） */}
            <path
              d="M 512 224 L 604 224 A 196 196 0 0 1 800 420 L 800 512 L 688 624 L 656 592 L 656 420 A 52 52 0 0 0 604 368 L 512 368 Z"
              fill="var(--dock-logo-ink)"
            />
            {/* 左下深岩灰臂 + 45° 闸门切面 */}
            <path
              d="M 224 512 L 224 604 A 196 196 0 0 0 420 800 L 512 800 L 624 688 L 592 656 L 420 656 A 52 52 0 0 1 368 604 L 368 512 Z"
              fill="var(--dock-logo-ink)"
            />
            {/* 左上 1/4 暖纸高光臂 */}
            <path
              d="M 224 512 L 224 420 A 196 196 0 0 1 420 224 L 512 224 L 512 368 L 420 368 A 52 52 0 0 0 368 420 L 368 512 Z"
              fill="var(--dock-logo-paper)"
            />
            {/* 右下 45° 破闸光带：静默归于沉静暗槽，悬停微暖，开灯/捕获时双色焦糖琥珀点亮 */}
            {showAmberBeam ? (
              <g>
                <polygon points="528,592 656,592 864,800 736,800" fill="var(--dock-amber)" />
                <polygon
                  points="592,656 656,592 688,624 624,688"
                  fill="var(--dock-amber-fold)"
                />
              </g>
            ) : (
              <polygon
                points="528,592 656,592 864,800 736,800"
                fill={showSubtleHoverBeam ? "var(--dock-amber)" : "var(--dock-beam-muted)"}
                opacity={showSubtleHoverBeam ? 0.62 : 1}
              />
            )}
          </g>
        </svg>
      </button>
    </div>
  );
}
