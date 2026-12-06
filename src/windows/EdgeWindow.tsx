import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ipc } from "../shared/ipc";
import { applyTheme, subscribeSystemTheme } from "../shared/theme";
import type { EdgeStatePayload, ThemeMode } from "../shared/types";
import { dockMark } from "./dockMark";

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
  const [pointerNearDock, setPointerNearDock] = useState(false);
  const [panelHovered, setPanelHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [themeMode, setThemeMode] = useState<ThemeMode>("system");
  const [docked, setDocked] = useState(false);

  const dockRef = useRef<HTMLButtonElement>(null);
  const pointerActiveRef = useRef(false);
  const didDragRef = useRef(false);
  const startYRef = useRef(0);
  const rafPendingRef = useRef(false);

  useLayoutEffect(() => {
    applyTheme(themeMode);
    return subscribeSystemTheme(themeMode, () => {});
  }, [themeMode]);

  useEffect(() => {
    let active = true;
    let flashTimer: number | undefined;
    let dockFrame = 0;
    const releaseDock = (settleFirst: boolean) => {
      if (!active) return;
      window.cancelAnimationFrame(dockFrame);
      if (!settleFirst) {
        setDocked(true);
        return;
      }
      dockFrame = window.requestAnimationFrame(() => {
        dockFrame = window.requestAnimationFrame(() => {
          if (active) setDocked(true);
        });
      });
    };
    const dockedSubscription = ipc.onEdgeDocked(releaseDock);

    void ipc.getEdgeState().then((s) => {
      if (active) setEdgeState(s);
    });
    void Promise.all([ipc.getSettings().catch(() => null), dockedSubscription])
      .then(async ([settings]) => {
        if (!active) return;
        const mode = settings?.theme ?? "system";
        setThemeMode(mode);
        applyTheme(mode);
        // Commit the matching geometry and theme while the native window is hidden.
        dockRef.current?.getBoundingClientRect();
        if (await ipc.edgeDockPrepared()) releaseDock(true);
      })
      .catch(() => releaseDock(false));

    const unlistenPromises = [
      dockedSubscription,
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
        if (active) {
          setPointerNearDock(isHovered);
          if (!isHovered) {
            setPanelHovered(false);
          }
        }
      }),
      ipc.onEdgeCaptureOpen((isOpen) => {
        if (active) {
          setCaptureOpen(isOpen);
          if (isOpen) {
            setPointerNearDock(false);
            setPanelHovered(false);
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
      window.cancelAnimationFrame(dockFrame);
      void Promise.allSettled(unlistenPromises).then((results) => {
        results.forEach((result) => {
          if (result.status === "fulfilled") result.value();
        });
      });
    };
  }, []);

  const hovered = docked && pointerNearDock;
  const paused = docked && edgeState.capturePaused;
  const isLit = docked && edgeState.visualState === "revealed" && edgeState.readyCount > 0 && !paused;
  const showPanelButton = hovered && !dragging && !captureOpen;
  const isPanelHovered = showPanelButton && panelHovered;
  const orbCount = isLit ? Math.min(3, Math.max(1, edgeState.readyCount)) : 0;
  const pulseActive = docked && flashing;
  const showAmberBeam = !paused && (isLit || pulseActive);
  const showSubtleHoverBeam = !paused && !showAmberBeam && ((hovered && !isPanelHovered) || dragging);
  const beamOpacity = showAmberBeam
    ? (isPanelHovered && !pulseActive ? 0.52 : 1)
    : (showSubtleHoverBeam ? 0.62 : 1);
  const foldOpacity = showAmberBeam
    ? (isPanelHovered && !pulseActive ? 0.42 : 1)
    : 0;

  const handleOpenReview = () => {
    setPanelHovered(false);
    void ipc.openReviewWindow("records");
  };

  const handleTabPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || captureOpen || !docked) return;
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
      setPanelHovered(false);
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
        : undefined;

  return (
    <div className="relative flex h-full w-full items-center justify-end pr-0">
      {/* 悬停时紧贴耳片左侧 5px 轻浮出的 24×24px 轻圆微钮（无文字提示气泡，1 步直达主面板） */}
      <button
        type="button"
        aria-label={isLit ? `打开主面板（有 ${edgeState.readyCount} 条新草稿）` : "打开主面板"}
        data-edge-panel-btn="true"
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => setPanelHovered(true)}
        onMouseLeave={() => setPanelHovered(false)}
        onClick={handleOpenReview}
        className={`qb-dock-panel-btn relative mr-[5px] flex h-[24px] w-[24px] shrink-0 cursor-pointer items-center justify-center rounded-full p-0 outline-none ${
          showPanelButton ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"
        }`}
        style={{
          backgroundColor: isPanelHovered ? "var(--dock-panel-bg-hover)" : "var(--dock-panel-bg)",
          border: `1px solid ${
            isLit
              ? "var(--dock-border-lit)"
              : isPanelHovered
                ? "var(--dock-panel-border-hover)"
                : "var(--dock-panel-border)"
          }`,
          color: isPanelHovered
            ? "var(--text-primary)"
            : isLit
              ? "var(--text-secondary)"
              : "var(--text-muted)",
          boxShadow: isPanelHovered ? "var(--dock-panel-shadow-hover)" : "var(--dock-panel-shadow)",
          transform: showPanelButton
            ? (isPanelHovered ? "translateX(0) scale(1.08)" : "translateX(0) scale(1)")
            : "translateX(8px) scale(0.84)",
        }}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect width="7" height="7" x="3" y="3" rx="1.2" />
          <rect width="7" height="7" x="14" y="3" rx="1.2" />
          <rect width="7" height="7" x="14" y="14" rx="1.2" />
          <rect width="7" height="7" x="3" y="14" rx="1.2" />
        </svg>
        {isLit && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-0.5 -right-0.5 h-[5px] w-[5px] rounded-full"
            style={{
              backgroundColor: "var(--dock-orb)",
              boxShadow: "0 0 5px var(--dock-orb-glow)",
            }}
          />
        )}
      </button>

      {/* 右缘实心半环闸门耳片（完整 Q 徽章半嵌右缘，悬停完整滑出；左/上/下严格 10px 等距） */}
      <button
        ref={dockRef}
        type="button"
        aria-label="认知信标停靠小块（点击展开捕获窗，按住上下拖动）"
        data-docked={docked}
        onPointerDown={handleTabPointerDown}
        onPointerMove={handleTabPointerMove}
        onPointerUp={(e) => finishTabPointer(e, false)}
        onPointerCancel={(e) => finishTabPointer(e, true)}
        className={`qb-dock-tab relative flex shrink-0 items-center justify-start overflow-hidden p-0 outline-none ${
          dragging ? "qb-dock-dragging cursor-grabbing" : "cursor-pointer"
        } ${captureOpen ? "qb-dock-yielded" : ""} ${pulseActive ? "qb-dock-pulse" : ""}`}
        style={{
          width: tabWidth,
          backgroundColor: isLit ? "var(--dock-bg-lit)" : "var(--dock-bg)",
          border: `1px solid ${isLit ? "var(--dock-border-lit)" : "var(--border-float)"}`,
          borderRight: "none",
          boxShadow: isLit ? "var(--shadow-dock-lit)" : "var(--shadow-dock)",
        }}
      >
        {/* 开灯待阅态：紧贴耳片左缘内侧的极细光纤轨 + 1-3 颗克制微光粒 */}
        <span
          className="qb-dock-fiber pointer-events-none absolute left-[5px] flex h-[28px] w-[5px] flex-col items-center justify-center"
          style={{ opacity: isLit ? 1 : 0 }}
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

        {/* 完整原厂品牌 Q Logo（viewBox 精确贴合四块几何包围盒，收起半嵌右缘，悬停完整滑出） */}
        <svg
          viewBox={dockMark.viewBox}
          fill="none"
          shapeRendering="geometricPrecision"
          aria-hidden="true"
          className="qb-dock-mark pointer-events-none shrink-0"
          style={{
            marginLeft: isLit ? "16px" : "var(--dock-mark-inset)",
            opacity: paused ? 0.45 : 1,
          }}
        >
          <g transform={dockMark.transform}>
            {/* 右上深岩灰臂（悬停抽出时完整呈现闭合 Q 轮廓） */}
            <path
              d={dockMark.upperInk}
              fill="var(--dock-logo-ink)"
            />
            {/* 左下深岩灰臂 + 45° 闸门切面 */}
            <path
              d={dockMark.lowerInk}
              fill="var(--dock-logo-ink)"
            />
            {/* 左上 1/4 暖纸高光臂 */}
            <path
              d={dockMark.paper}
              fill="var(--dock-logo-paper)"
            />
            {/* 右下 45° 破闸光带：静默归于沉静暗槽，悬停微暖，开灯/捕获时双色焦糖琥珀点亮 */}
            <polygon
              className="qb-dock-beam"
              points={dockMark.beam}
              fill={showAmberBeam || showSubtleHoverBeam ? "var(--dock-amber)" : "var(--dock-beam-muted)"}
              opacity={beamOpacity}
            />
            <polygon
              className="qb-dock-beam"
              points={dockMark.fold}
              fill="var(--dock-amber-fold)"
              opacity={foldOpacity}
            />
          </g>
        </svg>
      </button>
    </div>
  );
}
