import { useEffect, useState, type CSSProperties } from "react";
import { ipc } from "../shared/ipc";
import { applyTheme } from "../shared/theme";

const SPLASH_DURATION_MS = 2220;

function readAnchorYRatio(): number {
  const raw = new URLSearchParams(window.location.search).get("anchorY");
  const parsed = raw ? Number.parseFloat(raw) : Number.NaN;
  if (!Number.isFinite(parsed)) return 0.5;
  return Math.min(0.95, Math.max(0.05, parsed));
}

interface SplashMotionVars extends CSSProperties {
  "--qb-splash-dx": string;
  "--qb-splash-dy": string;
}

export function SplashWindow() {
  const [playing, setPlaying] = useState(false);
  const [motionVars, setMotionVars] = useState<SplashMotionVars>({
    "--qb-splash-dx": "0px",
    "--qb-splash-dy": "0px",
  });

  useEffect(() => {
    let active = true;
    let finishTimer: number | undefined;
    let raf1 = 0;
    let raf2 = 0;

    applyTheme("system");
    void ipc
      .getSettings()
      .then((s) => {
        if (active) applyTheme(s.theme);
      })
      .catch(() => {
        // 浏览器预览环境静默忽略
      });

    const computeVars = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const anchorY = readAnchorYRatio();
      const targetX = w - 13; // 右缘半嵌 Q 耳片宽 26px 贴右，水平中心距右缘 13px
      const targetY = h * anchorY;
      const dx = targetX - w / 2;
      const dy = targetY - h / 2;

      setMotionVars({
        "--qb-splash-dx": `${dx.toFixed(1)}px`,
        "--qb-splash-dy": `${dy.toFixed(1)}px`,
      });
    };

    computeVars();

    raf1 = window.requestAnimationFrame(() => {
      if (!active) return;
      computeVars();
      void ipc.splashReady().catch(() => {});
      raf2 = window.requestAnimationFrame(() => {
        if (!active) return;
        setPlaying(true);
        finishTimer = window.setTimeout(() => {
          if (active) {
            void ipc.finishSplash().catch(() => {});
          }
        }, SPLASH_DURATION_MS);
      });
    });

    return () => {
      active = false;
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
      window.clearTimeout(finishTimer);
    };
  }, []);

  return (
    <div className="pointer-events-none fixed inset-0 overflow-hidden bg-transparent">
      {/* 画面中央：外围精密对焦细环 + 极简品牌字标（不随卡片飞走，在起飞前优雅收隐） */}
      <div className={`qb-splash-center-stage ${playing ? "qb-splash-play" : ""}`}>
        <div className="qb-splash-halo" aria-hidden="true" />
        <div className="qb-splash-wordmark" aria-hidden="true">
          <span className="qb-splash-wordmark-dot" />
          <span>QUERYBEACON</span>
        </div>
      </div>

      {/* 飞行主体：由 144×144 暖纸卡片平滑收束变形至右缘 16×68 停靠胶囊 */}
      <div
        className={`qb-splash-carrier ${playing ? "qb-splash-play" : ""}`}
        style={motionVars}
      >
        <div className={`qb-splash-card ${playing ? "qb-splash-play" : ""}`}>
          {/* 纯原生数学 Path（零 mask，彻底消除 WebView2 离屏光栅化模糊） */}
          <svg
            viewBox="64 64 896 896"
            shapeRendering="geometricPrecision"
            className={`qb-splash-svg ${playing ? "qb-splash-play" : ""}`}
            aria-hidden="true"
          >
            <defs>
              <clipPath id="qb-sp-beam-slot">
                <polygon points="528,592 656,592 864,800 736,800" />
              </clipPath>
              <linearGradient id="qb-sp-sheen" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#FFFBEB" stopOpacity="0" />
                <stop offset="50%" stopColor="#FFFBEB" stopOpacity="0.72" />
                <stop offset="100%" stopColor="#FFFBEB" stopOpacity="0" />
              </linearGradient>
            </defs>

            <g transform="translate(-20, 0)">
              {/* 右上深岩灰臂（同心外圆角 196 / 内圆角 52 / 45° 闸门切面） */}
              <path
                className="qb-sp-arm-tr"
                d="M 512 224 L 604 224 A 196 196 0 0 1 800 420 L 800 512 L 688 624 L 656 592 L 656 420 A 52 52 0 0 0 604 368 L 512 368 Z"
                fill="#1A1B1E"
              />

              {/* 左下深岩灰臂（严格对称同心圆角 + 45° 闸门切面） */}
              <path
                className="qb-sp-arm-bl"
                d="M 224 512 L 224 604 A 196 196 0 0 0 420 800 L 512 800 L 624 688 L 592 656 L 420 656 A 52 52 0 0 1 368 604 L 368 512 Z"
                fill="#1A1B1E"
              />

              {/* 左上 1/4 暖纸白高光块（沿 90° 正交轴精密扣合） */}
              <path
                className="qb-sp-arm-tl"
                d="M 224 512 L 224 420 A 196 196 0 0 1 420 224 L 512 224 L 512 368 L 420 368 A 52 52 0 0 0 368 420 L 368 512 Z"
                fill="#FAF8F4"
              />

              {/* 右下 45° 暖琥珀光带（破闸滑出 + 2:1 穿闸深琥珀折影 + 镜面微光） */}
              <g clipPath="url(#qb-sp-beam-slot)">
                <g className="qb-sp-beam-slide">
                  <polygon points="528,592 656,592 864,800 736,800" fill="#F59E0B" />
                  <polygon
                    className="qb-sp-beam-fold"
                    points="592,656 656,592 688,624 624,688"
                    fill="#D97706"
                  />
                </g>
                <polygon
                  className="qb-sp-beam-sheen"
                  points="528,592 656,592 864,800 736,800"
                  fill="url(#qb-sp-sheen)"
                />
              </g>
            </g>
          </svg>

          {/* 飞行末段平滑定格为右缘半嵌完整 Q 耳片图案（与 EdgeWindow 静默态像素级衔接） */}
          <svg
            viewBox="204 224 640 576"
            fill="none"
            shapeRendering="geometricPrecision"
            className={`qb-splash-dock-mark ${playing ? "qb-splash-play" : ""}`}
            aria-hidden="true"
          >
            <g transform="translate(-20, 0)">
              <path
                d="M 512 224 L 604 224 A 196 196 0 0 1 800 420 L 800 512 L 688 624 L 656 592 L 656 420 A 52 52 0 0 0 604 368 L 512 368 Z"
                fill="var(--dock-logo-ink)"
              />
              <path
                d="M 224 512 L 224 604 A 196 196 0 0 0 420 800 L 512 800 L 624 688 L 592 656 L 420 656 A 52 52 0 0 1 368 604 L 368 512 Z"
                fill="var(--dock-logo-ink)"
              />
              <path
                d="M 224 512 L 224 420 A 196 196 0 0 1 420 224 L 512 224 L 512 368 L 420 368 A 52 52 0 0 0 368 420 L 368 512 Z"
                fill="var(--dock-logo-paper)"
              />
              <polygon
                points="528,592 656,592 864,800 736,800"
                fill="var(--dock-beam-muted)"
              />
            </g>
          </svg>
        </div>
      </div>
    </div>
  );
}
