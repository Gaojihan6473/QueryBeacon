import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Keyboard,
  Loader2,
  Plus,
  RefreshCw,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  AiGenerateMode,
  ApiKeyStatus,
  AppSettings,
  ExportMode,
  LlmTestResult,
  RevealMode,
  TelemetrySummary,
  ThemeMode,
  VoiceCredentialStatus,
} from "../../shared/types";
import {
  ESCAPE_TARGET_PRESETS,
  findLlmPreset,
  isLocalLlmUrl,
  LLM_ACCESS_ROUTES,
  LLM_COMPANY_PRESETS,
} from "./helpers";
import type { LlmModelAccess } from "./helpers";

export type SettingsSection = "general" | "ai" | "export" | "shortcuts" | "stats";

const REVEAL_MODES: { value: RevealMode; label: string; hint: string }[] = [
  {
    value: "fixedWindow",
    label: "固定时段",
    hint: "仅在设定时段亮灯",
  },
  {
    value: "afterCapture",
    label: "延迟提醒",
    hint: "从保存记录时计时，到期后提醒可回看的草稿",
  },
  {
    value: "immediate",
    label: "随时提醒",
    hint: "每条整理好后，右侧小块立刻亮灯提醒",
  },
];

const THEME_OPTIONS: { value: ThemeMode; label: string; dot: string }[] = [
  { value: "light", label: "暖纸", dot: "#faf8f4" },
  { value: "dark", label: "深岩", dot: "#1a1b1e" },
  {
    value: "system",
    label: "跟随系统",
    dot: "linear-gradient(135deg, #faf8f4 50%, #1a1b1e 50%)",
  },
];

const REVEAL_DELAY_HOURS = Array.from({ length: 24 }, (_, index) => index + 1);
const DAILY_AI_LIMIT_OPTIONS = [20, 50, 100, 200];

const AI_GENERATE_MODES: { value: AiGenerateMode; label: string; hint: string }[] = [
  {
    value: "auto",
    label: "自动整理",
    hint: "保存后由 AI 生成线索，简单备忘只提炼要点。",
  },
  {
    value: "manual",
    label: "手动整理",
    hint: "点击「生成线索」时启动 AI 整理。",
  },
];

const EXPORT_FORMAT_OPTIONS: { value: ExportMode; title: string; desc: string }[] = [
  {
    value: "single_file",
    title: "每条单独存一个文件",
    desc: "每条生成独立 .md 文件并带上标签，适合 Obsidian / Logseq",
  },
  {
    value: "weekly_append",
    title: "按周合并成一份笔记",
    desc: "每周自动追加到同一份周报文件，方便周末集中回看",
  },
];

interface ShortcutEntry {
  label: string;
  hint?: string;
  keys?: string[];
  joiner?: string;
  gesture?: string;
}

const SHORTCUT_GROUPS: { title: string; desc: string; items: ShortcutEntry[] }[] = [
  {
    title: "打开与隐藏",
    desc: "随时呼出记录框或主面板",
    items: [
      { label: "打开记录框", hint: "先划选文字会自动带上", keys: ["右 Alt", "×2"], joiner: "" },
      { label: "用鼠标打开或移动", hint: "按住可上下拖动", gesture: "点击 / 拖动右缘小块" },
      { label: "直接打开主面板", hint: "移近右缘小块即可点开", gesture: "点击小块左侧微钮" },
      { label: "托盘打开或隐藏小块", hint: "共享屏幕可右键隐藏", gesture: "托盘左键 / 右键" },
    ],
  },
  {
    title: "记录框内",
    desc: "快速记下，或直接发给外部 AI",
    items: [
      { label: "保存并回到原窗口", hint: "带选区或截图可直接回车", keys: ["Enter"] },
      { label: "直接发给外部 AI", hint: "带上文字和现场打开网页", keys: ["Shift", "Enter"], joiner: "+" },
      { label: "附带或取消当前画面", keys: ["Alt", "S"], joiner: "+" },
      { label: "去掉附带的文字和来源", hint: "仅保留纯文字", keys: ["Alt", "X"], joiner: "+" },
      { label: "开始或停止语音输入", keys: ["Alt", "V"], joiner: "+" },
      { label: "用符号快速标记", hint: "? 疑问 · ! 意外 · ~ 联想", keys: ["?", "!", "~"], joiner: "/" },
    ],
  },
  {
    title: "主工作台",
    desc: "随手写草稿、搜索、浏览与撤销",
    items: [
      { label: "写一张新草稿", keys: ["N"] },
      { label: "快速聚焦搜索框", keys: ["Ctrl", "K"], joiner: "+" },
      { label: "展开或收起 AI 线索", hint: "详情浮笺内", keys: ["Space"] },
      { label: "切换上 / 下一条", hint: "详情浮笺内", keys: ["←", "→"], joiner: "" },
      { label: "撤销扔进废纸篓", keys: ["Ctrl", "Z"], joiner: "+" },
      { label: "关闭浮笺或窗口", keys: ["Esc"] },
    ],
  },
];

const NAV_GROUPS: {
  group: string;
  items: { id: SettingsSection; label: string; icon: typeof SlidersHorizontal }[];
}[] = [
  {
    group: "偏好设置",
    items: [
      { id: "general", label: "常规与记录", icon: SlidersHorizontal },
      { id: "ai", label: "AI 与语音", icon: Sparkles },
      { id: "export", label: "笔记导出", icon: FolderOpen },
    ],
  },
  {
    group: "帮助与数据",
    items: [
      { id: "shortcuts", label: "快捷键", icon: Keyboard },
      { id: "stats", label: "使用统计", icon: Activity },
    ],
  },
];

const SECTION_META: Record<
  SettingsSection,
  { title: string; desc: string; showCaptureTry?: boolean }
> = {
  general: {
    title: "常规与记录",
    desc: "设置界面外观、快捷呼出、提醒时间以及隐私保护",
    showCaptureTry: true,
  },
  ai: {
    title: "AI 与语音",
    desc: "配置用于后台整理的 AI 模型、直接问 AI 网页以及语音输入",
  },
  export: {
    title: "笔记导出",
    desc: "设置「导出」本地 Markdown 笔记的保存位置与文件格式",
  },
  shortcuts: {
    title: "快捷键",
    desc: "常用按键速查，不切窗口就能快速记下和回看想法",
  },
  stats: {
    title: "使用统计",
    desc: "所有记录与统计仅保存在本机，绝不上传第三方",
  },
};

function parseCommaList(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

interface SettingGridRowProps {
  title: string;
  desc?: string;
  isLast?: boolean;
  align?: "ctrl" | "top" | "center";
  children: ReactNode;
}

function SettingGridRow({
  title,
  desc,
  isLast = false,
  align = "ctrl",
  children,
}: SettingGridRowProps) {
  const leftPad = align === "ctrl" ? "pt-[6px]" : align === "top" ? "pt-[2px]" : "";
  const rowAlign = align === "center" ? "items-center" : "items-start";
  return (
    <div
      className={`grid grid-cols-[164px_1fr] gap-6 py-5 ${rowAlign}`}
      style={isLast ? undefined : { borderBottom: "1px solid var(--border-hairline)" }}
    >
      <div className={leftPad}>
        <div
          className="text-[13px] font-medium leading-[20px]"
          style={{ color: "var(--text-primary)" }}
        >
          {title}
        </div>
        {desc && (
          <div
            className="mt-1 text-[11.5px] leading-[1.55]"
            style={{ color: "var(--text-settings-muted)" }}
          >
            {desc}
          </div>
        )}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function ShortcutKeyGroup({ item }: { item: ShortcutEntry }) {
  if (item.gesture) {
    return <span className="qb-shortcut-cap shrink-0">{item.gesture}</span>;
  }
  const keys = item.keys ?? [];
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {keys.map((keyLabel, idx) => (
        <span key={`${keyLabel}-${idx}`} className="inline-flex items-center gap-1">
          {idx > 0 && item.joiner && (
            <span
              className="px-0.5 text-[10.5px]"
              style={{ color: "var(--text-settings-muted)" }}
            >
              {item.joiner}
            </span>
          )}
          <kbd className="qb-shortcut-cap qb-mono">{keyLabel}</kbd>
        </span>
      ))}
    </span>
  );
}

interface SettingsTabViewProps {
  initialSection?: SettingsSection;
  autoExpandVoice?: boolean;
  appVersion?: string;
  themeMode: ThemeMode;
  settings: AppSettings | null;
  apiKeyStatus: ApiKeyStatus;
  voiceCredentialStatus: VoiceCredentialStatus;
  telemetry: TelemetrySummary | null;
  showLoadingHint: boolean;
  onClose: () => void;
  onChangeTheme: (nextTheme: ThemeMode) => Promise<void>;
  onSaveAll: (
    nextSettings: AppSettings,
    newApiKey: string,
    voiceSecrets: { apiKey: string; apiSecret: string },
  ) => Promise<boolean>;
  onDeleteApiKey: () => Promise<void>;
  onDeleteVoiceCredentials: () => Promise<void>;
  onTestConnection: (
    baseUrl: string,
    model: string,
    apiKeyOverride?: string,
  ) => Promise<LlmTestResult>;
  onTestVoiceConnection: (
    appId: string,
    apiKeyOverride?: string,
    apiSecretOverride?: string,
  ) => Promise<LlmTestResult>;
  onOpenExportDir: () => Promise<void>;
  onTriggerCaptureTest: () => Promise<void>;
  onRetryFailed: () => Promise<void>;
}

export function SettingsTabView({
  initialSection = "general",
  autoExpandVoice = false,
  appVersion = "0.2.3",
  themeMode,
  settings,
  apiKeyStatus,
  voiceCredentialStatus,
  telemetry,
  showLoadingHint,
  onClose,
  onChangeTheme,
  onSaveAll,
  onDeleteApiKey,
  onDeleteVoiceCredentials,
  onTestConnection,
  onTestVoiceConnection,
  onOpenExportDir,
  onTriggerCaptureTest,
  onRetryFailed,
}: SettingsTabViewProps) {
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [draft, setDraft] = useState<AppSettings | null>(settings);
  const [presetChoice, setPresetChoice] = useState<{ companyId: string; modelId: string } | null>(
    null,
  );
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [voiceApiKeyInput, setVoiceApiKeyInput] = useState("");
  const [voiceApiSecretInput, setVoiceApiSecretInput] = useState("");
  const [blacklistAppsText, setBlacklistAppsText] = useState("");
  const [blacklistTitlesText, setBlacklistTitlesText] = useState("");
  const [customEscapeOpen, setCustomEscapeOpen] = useState(false);

  const [manualLlmExpanded, setManualLlmExpanded] = useState(false);
  const [voiceExpanded, setVoiceExpanded] = useState(Boolean(autoExpandVoice));
  const [advancedMetrics, setAdvancedMetrics] = useState(false);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<LlmTestResult | null>(null);
  const [testingVoice, setTestingVoice] = useState(false);
  const [voiceTestResult, setVoiceTestResult] = useState<LlmTestResult | null>(null);

  const initializedRef = useRef(false);

  const resetDraftFromSettings = useCallback((source: AppSettings) => {
    setDraft(source);
    setPresetChoice(null);
    setApiKeyInput("");
    setVoiceApiKeyInput("");
    setVoiceApiSecretInput("");
    setBlacklistAppsText(source.privacyBlacklistApps.join(", "));
    setBlacklistTitlesText(source.privacyBlacklistTitles.join(", "));
    const matchesPreset = ESCAPE_TARGET_PRESETS.some((p) => p.url === source.escapeTargetUrl);
    setCustomEscapeOpen(!matchesPreset);
    setTestResult(null);
    setVoiceTestResult(null);
  }, []);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    if (autoExpandVoice) {
      setVoiceExpanded(true);
    }
  }, [autoExpandVoice]);

  useEffect(() => {
    if (!settings) return;
    if (!initializedRef.current) {
      initializedRef.current = true;
      resetDraftFromSettings(settings);
      return;
    }
    // 主题即时持久化更新时，同步草稿主题而不覆盖其他正在编辑的未保存字段
    setDraft((prev) => (prev ? { ...prev, theme: settings.theme } : settings));
  }, [resetDraftFromSettings, settings]);

  const isDirty = useMemo(() => {
    if (!settings || !draft) return false;
    if (apiKeyInput.trim().length > 0) return true;
    if (voiceApiKeyInput.trim().length > 0) return true;
    if (voiceApiSecretInput.trim().length > 0) return true;

    const curReveal = draft.revealMode ?? (draft.alwaysReveal ? "immediate" : "fixedWindow");
    const baseReveal =
      settings.revealMode ?? (settings.alwaysReveal ? "immediate" : "fixedWindow");

    return (
      draft.capturePaused !== settings.capturePaused ||
      curReveal !== baseReveal ||
      draft.revealDelayHours !== settings.revealDelayHours ||
      JSON.stringify(draft.revealWindows) !== JSON.stringify(settings.revealWindows) ||
      JSON.stringify(parseCommaList(blacklistAppsText)) !==
        JSON.stringify(settings.privacyBlacklistApps) ||
      JSON.stringify(parseCommaList(blacklistTitlesText)) !==
        JSON.stringify(settings.privacyBlacklistTitles) ||
      draft.llmBaseUrl.trim() !== settings.llmBaseUrl.trim() ||
      draft.llmModel.trim() !== settings.llmModel.trim() ||
      (draft.aiGenerateMode ?? "auto") !== (settings.aiGenerateMode ?? "auto") ||
      (draft.dailyAiLimit ?? 50) !== (settings.dailyAiLimit ?? 50) ||
      draft.escapeTargetUrl.trim() !== settings.escapeTargetUrl.trim() ||
      (draft.voiceAppId ?? "").trim() !== (settings.voiceAppId ?? "").trim() ||
      draft.exportDir.trim() !== settings.exportDir.trim() ||
      draft.exportMode !== settings.exportMode
    );
  }, [
    apiKeyInput,
    blacklistAppsText,
    blacklistTitlesText,
    draft,
    settings,
    voiceApiKeyInput,
    voiceApiSecretInput,
  ]);

  const handleSave = async () => {
    if (!draft || saving) return;
    setSaving(true);
    try {
      const next: AppSettings = {
        ...draft,
        theme: themeMode,
        llmBaseUrl: draft.llmBaseUrl.trim(),
        llmModel: draft.llmModel.trim(),
        voiceAppId: (draft.voiceAppId ?? "").trim(),
        exportDir: draft.exportDir.trim(),
        escapeTargetUrl: draft.escapeTargetUrl.trim(),
        privacyBlacklistApps: parseCommaList(blacklistAppsText),
        privacyBlacklistTitles: parseCommaList(blacklistTitlesText),
      };
      const ok = await onSaveAll(next, apiKeyInput.trim(), {
        apiKey: voiceApiKeyInput.trim(),
        apiSecret: voiceApiSecretInput.trim(),
      });
      if (ok) {
        resetDraftFromSettings(next);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDiscard = () => {
    if (!settings) return;
    resetDraftFromSettings(settings);
  };

  const handleTest = async () => {
    if (!draft) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await onTestConnection(
        draft.llmBaseUrl,
        draft.llmModel,
        apiKeyInput.trim() || undefined,
      );
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, latencyMs: 0, message: `测试异常：${String(err)}` });
    } finally {
      setTesting(false);
    }
  };

  const handleTestVoice = async () => {
    if (!draft) return;
    setTestingVoice(true);
    setVoiceTestResult(null);
    try {
      const res = await onTestVoiceConnection(
        draft.voiceAppId ?? "",
        voiceApiKeyInput.trim() || undefined,
        voiceApiSecretInput.trim() || undefined,
      );
      setVoiceTestResult(res);
    } catch (err) {
      setVoiceTestResult({ ok: false, latencyMs: 0, message: `测试异常：${String(err)}` });
    } finally {
      setTestingVoice(false);
    }
  };

  const meta = SECTION_META[section];

  const renderRightContent = () => {
    if (!draft) {
      if (!showLoadingHint) {
        return <div className="h-[240px]" />;
      }
      return (
        <div
          className="flex h-[240px] items-center justify-center text-[13px]"
          style={{ color: "var(--text-settings-muted)" }}
        >
          正在加载设置...
        </div>
      );
    }

    const localEndpoint = isLocalLlmUrl(draft.llmBaseUrl);
    const baseUrl = draft.llmBaseUrl.trim().replace(/\/+$/, "");
    const activePreset = findLlmPreset(baseUrl, draft.llmModel);
    const directCompany = (["deepseek", "openai"] as const).find(
      (id) => LLM_ACCESS_ROUTES[id].baseUrl === baseUrl,
    );
    const companyId = presetChoice?.companyId ?? activePreset?.company.id ?? directCompany;
    const company = LLM_COMPANY_PRESETS.find((entry) => entry.id === companyId);
    const modelId = presetChoice?.modelId ?? activePreset?.model.id;
    const modelPreset = company?.models.find((entry) => entry.id === modelId);
    const activeRoute =
      modelPreset === activePreset?.model ? activePreset?.access.route : undefined;

    const applyModelAccess = (access: LlmModelAccess) => {
      setDraft({
        ...draft,
        llmBaseUrl: LLM_ACCESS_ROUTES[access.route].baseUrl,
        llmModel: access.modelId,
      });
      setPresetChoice(null);
      setTestResult(null);
    };

    const revealMode = draft.revealMode ?? (draft.alwaysReveal ? "immediate" : "fixedWindow");
    const curRevealMeta = REVEAL_MODES.find((r) => r.value === revealMode) ?? REVEAL_MODES[0];
    const aiMode = draft.aiGenerateMode ?? "auto";
    const curAiModeMeta =
      AI_GENERATE_MODES.find((m) => m.value === aiMode) ?? AI_GENERATE_MODES[0];
    const showManualLlm = manualLlmExpanded || !activePreset;

    if (section === "general") {
      return (
        <>
          <SettingGridRow title="界面外观" desc="切换后立即生效" align="ctrl">
            <div className="qb-seg w-full grid-cols-3" role="radiogroup" aria-label="界面外观">
              {THEME_OPTIONS.map((opt) => {
                const active = themeMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-theme-option={opt.value}
                    data-active={active}
                    onClick={() => void onChangeTheme(opt.value)}
                    className="qb-seg-item"
                  >
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{
                        background: opt.dot,
                        border: "1px solid var(--border-float)",
                      }}
                    />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </SettingGridRow>

          <SettingGridRow
            title="快捷呼出"
            desc="双击右 Alt 或点屏幕右缘小块打开记录框"
            align="center"
          >
            <div className="flex h-[32px] items-center justify-between">
              <span className="text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                {draft.capturePaused
                  ? "已暂时关闭（演示或全屏时免误触）"
                  : "已开启，随时可呼出记录框"}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={!draft.capturePaused}
                aria-label="快捷呼出开关"
                data-checked={!draft.capturePaused}
                onClick={() => setDraft({ ...draft, capturePaused: !draft.capturePaused })}
                className="qb-switch"
                style={{
                  backgroundColor: !draft.capturePaused
                    ? "var(--accent-beacon)"
                    : "var(--border-float)",
                }}
              />
            </div>
          </SettingGridRow>

          <SettingGridRow
            title="提醒时间"
            desc="决定新草稿进入后右侧小块何时亮微光（点开查看具体草稿后自动熄灯）"
            align="ctrl"
          >
            <div className="space-y-3">
              <div className="qb-seg w-full grid-cols-3" role="radiogroup" aria-label="提醒时间">
                {REVEAL_MODES.map((m) => {
                  const active = revealMode === m.value;
                  return (
                    <button
                      key={m.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-reveal-mode={m.value}
                      data-active={active}
                      onClick={() =>
                        setDraft({
                          ...draft,
                          revealMode: m.value,
                          alwaysReveal: m.value === "immediate",
                        })
                      }
                      className="qb-seg-item"
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>

              <p
                className="m-0 text-[11.5px] leading-[1.5]"
                style={{ color: "var(--text-settings-muted)" }}
              >
                {curRevealMeta.hint}
              </p>

              {revealMode === "fixedWindow" && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  {draft.revealWindows.map((win, idx) => (
                    <div
                      key={idx}
                      className="qb-mono inline-flex h-[30px] items-center gap-1.5 rounded-[7px] px-2.5 text-[12px]"
                      style={{
                        backgroundColor: "var(--bg-subtle)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <input
                        type="time"
                        aria-label={`时段 ${idx + 1} 开始`}
                        value={win.start}
                        onChange={(e) => {
                          const next = [...draft.revealWindows];
                          next[idx] = { ...win, start: e.target.value };
                          setDraft({ ...draft, revealWindows: next });
                        }}
                        className="qb-time-input border-0 bg-transparent p-0 text-[12px] outline-none"
                        style={{ color: "var(--text-primary)" }}
                      />
                      <span style={{ color: "var(--text-settings-muted)" }}>–</span>
                      <input
                        type="time"
                        aria-label={`时段 ${idx + 1} 结束`}
                        value={win.end}
                        onChange={(e) => {
                          const next = [...draft.revealWindows];
                          next[idx] = { ...win, end: e.target.value };
                          setDraft({ ...draft, revealWindows: next });
                        }}
                        className="qb-time-input border-0 bg-transparent p-0 text-[12px] outline-none"
                        style={{ color: "var(--text-primary)" }}
                      />
                      {draft.revealWindows.length > 1 && (
                        <button
                          type="button"
                          title="删除此时段"
                          aria-label={`删除时段 ${idx + 1}`}
                          onClick={() => {
                            const next = draft.revealWindows.filter((_, i) => i !== idx);
                            setDraft({ ...draft, revealWindows: next });
                          }}
                          className="ml-0.5 cursor-pointer border-0 bg-transparent p-0 opacity-45 hover:opacity-100"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          <Trash2 size={11.5} />
                        </button>
                      )}
                    </div>
                  ))}

                  <button
                    type="button"
                    onClick={() =>
                      setDraft({
                        ...draft,
                        revealWindows: [
                          ...draft.revealWindows,
                          { start: "20:00", end: "22:00" },
                        ],
                      })
                    }
                    className="inline-flex h-[30px] cursor-pointer items-center gap-1 rounded-[7px] bg-transparent px-2.5 text-[12px] font-medium"
                    style={{
                      color: "var(--accent-beacon)",
                      border: "1px dashed var(--border-float)",
                    }}
                  >
                    <Plus size={12} />
                    <span>添加时段</span>
                  </button>
                </div>
              )}

              {revealMode === "afterCapture" && (
                <div
                  className="flex items-center gap-2.5 pt-0.5 text-[12.5px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <span>记下后等待</span>
                  <select
                    aria-label="延迟小时数"
                    className="qb-ctrl w-[96px] px-2.5"
                    value={draft.revealDelayHours}
                    onChange={(e) =>
                      setDraft({ ...draft, revealDelayHours: Number(e.target.value) })
                    }
                  >
                    {REVEAL_DELAY_HOURS.map((hours) => (
                      <option key={hours} value={hours}>
                        {hours} 小时
                      </option>
                    ))}
                  </select>
                  <span>再提醒查看</span>
                </div>
              )}
            </div>
          </SettingGridRow>

          <SettingGridRow
            title="隐私保护"
            desc="在这些软件或页面里记录时，不自动读取选中文字和画面"
            isLast
            align="top"
          >
            <div className="space-y-3">
              <label className="block">
                <span
                  className="mb-1.5 block text-[11.5px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  不自动读取的软件（逗号分隔）
                </span>
                <input
                  type="text"
                  value={blacklistAppsText}
                  onChange={(e) => setBlacklistAppsText(e.target.value)}
                  className="qb-ctrl qb-mono w-full px-3 select-text"
                />
              </label>
              <label className="block">
                <span
                  className="mb-1.5 block text-[11.5px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  不自动读取的窗口标题关键词（逗号分隔）
                </span>
                <input
                  type="text"
                  value={blacklistTitlesText}
                  onChange={(e) => setBlacklistTitlesText(e.target.value)}
                  className="qb-ctrl w-full px-3 select-text"
                />
              </label>
            </div>
          </SettingGridRow>
        </>
      );
    }

    if (section === "ai") {
      return (
        <>
          <SettingGridRow
            title="AI 模型"
            desc="用于在后台梳理问题要点；密钥仅加密存在本机"
            align="ctrl"
          >
            <div className="space-y-3">
              <div className="grid grid-cols-[100px_1fr_1fr] gap-2">
                <select
                  id="model-company"
                  aria-label="模型厂商"
                  className="qb-ctrl w-full px-2 text-[12px]"
                  value={company?.id ?? ""}
                  onChange={(e) =>
                    setPresetChoice({ companyId: e.target.value, modelId: "" })
                  }
                >
                  <option value="" disabled>
                    选择厂商
                  </option>
                  {LLM_COMPANY_PRESETS.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>

                <select
                  id="model-preset"
                  aria-label="模型"
                  className="qb-ctrl w-full px-2 text-[12px]"
                  value={modelPreset?.id ?? ""}
                  disabled={!company}
                  onChange={(e) => {
                    const selectedModel = company?.models.find(
                      (entry) => entry.id === e.target.value,
                    );
                    if (!company || !selectedModel) return;

                    const matchingAccess = selectedModel.access.find(
                      (entry) => LLM_ACCESS_ROUTES[entry.route].baseUrl === baseUrl,
                    );
                    if (matchingAccess || selectedModel.access.length === 1) {
                      applyModelAccess(matchingAccess ?? selectedModel.access[0]);
                    } else {
                      setPresetChoice({
                        companyId: company.id,
                        modelId: selectedModel.id,
                      });
                    }
                  }}
                >
                  <option value="" disabled>
                    选择模型
                  </option>
                  {company?.models.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>

                <select
                  id="model-access"
                  aria-label="接入方式"
                  className="qb-ctrl w-full px-2 text-[12px]"
                  value={activeRoute ?? ""}
                  disabled={!modelPreset}
                  onChange={(e) => {
                    const access = modelPreset?.access.find(
                      (entry) => entry.route === e.target.value,
                    );
                    if (access) applyModelAccess(access);
                  }}
                >
                  <option value="" disabled>
                    接入方式
                  </option>
                  {modelPreset?.access.map((entry) => (
                    <option key={entry.route} value={entry.route}>
                      {LLM_ACCESS_ROUTES[entry.route].name}
                    </option>
                  ))}
                </select>
              </div>

              {activeRoute === "ollama" && (
                <p
                  className="m-0 text-[11px]"
                  style={{ color: "var(--text-settings-muted)" }}
                >
                  请先在 Ollama 下载所选模型。
                </p>
              )}

              <div className="flex items-center gap-2">
                <input
                  type="password"
                  aria-label="API Key"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder={
                    localEndpoint
                      ? "本地模型通常无需填写 API Key"
                      : apiKeyStatus.configured
                        ? "输入新密钥以替换"
                        : "粘贴你的 API Key（如 sk-...）"
                  }
                  className="qb-ctrl min-w-0 flex-1 px-3 select-text"
                />
                <button
                  type="button"
                  disabled={testing}
                  onClick={() => void handleTest()}
                  className="qb-ctrl-btn w-[96px] shrink-0 px-3"
                >
                  {testing ? (
                    <Loader2
                      size={12.5}
                      className="animate-spin"
                      style={{ color: "var(--accent-beacon)" }}
                    />
                  ) : (
                    <Zap size={12.5} style={{ color: "var(--accent-beacon)" }} />
                  )}
                  <span>{testing ? "检测中" : "测试连接"}</span>
                </button>
              </div>

              <div className="flex items-center justify-between pt-0.5 text-[11.5px]">
                <span
                  className="inline-flex items-center gap-1.5"
                  style={{
                    color:
                      localEndpoint || apiKeyStatus.configured
                        ? "var(--accent-save)"
                        : "var(--accent-beacon)",
                  }}
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{
                      backgroundColor:
                        localEndpoint || apiKeyStatus.configured
                          ? "var(--accent-save)"
                          : "var(--accent-beacon)",
                    }}
                  />
                  <span>
                    {localEndpoint
                      ? "当前使用本地接口（免密钥）"
                      : apiKeyStatus.configured
                        ? `密钥已保存（尾号 ${apiKeyStatus.maskedTail ?? "****"}）`
                        : "未配置密钥（配置并保存后自动整理）"}
                  </span>
                  {apiKeyStatus.configured && (
                    <>
                      <span style={{ color: "var(--border-float)" }}>·</span>
                      <button
                        type="button"
                        onClick={() => void onDeleteApiKey()}
                        className="cursor-pointer border-0 bg-transparent p-0 hover:underline"
                        style={{ color: "var(--text-settings-muted)" }}
                      >
                        清除密钥
                      </button>
                    </>
                  )}
                </span>

                <button
                  type="button"
                  aria-expanded={showManualLlm}
                  onClick={() => setManualLlmExpanded((v) => !v)}
                  className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0"
                  style={{ color: "var(--text-settings-muted)" }}
                >
                  {showManualLlm ? <ChevronDown size={12.5} /> : <ChevronRight size={12.5} />}
                  <span>自定义接口地址</span>
                </button>
              </div>

              {showManualLlm && (
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <input
                    type="text"
                    aria-label="接口地址 (Base URL)"
                    value={draft.llmBaseUrl}
                    onChange={(e) => {
                      setDraft({ ...draft, llmBaseUrl: e.target.value });
                      setPresetChoice(null);
                      setTestResult(null);
                    }}
                    placeholder="接口地址 (Base URL)"
                    className="qb-ctrl qb-mono w-full px-2.5 text-[11.5px] select-text"
                  />
                  <input
                    type="text"
                    aria-label="模型名称 / ID"
                    value={draft.llmModel}
                    onChange={(e) => {
                      setDraft({ ...draft, llmModel: e.target.value });
                      setPresetChoice(null);
                      setTestResult(null);
                    }}
                    placeholder="模型名称 / ID"
                    className="qb-ctrl qb-mono w-full px-2.5 text-[11.5px] select-text"
                  />
                </div>
              )}

              {testResult && (
                <div
                  className="rounded-[7px] px-3 py-2 text-[12px] leading-[1.5]"
                  style={{
                    backgroundColor: testResult.ok
                      ? "var(--accent-save-bg)"
                      : "var(--status-failed-bg)",
                    color: testResult.ok ? "var(--accent-save)" : "var(--accent-challenge)",
                  }}
                >
                  {testResult.message}
                </div>
              )}
            </div>
          </SettingGridRow>

          <SettingGridRow title="整理方式" desc="决定新记录是否自动交给 AI 整理线索" align="ctrl">
            <div className="space-y-3">
              <div className="qb-seg w-full grid-cols-2" role="radiogroup" aria-label="整理方式">
                {AI_GENERATE_MODES.map((opt) => {
                  const active = aiMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-active={active}
                      onClick={() => setDraft({ ...draft, aiGenerateMode: opt.value })}
                      className="qb-seg-item"
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              <p
                className="m-0 text-[11.5px] leading-[1.5]"
                style={{ color: "var(--text-settings-muted)" }}
              >
                {curAiModeMeta.hint}
              </p>

              {aiMode === "auto" && (
                <div className="flex items-center justify-between text-[12px]">
                  <span style={{ color: "var(--text-secondary)" }}>
                    每天最多自动整理（超出后改为手动）
                  </span>
                  <select
                    aria-label="每日最多自动整理"
                    className="qb-ctrl w-[104px] px-2.5 text-[12px]"
                    value={draft.dailyAiLimit ?? 50}
                    onChange={(e) =>
                      setDraft({ ...draft, dailyAiLimit: Number(e.target.value) })
                    }
                  >
                    {DAILY_AI_LIMIT_OPTIONS.map((limit) => (
                      <option key={limit} value={limit}>
                        {limit} 条 / 天
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          </SettingGridRow>

          <SettingGridRow
            title="直接问 AI"
            desc="想立刻得到答案时，按 Shift+Enter 带上内容打开此网页"
            align="ctrl"
          >
            <div className="space-y-2.5">
              <div className="grid grid-cols-3 gap-2">
                {ESCAPE_TARGET_PRESETS.map((preset) => {
                  const active = !customEscapeOpen && draft.escapeTargetUrl === preset.url;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        setCustomEscapeOpen(false);
                        setDraft({ ...draft, escapeTargetUrl: preset.url });
                      }}
                      className="h-[32px] cursor-pointer rounded-[7px] text-[12px] font-medium qb-transition"
                      style={{
                        backgroundColor: active
                          ? "var(--btn-send-bg)"
                          : "var(--bg-elevated)",
                        color: active ? "var(--btn-send-fg)" : "var(--text-secondary)",
                        border: `1px solid ${active ? "var(--btn-send-bg)" : "var(--border-input)"}`,
                      }}
                    >
                      {preset.name}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setCustomEscapeOpen(true)}
                  className="h-[32px] cursor-pointer rounded-[7px] text-[12px] font-medium qb-transition"
                  style={{
                    backgroundColor: customEscapeOpen
                      ? "var(--btn-send-bg)"
                      : "var(--bg-elevated)",
                    color: customEscapeOpen ? "var(--btn-send-fg)" : "var(--text-secondary)",
                    border: `1px solid ${customEscapeOpen ? "var(--btn-send-bg)" : "var(--border-input)"}`,
                  }}
                >
                  其他网站
                </button>
              </div>

              {customEscapeOpen && (
                <input
                  type="text"
                  aria-label="自定义问 AI 网址"
                  value={draft.escapeTargetUrl}
                  onChange={(e) => setDraft({ ...draft, escapeTargetUrl: e.target.value })}
                  placeholder="输入网址（支持 URL 传参可用 {encoded_prompt} 占位）"
                  className="qb-ctrl qb-mono w-full px-3 text-[11.5px] select-text"
                />
              )}
            </div>
          </SettingGridRow>

          <SettingGridRow
            title="语音输入"
            desc="可选 · 填好科大讯飞密钥后，按 Alt+V 可说话转文字"
            isLast
            align="center"
          >
            <div className="space-y-3">
              <div className="flex h-[32px] items-center justify-between">
                <span
                  className="inline-flex items-center gap-2 text-[12.5px]"
                  style={{
                    color: voiceCredentialStatus.configured
                      ? "var(--accent-save)"
                      : "var(--text-secondary)",
                  }}
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{
                      backgroundColor: voiceCredentialStatus.configured
                        ? "var(--accent-save)"
                        : "var(--text-settings-muted)",
                    }}
                  />
                  <span>
                    {voiceCredentialStatus.configured
                      ? `已保存（尾号 ${voiceCredentialStatus.apiKeyMaskedTail ?? "****"}）`
                      : "未配置（配置后记录框会显示麦克风）"}
                  </span>
                  {voiceCredentialStatus.configured && (
                    <>
                      <span style={{ color: "var(--border-float)" }}>·</span>
                      <button
                        type="button"
                        onClick={() => {
                          setVoiceApiKeyInput("");
                          setVoiceApiSecretInput("");
                          setVoiceTestResult(null);
                          setDraft((prev) => (prev ? { ...prev, voiceAppId: "" } : prev));
                          void onDeleteVoiceCredentials();
                        }}
                        className="cursor-pointer border-0 bg-transparent p-0 text-[11.5px] hover:underline"
                        style={{ color: "var(--text-settings-muted)" }}
                      >
                        清除密钥
                      </button>
                    </>
                  )}
                </span>

                <button
                  type="button"
                  aria-expanded={voiceExpanded}
                  onClick={() => setVoiceExpanded((v) => !v)}
                  className="qb-ctrl-btn h-[28px] px-2.5 text-[11.5px]"
                >
                  {voiceExpanded ? "收起" : "去配置"}
                </button>
              </div>

              {voiceExpanded && (
                <div className="space-y-2.5 pt-1">
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      type="text"
                      aria-label="讯飞 APPID"
                      value={draft.voiceAppId ?? ""}
                      onChange={(e) => {
                        setDraft({ ...draft, voiceAppId: e.target.value });
                        setVoiceTestResult(null);
                      }}
                      placeholder="讯飞 APPID"
                      className="qb-ctrl qb-mono w-full px-2.5 select-text"
                    />
                    <input
                      type="password"
                      aria-label="讯飞 APIKey"
                      value={voiceApiKeyInput}
                      onChange={(e) => {
                        setVoiceApiKeyInput(e.target.value);
                        setVoiceTestResult(null);
                      }}
                      placeholder={
                        voiceCredentialStatus.apiKeyConfigured
                          ? `APIKey（${voiceCredentialStatus.apiKeyMaskedTail ?? "****"}）`
                          : "APIKey"
                      }
                      className="qb-ctrl w-full px-2.5 select-text"
                    />
                    <input
                      type="password"
                      aria-label="讯飞 APISecret"
                      value={voiceApiSecretInput}
                      onChange={(e) => {
                        setVoiceApiSecretInput(e.target.value);
                        setVoiceTestResult(null);
                      }}
                      placeholder={
                        voiceCredentialStatus.apiSecretConfigured
                          ? `APISecret（${voiceCredentialStatus.apiSecretMaskedTail ?? "****"}）`
                          : "APISecret"
                      }
                      className="qb-ctrl w-full px-2.5 select-text"
                    />
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <span
                      className="text-[11.5px]"
                      style={{ color: "var(--text-settings-muted)" }}
                    >
                      仅验证密钥是否有效，不扣费、不耗时长
                    </span>
                    <button
                      type="button"
                      disabled={testingVoice}
                      onClick={() => void handleTestVoice()}
                      className="qb-ctrl-btn w-[96px] shrink-0 px-3"
                    >
                      {testingVoice ? (
                        <Loader2
                          size={12.5}
                          className="animate-spin"
                          style={{ color: "var(--accent-beacon)" }}
                        />
                      ) : (
                        <Zap size={12.5} style={{ color: "var(--accent-beacon)" }} />
                      )}
                      <span>{testingVoice ? "检测中" : "测试连接"}</span>
                    </button>
                  </div>

                  {voiceTestResult && (
                    <div
                      className="rounded-[7px] px-3 py-2 text-[12px] leading-[1.5]"
                      style={{
                        backgroundColor: voiceTestResult.ok
                          ? "var(--accent-save-bg)"
                          : "var(--status-failed-bg)",
                        color: voiceTestResult.ok
                          ? "var(--accent-save)"
                          : "var(--accent-challenge)",
                      }}
                    >
                      {voiceTestResult.message}
                    </div>
                  )}
                </div>
              )}
            </div>
          </SettingGridRow>
        </>
      );
    }

    if (section === "export") {
      return (
        <>
          <SettingGridRow
            title="保存位置"
            desc="点「导出」后写入此文件夹，可直接选 Obsidian 笔记库"
            align="ctrl"
          >
            <div className="flex items-center gap-2">
              <input
                type="text"
                aria-label="本地 Markdown 保存目录"
                value={draft.exportDir}
                onChange={(e) => setDraft({ ...draft, exportDir: e.target.value })}
                className="qb-ctrl qb-mono min-w-0 flex-1 px-3 select-text"
              />
              <button
                type="button"
                onClick={() => void onOpenExportDir()}
                className="qb-ctrl-btn w-[96px] shrink-0 px-3"
              >
                <FolderOpen size={14} />
                <span>打开目录</span>
              </button>
            </div>
          </SettingGridRow>

          <SettingGridRow
            title="保存格式"
            desc="决定每条笔记如何生成 Markdown 文件"
            isLast
            align="top"
          >
            <div className="space-y-3.5 pt-[2px]" role="radiogroup" aria-label="保存格式">
              {EXPORT_FORMAT_OPTIONS.map((opt) => {
                const checked = draft.exportMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    onClick={() => setDraft({ ...draft, exportMode: opt.value })}
                    className="flex w-full cursor-pointer items-start gap-2.5 border-0 bg-transparent p-0 text-left"
                  >
                    <span className="qb-radio mt-[3px]" data-checked={checked} />
                    <span>
                      <span
                        className="block text-[13px] font-medium leading-[20px]"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {opt.title}
                      </span>
                      <span
                        className="mt-0.5 block text-[11.5px] leading-[1.5]"
                        style={{ color: "var(--text-settings-muted)" }}
                      >
                        {opt.desc}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </SettingGridRow>
        </>
      );
    }

    if (section === "shortcuts") {
      return SHORTCUT_GROUPS.map((group, groupIdx) => (
        <SettingGridRow
          key={group.title}
          title={group.title}
          desc={group.desc}
          isLast={groupIdx === SHORTCUT_GROUPS.length - 1}
          align="top"
        >
          <div className="-mt-1 space-y-0.5">
            {group.items.map((item) => (
              <div key={item.label} className="qb-shortcut-row">
                <div className="flex min-w-0 items-baseline gap-2 truncate">
                  <span
                    className="text-[12.5px] font-medium"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {item.label}
                  </span>
                  {item.hint && (
                    <span
                      className="truncate text-[11px]"
                      style={{ color: "var(--text-settings-muted)" }}
                    >
                      {item.hint}
                    </span>
                  )}
                </div>
                <ShortcutKeyGroup item={item} />
              </div>
            ))}
          </div>
        </SettingGridRow>
      ));
    }

    if (!telemetry) {
      if (!showLoadingHint) {
        return <div className="h-[240px]" />;
      }
      return (
        <div
          className="flex h-[240px] items-center justify-center text-[12.5px]"
          style={{ color: "var(--text-settings-muted)" }}
        >
          正在读取统计数据...
        </div>
      );
    }

    const avgCaptureSec = `${(telemetry.avgCaptureDurationMs / 1000).toFixed(1)} 秒`;

    return (
      <>
        <SettingGridRow
          title="记录概览"
          desc="全部数据仅保存在本机，绝不上传第三方"
          align="top"
        >
          <div className="grid grid-cols-3 pt-0.5">
            <div className="pr-4" style={{ borderRight: "1px solid var(--border-hairline)" }}>
              <div className="text-[11.5px]" style={{ color: "var(--text-settings-muted)" }}>
                共记下
              </div>
              <div className="qb-mono mt-1 text-[24px] font-semibold leading-none">
                {telemetry.totalCaptured}
              </div>
            </div>
            <div className="px-4" style={{ borderRight: "1px solid var(--border-hairline)" }}>
              <div className="text-[11.5px]" style={{ color: "var(--text-settings-muted)" }}>
                已导出笔记
              </div>
              <div
                className="qb-mono mt-1 text-[24px] font-semibold leading-none"
                style={{ color: "var(--accent-save)" }}
              >
                {telemetry.exportedCount}
              </div>
            </div>
            <div className="pl-4">
              <div className="text-[11.5px]" style={{ color: "var(--text-settings-muted)" }}>
                已收抽屉
              </div>
              <div className="qb-mono mt-1 text-[24px] font-semibold leading-none">
                {telemetry.archivedCount}
              </div>
            </div>
          </div>
        </SettingGridRow>

        <SettingGridRow title="整理进度" desc="当前后台 AI 处理情况" align="top">
          <div className="space-y-2.5">
            <div className="grid grid-cols-4 gap-3 pt-0.5">
              <div>
                <div className="text-[11.5px]" style={{ color: "var(--text-settings-muted)" }}>
                  整理中
                </div>
                <div className="qb-mono mt-1 text-[15px] font-semibold">
                  {telemetry.queuedCount}
                </div>
              </div>
              <div>
                <div className="text-[11.5px]" style={{ color: "var(--text-settings-muted)" }}>
                  桌上草稿
                </div>
                <div
                  className="qb-mono mt-1 text-[15px] font-semibold"
                  style={{ color: "var(--accent-beacon)" }}
                >
                  {telemetry.readyCount}
                </div>
              </div>
              <div>
                <div className="text-[11.5px]" style={{ color: "var(--text-settings-muted)" }}>
                  失败
                </div>
                <div
                  className="qb-mono mt-1 text-[15px] font-semibold"
                  style={{
                    color:
                      telemetry.failedCount > 0
                        ? "var(--accent-challenge)"
                        : "var(--text-primary)",
                  }}
                >
                  {telemetry.failedCount}
                </div>
              </div>
              <div>
                <div className="text-[11.5px]" style={{ color: "var(--text-settings-muted)" }}>
                  已用 Token
                </div>
                <div className="qb-mono mt-1 text-[15px] font-semibold">
                  {telemetry.totalTokens.toLocaleString()}
                </div>
              </div>
            </div>

            {telemetry.failedCount > 0 ? (
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span
                  className="inline-flex items-center gap-1.5 text-[11.5px]"
                  style={{ color: "var(--accent-challenge)" }}
                >
                  <AlertTriangle size={12} />
                  <span>有 {telemetry.failedCount} 条未能完成整理</span>
                </span>
                <button
                  type="button"
                  onClick={() => void onRetryFailed()}
                  className="qb-ctrl-btn h-[28px] px-2.5 text-[11.5px]"
                >
                  <RefreshCw size={11.5} style={{ color: "var(--accent-beacon)" }} />
                  <span>重试失败项</span>
                </button>
              </div>
            ) : (
              <div
                className="inline-flex items-center gap-1.5 text-[11.5px]"
                style={{ color: "var(--accent-save)" }}
              >
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: "var(--accent-save)" }}
                />
                <span>全部处理完成，暂无失败记录</span>
              </div>
            )}
          </div>
        </SettingGridRow>

        <SettingGridRow
          title="运行诊断"
          desc="本机响应速度与使用习惯（默认收起）"
          isLast
          align="ctrl"
        >
          <div>
            <button
              type="button"
              aria-expanded={advancedMetrics}
              onClick={() => setAdvancedMetrics((v) => !v)}
              className="inline-flex h-[32px] cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-[12.5px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {advancedMetrics ? <ChevronDown size={12.5} /> : <ChevronRight size={12.5} />}
              <span>{advancedMetrics ? "收起详细数据" : "展开详细数据"}</span>
            </button>

            {advancedMetrics && (
              <div
                className="mt-2 grid grid-cols-3 gap-x-4 gap-y-3.5 pt-3"
                style={{ borderTop: "1px solid var(--border-hairline-soft)" }}
              >
                <div>
                  <div className="text-[11px]" style={{ color: "var(--text-settings-muted)" }}>
                    平均记录用时
                  </div>
                  <div className="qb-mono mt-0.5 text-[14px] font-semibold">
                    {avgCaptureSec}
                  </div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: "var(--text-settings-muted)" }}>
                    窗口响应速度
                  </div>
                  <div className="qb-mono mt-0.5 text-[14px] font-semibold">
                    {telemetry.p95OpenLatencyMs} ms
                  </div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: "var(--text-settings-muted)" }}>
                    附带选区比例
                  </div>
                  <div className="qb-mono mt-0.5 text-[14px] font-semibold">
                    {telemetry.l1CaptureRatePct}%
                  </div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: "var(--text-settings-muted)" }}>
                    直接问 AI 比例
                  </div>
                  <div
                    className="qb-mono mt-0.5 text-[14px] font-semibold"
                    style={{
                      color: telemetry.escapeRateAlert
                        ? "var(--accent-challenge)"
                        : "var(--text-primary)",
                    }}
                  >
                    {telemetry.escapeRatePct}%
                  </div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: "var(--text-settings-muted)" }}>
                    AI 理解有误率
                  </div>
                  <div className="qb-mono mt-0.5 text-[14px] font-semibold">
                    {telemetry.contextDriftRatePct}%
                  </div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: "var(--text-settings-muted)" }}>
                    导出笔记比例
                  </div>
                  <div
                    className="qb-mono mt-0.5 text-[14px] font-semibold"
                    style={{ color: "var(--accent-save)" }}
                  >
                    {telemetry.exportConversionRatePct}%
                  </div>
                </div>
              </div>
            )}
          </div>
        </SettingGridRow>
      </>
    );
  };

  return (
    <div
      className="qb-modal-fade absolute inset-0 z-30 flex items-center justify-center p-5"
      style={{
        backgroundColor: "var(--modal-backdrop)",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        className="relative flex h-full max-h-[564px] w-full max-w-[860px] overflow-hidden rounded-[14px]"
        style={{
          isolation: "isolate",
          backgroundColor: "var(--bg-canvas)",
          boxShadow: "var(--modal-shadow)",
        }}
      >
        {/* 左侧一体化导航栏 */}
        <aside
          className="flex w-[186px] shrink-0 flex-col justify-between px-3.5 py-5"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            borderRight: "1px solid var(--border-hairline)",
          }}
        >
          <div className="space-y-6">
            <div className="flex items-center gap-2 px-2.5">
              <span style={{ color: "var(--accent-beacon)" }}>
                <SettingsIcon size={14} />
              </span>
              <span
                className="text-[13.5px] font-semibold tracking-tight"
                style={{ color: "var(--text-primary)" }}
              >
                设置
              </span>
            </div>

            <nav className="space-y-5" aria-label="设置分组">
              {NAV_GROUPS.map((group) => (
                <div key={group.group} className="space-y-1">
                  <div
                    className="px-2.5 pb-1 text-[10.5px] font-semibold tracking-wider"
                    style={{ color: "var(--text-settings-muted)" }}
                  >
                    {group.group}
                  </div>
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    const active = section === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setSection(item.id)}
                        className="relative flex h-[34px] w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 px-2.5 text-[12.5px] font-medium transition-colors"
                        style={{
                          backgroundColor: active ? "var(--bg-subtle)" : "transparent",
                          color: active ? "var(--text-primary)" : "var(--text-secondary)",
                        }}
                      >
                        {active && (
                          <span
                            aria-hidden="true"
                            className="absolute top-2 bottom-2 left-0 w-[2.5px] rounded-r-full"
                            style={{ backgroundColor: "var(--accent-beacon)" }}
                          />
                        )}
                        <span
                          style={{
                            color: active
                              ? "var(--accent-beacon)"
                              : "var(--text-settings-muted)",
                          }}
                        >
                          <Icon size={item.id === "ai" ? 13.5 : 14} />
                        </span>
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>
          </div>

          <div
            className="qb-mono px-2.5 text-[11px]"
            style={{ color: "var(--text-settings-muted)" }}
          >
            QueryBeacon v{appVersion}
          </div>
        </aside>

        {/* 右侧页头 + 双栏内容 + 脏态悬浮保存条 */}
        <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
          <div
            className="flex shrink-0 items-start justify-between gap-4 px-8 pt-6 pb-4"
            style={{ borderBottom: "1px solid var(--border-hairline)" }}
          >
            <div className="min-w-0">
              <h3
                className="m-0 text-[16px] font-semibold leading-snug tracking-[-0.015em]"
                style={{ color: "var(--text-primary)" }}
              >
                {meta.title}
              </h3>
              <p
                className="mt-1 mb-0 text-[12px]"
                style={{ color: "var(--text-settings-muted)" }}
              >
                {meta.desc}
              </p>
            </div>

            <div className="-mt-0.5 flex shrink-0 items-center gap-2">
              {meta.showCaptureTry && (
                <button
                  type="button"
                  onClick={() => void onTriggerCaptureTest()}
                  className="qb-ctrl-btn h-[30px] px-2.5 text-[11.5px]"
                >
                  <Sparkles size={12.5} style={{ color: "var(--accent-beacon)" }} />
                  <span>试一下记录框</span>
                </button>
              )}
              <button
                type="button"
                title="关闭设置 (Esc)"
                aria-label="关闭设置"
                onClick={onClose}
                className="qb-icon-btn h-[30px] w-[30px]"
                style={{ color: "var(--text-settings-muted)" }}
              >
                <X size={13.5} />
              </button>
            </div>
          </div>

          <div key={section} className="qb-scroll flex-1 overflow-y-auto px-8 py-1 pb-16 [scrollbar-gutter:stable]">
            {renderRightContent()}
          </div>

          {isDirty && (
            <div
              role="region"
              aria-label="未保存的设置更改"
              className="absolute right-8 bottom-4 left-8 flex h-[44px] items-center justify-between rounded-[10px] px-4 shadow-lg"
              style={{
                backgroundColor: "var(--btn-send-bg)",
                color: "var(--btn-send-fg)",
              }}
            >
              <span className="text-[12px] font-medium">有未保存的设置更改</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleDiscard}
                  className="h-[28px] cursor-pointer rounded-[6px] border-0 bg-transparent px-2.5 text-[12px] opacity-75 transition-opacity hover:opacity-100"
                  style={{ color: "inherit" }}
                >
                  放弃
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  className="inline-flex h-[28px] cursor-pointer items-center gap-1 rounded-[7px] border-0 px-3 text-[12px] font-medium"
                  style={{
                    backgroundColor: "var(--accent-beacon)",
                    color: "#ffffff",
                  }}
                >
                  {saving ? (
                    <Loader2 size={12.5} className="animate-spin" />
                  ) : (
                    <Check size={13} />
                  )}
                  <span>{saving ? "保存中..." : "保存修改"}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
