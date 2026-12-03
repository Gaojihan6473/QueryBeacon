import { getCurrentWindow } from "@tauri-apps/api/window";
import React from "react";
import ReactDOM from "react-dom/client";
import { applyTheme, readInitialThemeMode } from "./shared/theme";
import "./styles/global.css";
import { CaptureWindow } from "./windows/CaptureWindow";
import { EdgeWindow } from "./windows/EdgeWindow";
import { ReviewWindow } from "./windows/ReviewWindow";
import { SplashWindow } from "./windows/SplashWindow";

function resolveWindow(): "edge" | "capture" | "review" | "splash" {
  try {
    const label = getCurrentWindow().label;
    if (label === "beacon-edge") return "edge";
    if (label === "beacon-capture") return "capture";
    if (label === "beacon-review") return "review";
    if (label === "beacon-splash") return "splash";
  } catch {
    // 浏览器预览环境回退到 URL 参数
  }

  const params = new URLSearchParams(window.location.search);
  const w = params.get("window");
  if (w === "edge" || w === "capture" || w === "review" || w === "splash") {
    return w;
  }
  return "review";
}

class WindowErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div
          className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center"
          style={{
            backgroundColor: "var(--bg-canvas)",
            color: "var(--text-primary)",
          }}
        >
          <div className="text-[15px] font-semibold">界面加载出现异常</div>
          <div
            className="max-w-[440px] rounded-[8px] px-3 py-2 text-[12px] break-all select-text"
            style={{
              backgroundColor: "var(--bg-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            {this.state.error.message}
          </div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="cursor-pointer rounded-[8px] border-0 px-3.5 py-1.5 text-[12px] font-medium"
            style={{ backgroundColor: "var(--accent-beacon)", color: "#fff" }}
          >
            重新加载
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const win = resolveWindow();
if (win === "review") {
  document.documentElement.dataset.window = win;
  applyTheme(readInitialThemeMode());
}

function RootWindow() {
  if (win === "edge") return <EdgeWindow />;
  if (win === "capture") return <CaptureWindow />;
  if (win === "splash") return <SplashWindow />;
  return <ReviewWindow />;
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <WindowErrorBoundary>
      <RootWindow />
    </WindowErrorBoundary>
  </React.StrictMode>,
);
