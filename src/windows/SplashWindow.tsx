import { useEffect, useState, type CSSProperties } from "react";
import { ipc } from "../shared/ipc";
import { applyTheme } from "../shared/theme";
import { dockMark } from "./dockMark";

function readAnchorYRatio(): number {
  const raw = new URLSearchParams(window.location.search).get("anchorY");
  const parsed = raw ? Number.parseFloat(raw) : Number.NaN;
  if (!Number.isFinite(parsed)) return 0.5;
  return Math.min(1, Math.max(0, parsed));
}

interface SplashMotionVars extends CSSProperties {
  "--qb-splash-dy": string;
}

const motionVars: SplashMotionVars = {
  "--qb-splash-dy": `${(readAnchorYRatio() - 0.5) * 100}vh`,
};

export function SplashWindow() {
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    let active = true;
    let frame = 0;

    const start = async () => {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        await ipc.finishSplash().catch(() => {});
        return;
      }
      const settings = await ipc.getSettings().catch(() => null);
      if (!active) return;
      applyTheme(settings?.theme ?? "system");
      await ipc.splashReady().catch(() => {});
      if (active) frame = window.requestAnimationFrame(() => setPlaying(true));
    };
    void start();

    return () => {
      active = false;
      window.cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div className="qb-splash pointer-events-none fixed inset-0 overflow-hidden bg-transparent">
      {/* 画面中央：外围精密对焦细环 + 极简品牌字标（不随卡片飞走，在起飞前优雅收隐） */}
      <div className={`qb-splash-center-stage ${playing ? "qb-splash-play" : ""}`}>
        <div className="qb-splash-halo" aria-hidden="true" />
        <div className="qb-splash-wordmark" aria-hidden="true">
          <span className="qb-splash-wordmark-dot" />
          <span>QUERYBEACON</span>
        </div>
      </div>

      {/* 卡片与同一个标志一起收束为右缘停靠小块。 */}
      <div
        className={`qb-splash-carrier ${playing ? "qb-splash-play" : ""}`}
        style={motionVars}
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget && event.animationName === "qbSplashFly") {
            window.requestAnimationFrame(() => void ipc.finishSplash().catch(() => {}));
          }
        }}
      >
        <div className={`qb-splash-card ${playing ? "qb-splash-play" : ""}`}>
          {/* 纯原生数学 Path（零 mask，彻底消除 WebView2 离屏光栅化模糊） */}
          <svg
            viewBox={dockMark.viewBox}
            shapeRendering="geometricPrecision"
            className={`qb-splash-svg ${playing ? "qb-splash-play" : ""}`}
            aria-hidden="true"
          >
            <defs>
              <clipPath id="qb-sp-beam-slot">
                <polygon points={dockMark.beam} />
              </clipPath>
              <linearGradient id="qb-sp-sheen" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#FFFBEB" stopOpacity="0" />
                <stop offset="50%" stopColor="#FFFBEB" stopOpacity="0.72" />
                <stop offset="100%" stopColor="#FFFBEB" stopOpacity="0" />
              </linearGradient>
            </defs>

            <g transform={dockMark.transform}>
              {/* 右上深岩灰臂（同心外圆角 196 / 内圆角 52 / 45° 闸门切面） */}
              <path
                className="qb-sp-arm-tr"
                d={dockMark.upperInk}
                fill="#1A1B1E"
              />

              {/* 左下深岩灰臂（严格对称同心圆角 + 45° 闸门切面） */}
              <path
                className="qb-sp-arm-bl"
                d={dockMark.lowerInk}
                fill="#1A1B1E"
              />

              {/* 左上 1/4 暖纸白高光块（沿 90° 正交轴精密扣合） */}
              <path
                className="qb-sp-arm-tl"
                d={dockMark.paper}
                fill="#FAF8F4"
              />

              {/* 右下 45° 暖琥珀光带（破闸滑出 + 2:1 穿闸深琥珀折影 + 镜面微光） */}
              <g clipPath="url(#qb-sp-beam-slot)">
                <g className="qb-sp-beam-slide">
                  <polygon className="qb-sp-beam" points={dockMark.beam} fill="#F59E0B" />
                  <polygon
                    className="qb-sp-beam-fold"
                    points={dockMark.fold}
                    fill="#D97706"
                  />
                </g>
                <polygon
                  className="qb-sp-beam-sheen"
                  points={dockMark.beam}
                  fill="url(#qb-sp-sheen)"
                />
              </g>
            </g>
          </svg>

        </div>
      </div>
    </div>
  );
}
