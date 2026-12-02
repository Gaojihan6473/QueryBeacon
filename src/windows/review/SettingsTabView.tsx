import {
  Activity,
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  FolderOpen,
  Keyboard,
  Loader2,
  Mic,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Trash2,
  Zap,
} from "lucide-react";
import { useEffect, useState } from "react";
import type {
  AiGenerateMode,
  ApiKeyStatus,
  AppSettings,
  LlmTestResult,
  RevealMode,
  TelemetrySummary,
  VoiceCredentialStatus,
} from "../../shared/types";
import {
  ESCAPE_TARGET_PRESETS,
  findLlmPreset,
  isLocalLlmUrl,
  LLM_ACCESS_ROUTES,
  LLM_COMPANY_PRESETS,
  STATUS_META,
} from "./helpers";
import type { LlmModelAccess } from "./helpers";

export type SettingsSection = "ai" | "voice" | "capture" | "export" | "shortcuts" | "stats";

const REVEAL_MODES: { value: RevealMode; label: string }[] = [
  { value: "fixedWindow", label: "固定时段" },
  { value: "afterCapture", label: "记录后延迟" },
  { value: "immediate", label: "整理完成即提醒" },
];
const REVEAL_DELAY_HOURS = Array.from({ length: 24 }, (_, index) => index + 1);
const DAILY_AI_LIMIT_OPTIONS = [20, 50, 100, 200];
const AI_GENERATE_MODES: { value: AiGenerateMode; title: string; desc: string }[] = [
  {
    value: "auto",
    title: "自动整理（含备忘识趣门控）",
    desc: "新记录入队后静默整理；遇到行动待办或简单备忘自动收敛为极简提醒，不硬做长篇概念分析。",
  },
  {
    value: "manual",
    title: "仅手动按需生成",
    desc: "新记录零后台消耗直接进入待批阅，仅在回看时点击「生成 AI 线索」才调用模型。",
  },
];

interface SettingsTabViewProps {
  initialSection?: SettingsSection;
  settings: AppSettings | null;
  apiKeyStatus: ApiKeyStatus;
  voiceCredentialStatus: VoiceCredentialStatus;
  telemetry: TelemetrySummary | null;
  onSaveAll: (
    nextSettings: AppSettings,
    newApiKey: string,
    voiceSecrets: { apiKey: string; apiSecret: string },
  ) => Promise<void>;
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
  initialSection = "ai",
  settings,
  apiKeyStatus,
  voiceCredentialStatus,
  telemetry,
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
  const [presetChoice, setPresetChoice] = useState<{ companyId: string; modelId: string } | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [voiceApiKeyInput, setVoiceApiKeyInput] = useState("");
  const [voiceApiSecretInput, setVoiceApiSecretInput] = useState("");
  const [blacklistAppsText, setBlacklistAppsText] = useState("");
  const [blacklistTitlesText, setBlacklistTitlesText] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<LlmTestResult | null>(null);
  const [testingVoice, setTestingVoice] = useState(false);
  const [voiceTestResult, setVoiceTestResult] = useState<LlmTestResult | null>(null);
  const [showAdvancedMetrics, setShowAdvancedMetrics] = useState(false);
  const [customEscapeOpen, setCustomEscapeOpen] = useState(false);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    if (!settings) return;
    setDraft(settings);
    setPresetChoice(null);
    setBlacklistAppsText(settings.privacyBlacklistApps.join(", "));
    setBlacklistTitlesText(settings.privacyBlacklistTitles.join(", "));
    const matchesPreset = ESCAPE_TARGET_PRESETS.some(
      (p) => p.url === settings.escapeTargetUrl,
    );
    setCustomEscapeOpen(!matchesPreset);
  }, [settings]);

  if (!draft) {
    return (
      <div
        className="flex h-full items-center justify-center text-[13px]"
        style={{ color: "var(--text-muted)" }}
      >
        正在加载设置...
      </div>
    );
  }

  const localEndpoint = isLocalLlmUrl(draft.llmBaseUrl);
  const aiReady = apiKeyStatus.configured || localEndpoint || apiKeyInput.trim().length > 0;
  const baseUrl = draft.llmBaseUrl.trim().replace(/\/+$/, "");
  const activePreset = findLlmPreset(baseUrl, draft.llmModel);
  const directCompany = (["deepseek", "openai"] as const).find((id) => LLM_ACCESS_ROUTES[id].baseUrl === baseUrl);
  const companyId = presetChoice?.companyId ?? activePreset?.company.id ?? directCompany;
  const company = LLM_COMPANY_PRESETS.find((entry) => entry.id === companyId);
  const modelId = presetChoice?.modelId ?? activePreset?.model.id;
  const modelPreset = company?.models.find((entry) => entry.id === modelId);
  const activeRoute = modelPreset === activePreset?.model ? activePreset?.access.route : undefined;
  const revealMode = draft.revealMode ?? (draft.alwaysReveal ? "immediate" : "fixedWindow");

  const applyModelAccess = (access: LlmModelAccess) => {
    setDraft({ ...draft, llmBaseUrl: LLM_ACCESS_ROUTES[access.route].baseUrl, llmModel: access.modelId });
    setPresetChoice(null);
    setTestResult(null);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const next: AppSettings = {
        ...draft,
        llmBaseUrl: draft.llmBaseUrl.trim(),
        llmModel: draft.llmModel.trim(),
        voiceAppId: (draft.voiceAppId ?? "").trim(),
        exportDir: draft.exportDir.trim(),
        escapeTargetUrl: draft.escapeTargetUrl.trim(),
        privacyBlacklistApps: blacklistAppsText
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
        privacyBlacklistTitles: blacklistTitlesText
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
      };
      await onSaveAll(next, apiKeyInput.trim(), {
        apiKey: voiceApiKeyInput.trim(),
        apiSecret: voiceApiSecretInput.trim(),
      });
      setApiKeyInput("");
      setVoiceApiKeyInput("");
      setVoiceApiSecretInput("");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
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

  const navItems: { key: SettingsSection; label: string; desc: string; icon: typeof Cpu }[] = [
    { key: "ai", label: "AI 模型配置", desc: "接口与密钥", icon: Cpu },
    { key: "voice", label: "语音输入", desc: "实时语音转写", icon: Mic },
    { key: "capture", label: "捕获与提醒", desc: "入口与提醒方式", icon: Bell },
    { key: "export", label: "笔记与隐私", desc: "导出与黑名单", icon: Shield },
    { key: "shortcuts", label: "快捷键引导", desc: "记录想法与查看待批阅", icon: Keyboard },
    { key: "stats", label: "统计与诊断", desc: "数据与队列状态", icon: Activity },
  ];

  const inputStyle = {
    backgroundColor: "var(--bg-subtle)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-hairline)",
  };

  return (
    <div className="flex h-full overflow-hidden">
      {/* 左侧分组导航 */}
      <aside
        className="flex w-[184px] shrink-0 flex-col gap-1 p-3"
        style={{ borderRight: "1px solid var(--border-hairline)" }}
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = section === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setSection(item.key)}
              className="qb-transition flex w-full cursor-pointer items-start gap-2.5 rounded-[10px] border-0 px-3 py-2.5 text-left"
              style={{
                backgroundColor: active ? "var(--bg-subtle)" : "transparent",
                color: active ? "var(--text-primary)" : "var(--text-secondary)",
              }}
            >
              <Icon
                size={15}
                className="mt-0.5 shrink-0"
                style={{ color: active ? "var(--accent-beacon)" : "var(--text-muted)" }}
              />
              <div className="min-w-0">
                <div className="text-[13px] font-medium leading-tight">{item.label}</div>
                <div className="mt-0.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {item.desc}
                </div>
              </div>
            </button>
          );
        })}
      </aside>

      {/* 右侧分组内容区 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex-1 overflow-y-auto px-7 py-5 text-[13px]">
          {section === "ai" && (
            <div className="flex max-w-[560px] flex-col gap-5">
              <div>
                <h2 className="m-0 text-[16px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  AI 模型配置
                </h2>
                <p className="mt-1 mb-0 text-[12px] leading-[1.6]" style={{ color: "var(--text-secondary)" }}>
                  记下问题后，软件会在后台用你配置的模型帮你梳理题意、提炼核心结论与深度分析。密钥仅加密保存在 Windows 系统凭据管理器中。
                </p>
              </div>

              {/* 就绪状态条 */}
              <div
                className="flex items-center justify-between rounded-[10px] px-3.5 py-2.5 text-[12px]"
                style={{
                  backgroundColor: aiReady ? "rgba(47, 111, 94, 0.10)" : "rgba(217, 119, 6, 0.12)",
                  color: aiReady ? "var(--accent-save)" : "var(--accent-beacon)",
                }}
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  {aiReady ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                  <span>
                    {localEndpoint
                      ? "当前为本地接口（免 API Key），保存后即可自动整理"
                      : apiKeyStatus.configured
                        ? `API Key 已加密托管（尾号 ${apiKeyStatus.maskedTail ?? "****"}）`
                        : "尚未配置 API Key，配置并保存后将自动开始整理队列中的问题"}
                  </span>
                </span>
                {apiKeyStatus.configured && (
                  <button
                    type="button"
                    onClick={() => void onDeleteApiKey()}
                    className="qb-transition cursor-pointer rounded-[6px] border-0 bg-transparent px-2 py-0.5 text-[12px] underline hover:opacity-80"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    清除密钥
                  </button>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <div className="grid grid-cols-3 gap-3">
                  <label className="flex min-w-0 flex-col gap-1.5 text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                    模型公司
                    <select
                      id="model-company"
                      className="min-w-0 rounded-[8px] px-2.5 py-2 text-[13px] font-normal"
                      style={inputStyle}
                      value={company?.id ?? ""}
                      onChange={(e) => setPresetChoice({ companyId: e.target.value, modelId: "" })}
                    >
                      <option value="" disabled>选择公司</option>
                      {LLM_COMPANY_PRESETS.map((entry) => (
                        <option key={entry.id} value={entry.id}>{entry.name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="flex min-w-0 flex-col gap-1.5 text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                    模型
                    <select
                      id="model-preset"
                      className="min-w-0 rounded-[8px] px-2.5 py-2 text-[13px] font-normal disabled:opacity-55"
                      style={inputStyle}
                      value={modelPreset?.id ?? ""}
                      disabled={!company}
                      onChange={(e) => {
                        const selectedModel = company?.models.find((entry) => entry.id === e.target.value);
                        if (!company || !selectedModel) return;

                        const matchingAccess = selectedModel.access.find(
                          (entry) => LLM_ACCESS_ROUTES[entry.route].baseUrl === baseUrl,
                        );
                        if (matchingAccess || selectedModel.access.length === 1) {
                          applyModelAccess(matchingAccess ?? selectedModel.access[0]);
                        } else {
                          setPresetChoice({ companyId: company.id, modelId: selectedModel.id });
                        }
                      }}
                    >
                      <option value="" disabled>选择模型</option>
                      {company?.models.map((entry) => (
                        <option key={entry.id} value={entry.id}>{entry.name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="flex min-w-0 flex-col gap-1.5 text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                    接入方式
                    <select
                      id="model-access"
                      className="min-w-0 rounded-[8px] px-2.5 py-2 text-[13px] font-normal disabled:opacity-55"
                      style={inputStyle}
                      value={activeRoute ?? ""}
                      disabled={!modelPreset}
                      onChange={(e) => {
                        const access = modelPreset?.access.find((entry) => entry.route === e.target.value);
                        if (access) applyModelAccess(access);
                      }}
                    >
                      <option value="" disabled>选择接入方式</option>
                      {modelPreset?.access.map((entry) => (
                        <option key={entry.route} value={entry.route}>{LLM_ACCESS_ROUTES[entry.route].name}</option>
                      ))}
                    </select>
                  </label>
                </div>
                {activeRoute === "ollama" && (
                  <p className="m-0 text-[11px]" style={{ color: "var(--text-muted)" }}>
                    请先在 Ollama 下载所选模型。
                  </p>
                )}
              </div>

              {/* API Key 输入（与下方设置统一保存） */}
              <label className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                    API Key {localEndpoint ? "（本地 Ollama 可留空）" : ""}
                  </span>
                  <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                    输入后点底部「保存修改」即自动加密存入
                  </span>
                </div>
                <input
                  type="password"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder={
                    apiKeyStatus.configured
                      ? `已配置（${apiKeyStatus.maskedTail ?? "****"}），留空则保持不变`
                      : "粘贴你的 API Key（如 sk-...）"
                  }
                  className="rounded-[8px] px-3 py-2 text-[13px] outline-none select-text"
                  style={inputStyle}
                />
              </label>

              <details className="text-[12px]" open={!activePreset}>
                <summary className="cursor-pointer font-medium" style={{ color: "var(--text-secondary)" }}>
                  手动配置接口地址和模型 ID
                </summary>
                <div className="mt-2.5 grid grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                      接口地址（Base URL）
                    </span>
                    <input
                      type="text"
                      value={draft.llmBaseUrl}
                      onChange={(e) => {
                        setDraft({ ...draft, llmBaseUrl: e.target.value });
                        setPresetChoice(null);
                        setTestResult(null);
                      }}
                      placeholder="https://api.deepseek.com/v1"
                      className="rounded-[8px] px-3 py-2 text-[13px] outline-none select-text"
                      style={inputStyle}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                      模型名称
                    </span>
                    <input
                      type="text"
                      value={draft.llmModel}
                      onChange={(e) => {
                        setDraft({ ...draft, llmModel: e.target.value });
                        setPresetChoice(null);
                        setTestResult(null);
                      }}
                      placeholder="例如 deepseek-flash"
                      className="rounded-[8px] px-3 py-2 text-[13px] outline-none select-text"
                      style={inputStyle}
                    />
                  </label>
                </div>
              </details>

              {/* 测试连接 */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    disabled={testing}
                    onClick={() => void handleTest()}
                    className="qb-transition inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border-0 px-3.5 py-1.5 text-[12px] font-medium"
                    style={{
                      backgroundColor: "var(--bg-subtle)",
                      color: "var(--text-primary)",
                      border: "1px solid var(--border-float)",
                    }}
                  >
                    {testing ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />}
                    <span>{testing ? "正在检测..." : "测试连接"}</span>
                  </button>
                  <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                    发一次极短探测请求，确认密钥与模型可用
                  </span>
                </div>

                {testResult && (
                  <div
                    className="rounded-[8px] px-3.5 py-2 text-[12px] leading-[1.5]"
                    style={{
                      backgroundColor: testResult.ok
                        ? "rgba(47, 111, 94, 0.12)"
                        : "rgba(234, 88, 12, 0.12)",
                      color: testResult.ok ? "var(--accent-save)" : "var(--accent-challenge)",
                    }}
                  >
                    {testResult.message}
                  </div>
                )}
              </div>

              {/* AI 线索生成方式与每日软上限 */}
              <div
                className="flex flex-col gap-3 pt-4"
                style={{ borderTop: "1px solid var(--border-hairline)" }}
              >
                <div className="flex flex-col gap-2">
                  <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                    AI 线索生成方式
                  </span>
                  <div className="grid grid-cols-2 gap-2.5">
                    {AI_GENERATE_MODES.map((opt) => {
                      const active = (draft.aiGenerateMode ?? "auto") === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => setDraft({ ...draft, aiGenerateMode: opt.value })}
                          className="qb-transition flex cursor-pointer flex-col gap-1 rounded-[10px] p-3 text-left"
                          style={{
                            backgroundColor: "var(--bg-subtle)",
                            border: active
                              ? "1.5px solid var(--accent-beacon)"
                              : "1px solid var(--border-hairline)",
                          }}
                        >
                          <span className="text-[12.5px] font-medium" style={{ color: "var(--text-primary)" }}>
                            {opt.title}
                          </span>
                          <span className="text-[11px] leading-[1.55]" style={{ color: "var(--text-muted)" }}>
                            {opt.desc}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {(draft.aiGenerateMode ?? "auto") === "auto" && (
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                        每日自动整理上限
                      </span>
                      <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        超限后自动转为按需生成，不影响手动单条触发
                      </span>
                    </div>
                    <select
                      aria-label="每日自动整理上限"
                      className="rounded-[8px] px-2.5 py-1.5 text-[12px]"
                      style={inputStyle}
                      value={draft.dailyAiLimit ?? 50}
                      onChange={(e) => setDraft({ ...draft, dailyAiLimit: Number(e.target.value) })}
                    >
                      {DAILY_AI_LIMIT_OPTIONS.map((limit) => (
                        <option key={limit} value={limit}>
                          {limit} 条 / 日
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            </div>
          )}

          {section === "voice" && (
            <div className="flex max-w-[460px] flex-col gap-5">
              <div>
                <h2 className="m-0 text-[16px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  语音输入
                </h2>
                <p className="mt-1 mb-0 text-[12px] leading-[1.6]" style={{ color: "var(--text-secondary)" }}>
                  填入科大讯飞实时语音转写密钥后，可在输入框内按 <code className="qb-mono">Alt+V</code> 或点击麦克风实时口述上屏。密钥仅加密存于本机。
                </p>
              </div>

              {voiceCredentialStatus.configured && (
                <div
                  className="flex items-center justify-between rounded-[10px] px-3.5 py-2.5 text-[12px]"
                  style={{
                    backgroundColor: "rgba(47, 111, 94, 0.10)",
                    color: "var(--accent-save)",
                  }}
                >
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <CheckCircle2 size={14} />
                    <span>
                      已就绪 · 密钥已加密托管（尾号 {voiceCredentialStatus.apiKeyMaskedTail ?? "****"}）
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setVoiceApiKeyInput("");
                      setVoiceApiSecretInput("");
                      setVoiceTestResult(null);
                      setDraft({ ...draft, voiceAppId: "" });
                      void onDeleteVoiceCredentials();
                    }}
                    className="qb-transition cursor-pointer rounded-[6px] border-0 bg-transparent px-2 py-0.5 text-[12px] underline hover:opacity-80"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    清除
                  </button>
                </div>
              )}

              <div className="flex flex-col gap-3.5">
                <label className="flex flex-col gap-1.5">
                  <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                    APPID
                  </span>
                  <input
                    type="text"
                    value={draft.voiceAppId ?? ""}
                    onChange={(e) => {
                      setDraft({ ...draft, voiceAppId: e.target.value });
                      setVoiceTestResult(null);
                    }}
                    placeholder="输入 APPID"
                    className="qb-mono rounded-[8px] px-3 py-2 text-[13px] outline-none select-text"
                    style={inputStyle}
                  />
                </label>

                <div className="grid grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                      APIKey
                    </span>
                    <input
                      type="password"
                      value={voiceApiKeyInput}
                      onChange={(e) => {
                        setVoiceApiKeyInput(e.target.value);
                        setVoiceTestResult(null);
                      }}
                      placeholder={
                        voiceCredentialStatus.apiKeyConfigured
                          ? `已配置（${voiceCredentialStatus.apiKeyMaskedTail ?? "****"}），留空不变`
                          : "粘贴 APIKey"
                      }
                      className="rounded-[8px] px-3 py-2 text-[13px] outline-none select-text"
                      style={inputStyle}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                      APISecret
                    </span>
                    <input
                      type="password"
                      value={voiceApiSecretInput}
                      onChange={(e) => {
                        setVoiceApiSecretInput(e.target.value);
                        setVoiceTestResult(null);
                      }}
                      placeholder={
                        voiceCredentialStatus.apiSecretConfigured
                          ? `已配置（${voiceCredentialStatus.apiSecretMaskedTail ?? "****"}），留空不变`
                          : "粘贴 APISecret"
                      }
                      className="rounded-[8px] px-3 py-2 text-[13px] outline-none select-text"
                      style={inputStyle}
                    />
                  </label>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    disabled={testingVoice}
                    onClick={() => void handleTestVoice()}
                    className="qb-transition inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border-0 px-3.5 py-1.5 text-[12px] font-medium"
                    style={{
                      backgroundColor: "var(--bg-subtle)",
                      color: "var(--text-primary)",
                      border: "1px solid var(--border-float)",
                    }}
                  >
                    {testingVoice ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />}
                    <span>{testingVoice ? "检测中..." : "测试连接"}</span>
                  </button>
                  <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                    验证密钥可用性，不消耗语音时长
                  </span>
                </div>

                {voiceTestResult && (
                  <div
                    className="rounded-[8px] px-3.5 py-2 text-[12px] leading-[1.5]"
                    style={{
                      backgroundColor: voiceTestResult.ok
                        ? "rgba(47, 111, 94, 0.12)"
                        : "rgba(234, 88, 12, 0.12)",
                      color: voiceTestResult.ok ? "var(--accent-save)" : "var(--accent-challenge)",
                    }}
                  >
                    {voiceTestResult.message}
                  </div>
                )}
              </div>
            </div>
          )}

          {section === "capture" && (
            <div className="flex max-w-[560px] flex-col gap-5">
              <div>
                <h2 className="m-0 text-[16px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  捕获与提醒节奏
                </h2>
              </div>

              {/* 操作速查卡 */}
              <div
                className="flex items-center justify-between gap-3 rounded-[10px] px-4 py-3 text-[12px]"
                style={{
                  backgroundColor: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                }}
              >
                <div className="flex flex-col gap-1 leading-[1.55]" style={{ color: "var(--text-secondary)" }}>
                  <div>
                    <strong style={{ color: "var(--text-primary)" }}>记下疑问：</strong>
                    双击键盘右 <code className="qb-mono">Alt</code>，或单击屏幕右缘停靠小块
                  </div>
                  <div>
                    <strong style={{ color: "var(--text-primary)" }}>打开主面板：</strong>
                    点击展开态输入框<strong>右上角面板图标</strong>，或点击系统托盘图标
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void onTriggerCaptureTest()}
                  className="qb-transition inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[8px] border-0 px-3 py-1.5 text-[12px] font-medium"
                  style={{ backgroundColor: "var(--accent-beacon)", color: "#fff" }}
                >
                  <Sparkles size={12} />
                  <span>试一下捕获窗</span>
                </button>
              </div>

              <div className="flex flex-col gap-2.5">
                <fieldset className="m-0 min-w-0 border-0 p-0">
                  <legend className="mb-2 p-0 text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
                    右侧亮灯提醒
                  </legend>
                  <div className="flex flex-wrap gap-2">
                    {REVEAL_MODES.map(({ value, label }) => (
                      <label
                        key={value}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12px]"
                        style={inputStyle}
                      >
                        <input
                          type="radio"
                          name="revealMode"
                          value={value}
                          checked={revealMode === value}
                          onChange={() => setDraft({
                            ...draft,
                            revealMode: value,
                            alwaysReveal: value === "immediate",
                          })}
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <p className="m-0 text-[12px] leading-[1.6]" style={{ color: "var(--text-muted)" }}>
                  {revealMode === "fixedWindow" && "每天在下列时段集中提示已整理好的问题。"}
                  {revealMode === "afterCapture" && "每条从记下时开始计时，满时且已整理好的问题会合并到右侧提示。"}
                  {revealMode === "immediate" && "有问题整理完成时，右侧小块就会亮灯。"}
                  随时可手动打开面板查看已整理的问题。
                </p>

                {revealMode === "afterCapture" && (
                  <label className="flex w-fit items-center gap-2 text-[12px]" style={{ color: "var(--text-primary)" }}>
                    记录后等待
                    <select
                      className="rounded-[8px] px-2.5 py-1.5"
                      style={inputStyle}
                      value={draft.revealDelayHours}
                      onChange={(e) => setDraft({ ...draft, revealDelayHours: Number(e.target.value) })}
                    >
                      {REVEAL_DELAY_HOURS.map((hours) => (
                        <option key={hours} value={hours}>{hours} 小时</option>
                      ))}
                    </select>
                  </label>
                )}

                {revealMode === "fixedWindow" && (
                  <div className="flex flex-wrap items-center gap-2">
                    {draft.revealWindows.map((win, idx) => (
                      <div
                        key={idx}
                        className="flex items-center gap-1.5 rounded-[8px] px-2.5 py-1.5"
                        style={inputStyle}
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
                          className="border-0 bg-transparent text-[12px] outline-none"
                          style={{ color: "var(--text-primary)" }}
                        />
                        <span style={{ color: "var(--text-muted)" }}>至</span>
                        <input
                          type="time"
                          aria-label={`时段 ${idx + 1} 结束`}
                          value={win.end}
                          onChange={(e) => {
                            const next = [...draft.revealWindows];
                            next[idx] = { ...win, end: e.target.value };
                            setDraft({ ...draft, revealWindows: next });
                          }}
                          className="border-0 bg-transparent text-[12px] outline-none"
                          style={{ color: "var(--text-primary)" }}
                        />
                        {draft.revealWindows.length > 1 && (
                          <button
                            type="button"
                            title="删除此时段"
                            onClick={() => {
                              const next = draft.revealWindows.filter((_, i) => i !== idx);
                              setDraft({ ...draft, revealWindows: next });
                            }}
                            className="cursor-pointer border-0 bg-transparent p-0.5 opacity-60 hover:opacity-100"
                            style={{ color: "var(--text-muted)" }}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    ))}

                    <button
                      type="button"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          revealWindows: [...draft.revealWindows, { start: "20:00", end: "22:00" }],
                        })
                      }
                      className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[8px] border-0 px-2.5 py-1.5 text-[12px] font-medium"
                      style={{ backgroundColor: "var(--bg-subtle)", color: "var(--text-secondary)" }}
                    >
                      <Plus size={12} />
                      <span>添加时段</span>
                    </button>
                  </div>
                )}

                <div className="mt-1 flex flex-col gap-2">
                  <label className="flex cursor-pointer items-center gap-2 text-[12px]">
                    <input
                      type="checkbox"
                      checked={draft.capturePaused}
                      onChange={(e) => setDraft({ ...draft, capturePaused: e.target.checked })}
                    />
                    <span style={{ color: "var(--text-secondary)" }}>
                      暂时停用全局快捷捕获（双击右 Alt 与点击停靠小块将不呼出输入框）
                    </span>
                  </label>
                </div>
              </div>

              {/* Shift+Enter 直接问 AI 预设 */}
              <div className="flex flex-col gap-2">
                <div>
                  <div className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
                    直接问 AI（Shift + Enter）
                  </div>
                  <div className="mt-0.5 text-[12px]" style={{ color: "var(--text-muted)" }}>
                    遇到必须马上搞懂的问题时，按 Shift+Enter 或点「去问 AI」会自动携带问题与上下文打开你选定的 AI 网页。
                  </div>
                </div>

                <div className="flex flex-wrap gap-1.5">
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
                        className="qb-transition cursor-pointer rounded-full border-0 px-3 py-1 text-[12px] font-medium"
                        style={{
                          backgroundColor: active ? "var(--text-primary)" : "var(--bg-subtle)",
                          color: active ? "var(--bg-canvas)" : "var(--text-secondary)",
                        }}
                      >
                        {preset.name}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => setCustomEscapeOpen(true)}
                    className="qb-transition cursor-pointer rounded-full border-0 px-3 py-1 text-[12px] font-medium"
                    style={{
                      backgroundColor: customEscapeOpen ? "var(--text-primary)" : "var(--bg-subtle)",
                      color: customEscapeOpen ? "var(--bg-canvas)" : "var(--text-secondary)",
                    }}
                  >
                    自定义地址
                  </button>
                </div>

                {customEscapeOpen && (
                  <label className="mt-1 flex flex-col gap-1">
                    <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      自定义网址（若目标支持 URL 传参，可用 {"{encoded_prompt}"} 占位）
                    </span>
                    <input
                      type="text"
                      value={draft.escapeTargetUrl}
                      onChange={(e) => setDraft({ ...draft, escapeTargetUrl: e.target.value })}
                      className="rounded-[8px] px-3 py-2 text-[12px] outline-none select-text"
                      style={inputStyle}
                    />
                  </label>
                )}
              </div>
            </div>
          )}

          {section === "export" && (
            <div className="flex max-w-[560px] flex-col gap-5">
              <div>
                <h2 className="m-0 text-[16px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  笔记导出与隐私保护
                </h2>
                <p className="mt-1 mb-0 text-[12px] leading-[1.6]" style={{ color: "var(--text-secondary)" }}>
                  批阅点击「存为笔记」后，卡片会自动写成标准 Markdown 文件，可直接指向你的 Obsidian / Logseq 笔记库。
                </p>
              </div>

              {/* 导出目录 + 一键打开 */}
              <div className="flex flex-col gap-1.5">
                <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                  本地 Markdown 保存目录
                </span>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={draft.exportDir}
                    onChange={(e) => setDraft({ ...draft, exportDir: e.target.value })}
                    className="flex-1 rounded-[8px] px-3 py-2 text-[13px] outline-none select-text"
                    style={inputStyle}
                  />
                  <button
                    type="button"
                    onClick={() => void onOpenExportDir()}
                    className="qb-transition inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[8px] border-0 px-3 py-2 text-[12px] font-medium"
                    style={{
                      backgroundColor: "var(--bg-subtle)",
                      color: "var(--text-primary)",
                      border: "1px solid var(--border-float)",
                    }}
                  >
                    <FolderOpen size={13} />
                    <span>打开目录</span>
                  </button>
                </div>
              </div>

              {/* 导出方式直观双卡片 */}
              <div className="flex flex-col gap-2">
                <span className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                  文件组织方式
                </span>
                <div className="grid grid-cols-2 gap-2.5">
                  {[
                    {
                      value: "single_file" as const,
                      title: "每条疑问独立成文",
                      desc: "生成单独 .md 文件带标签元数据，适合 Obsidian / Logseq",
                    },
                    {
                      value: "weekly_append" as const,
                      title: "按周汇总到同一份笔记",
                      desc: "每周自动追加进 QueryBeacon-周报.md，便于周末通读",
                    },
                  ].map((opt) => {
                    const active = draft.exportMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setDraft({ ...draft, exportMode: opt.value })}
                        className="qb-transition flex cursor-pointer flex-col gap-1 rounded-[10px] p-3 text-left"
                        style={{
                          backgroundColor: "var(--bg-subtle)",
                          border: active
                            ? "1.5px solid var(--accent-beacon)"
                            : "1px solid var(--border-hairline)",
                        }}
                      >
                        <span className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
                          {opt.title}
                        </span>
                        <span className="text-[11px] leading-[1.5]" style={{ color: "var(--text-muted)" }}>
                          {opt.desc}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 隐私保护黑名单 */}
              <div className="flex flex-col gap-3 pt-1">
                <div>
                  <div className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
                    隐私场景跳过自动抓取
                  </div>
                  <div className="mt-0.5 text-[12px]" style={{ color: "var(--text-muted)" }}>
                    仅在你主动呼出捕获窗的瞬间读取当前选中文本；命中以下软件或窗口标题关键词时，自动跳过文本抓取。
                  </div>
                </div>
                <label className="flex flex-col gap-1">
                  <span className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
                    跳过的软件进程名（逗号分隔）
                  </span>
                  <input
                    type="text"
                    value={blacklistAppsText}
                    onChange={(e) => setBlacklistAppsText(e.target.value)}
                    className="rounded-[8px] px-3 py-2 text-[12px] outline-none select-text"
                    style={inputStyle}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
                    跳过的窗口标题关键词（逗号分隔）
                  </span>
                  <input
                    type="text"
                    value={blacklistTitlesText}
                    onChange={(e) => setBlacklistTitlesText(e.target.value)}
                    className="rounded-[8px] px-3 py-2 text-[12px] outline-none select-text"
                    style={inputStyle}
                  />
                </label>
              </div>
            </div>
          )}

          {section === "shortcuts" && (
            <div className="flex max-w-[560px] flex-col gap-5">
              <h2 className="m-0 text-[16px] font-semibold" style={{ color: "var(--text-primary)" }}>
                快捷键与操作引导
              </h2>

              <ShortcutGroup
                title="打开窗口"
                items={[
                  {
                    keys: ["连按两次右 Alt"],
                    label: "打开捕获窗",
                    note: "想记录一段文字，可以先选中文字再打开。",
                  },
                  {
                    keys: ["点击屏幕右侧小块"],
                    label: "打开捕获窗",
                    note: "也可以先选中文字。按住小块上下拖动可调整位置。",
                  },
                  {
                    keys: ["悬停在右侧小块上"],
                    label: "查看待批阅入口",
                    note: "右侧小块亮灯时，悬停可看到待批阅入口，点击即可打开。",
                  },
                  {
                    keys: ["点击任务栏托盘图标"],
                    label: "打开主面板或显隐边缘信标",
                    note: "左键打开主面板；右键可一键「隐藏 / 显示边缘信标」（共享屏幕零露出，键盘双击仍可用）或暂停捕获。",
                  },
                ]}
              />

              <ShortcutGroup
                title="捕获窗"
                items={[
                  {
                    keys: ["Enter"],
                    label: "保存记录并返回原窗口",
                    note: "已选中文字或附带画面时，可以直接按 Enter 保存。",
                  },
                  {
                    keys: ["Alt + S"],
                    label: "附带或移除当前窗口画面",
                    note: "不离开键盘即可抓下当前 PPT / 视频画面；再按一次移除，也可直接 Ctrl + V 贴图。",
                  },
                  {
                    keys: ["Alt + X"],
                    label: "移除附带的来源和选中文字",
                    note: "记录与当前屏幕无关的灵感或杂念时，一键脱钩为纯文字记录。",
                  },
                  {
                    keys: ["Alt + V"],
                    label: "开始或停止语音输入",
                    note: "在「设置 → 语音输入」配置讯飞密钥后可用，实时口述上屏。",
                  },
                  {
                    keys: ["? / ! / ~"],
                    label: "用符号记录想法",
                    note: "选中文字或附带画面后，输入 ? 表示有疑问，! 表示出乎意料，~ 表示有联想。按 Enter 保存。",
                  },
                  {
                    keys: ["Shift + Enter"],
                    label: "打开外部 AI",
                    note: "复制问题及附带内容。若打开后未自动填入，按 Ctrl + V 粘贴。",
                  },
                  {
                    keys: ["Esc"],
                    label: "关闭捕获窗并丢弃草稿",
                    note: "点窗外或 10 秒无操作也会收起窗口，草稿会保留 3 分钟。",
                  },
                ]}
              />

              <ShortcutGroup
                title="主面板与待批阅"
                items={[
                  {
                    keys: ["空格"],
                    label: "展开或收起 AI 辅助线索",
                  },
                  {
                    keys: ["R"],
                    label: "标记 AI 理解有误",
                    note: "这条记录会移到「已阅」。想让 AI 重新分析，可直接展开 AI 辅助线索并点击「补词重算」。",
                  },
                  {
                    keys: ["↑ / ↓"],
                    label: "查看上一条或下一条待批阅记录",
                  },
                  {
                    keys: ["["],
                    label: "收起或展开左侧待批阅列表",
                  },
                  {
                    keys: ["Ctrl + Z"],
                    label: "撤销上一次批阅操作",
                    note: "将刚存为笔记或标为已阅的记录移回「待批阅」。",
                  },
                  {
                    keys: ["Ctrl + Z"],
                    label: "撤销上一次删除",
                    note: "在「全部记录」中，删除后 5 秒内可按快捷键或点击「撤销」。",
                  },
                  {
                    keys: ["Esc"],
                    label: "关闭主面板",
                    note: "正在编辑时，先按 Esc 退出输入，再按一次关闭。",
                  },
                ]}
              />

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void onTriggerCaptureTest()}
                  className="qb-transition inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[8px] border-0 px-3 py-1.5 text-[12px] font-medium"
                  style={{ backgroundColor: "var(--accent-beacon)", color: "#fff" }}
                >
                  <Zap size={12} />
                  <span>试一下捕获窗</span>
                </button>
              </div>
            </div>
          )}

          {section === "stats" && (
            <div className="flex max-w-[560px] flex-col gap-5">
              <div>
                <h2 className="m-0 text-[16px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  使用统计与后台诊断
                </h2>
                <p className="mt-1 mb-0 text-[12px] leading-[1.6]" style={{ color: "var(--text-secondary)" }}>
                  所有数据仅保存在本地 SQLite 数据库，绝不上传任何第三方统计服务。
                </p>
              </div>

              {telemetry ? (
                <>
                  {/* 通俗易懂的记录概览 */}
                  <div className="grid grid-cols-3 gap-2.5">
                    <StatTile label="累计记下问题" value={`${telemetry.totalCaptured}`} sub="含全部历史记录" />
                    <StatTile label="已存笔记" value={`${telemetry.exportedCount}`} sub="已写入本地 Markdown" accent="save" />
                    <StatTile label={STATUS_META.archived.label} value={`${telemetry.archivedCount}`} sub="可随时在记录中回看" />
                  </div>

                  {/* 队列健康状态条 */}
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] px-4 py-3 text-[12px]"
                    style={{
                      backgroundColor: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    <div className="flex flex-wrap items-center gap-3">
                      <span>整理中：{telemetry.queuedCount}</span>
                      <span>待批阅：{telemetry.readyCount}</span>
                      <span>整理失败：{telemetry.failedCount}</span>
                      <span>累计消耗 Token：{telemetry.totalTokens.toLocaleString()}</span>
                    </div>
                    {telemetry.failedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => void onRetryFailed()}
                        className="qb-transition inline-flex cursor-pointer items-center gap-1 rounded-[6px] border-0 px-2.5 py-1 text-[12px] font-medium"
                        style={{ backgroundColor: "var(--accent-beacon)", color: "#fff" }}
                      >
                        <RefreshCw size={12} />
                        <span>重试全部失败</span>
                      </button>
                    )}
                  </div>

                  {/* 高级自测诊断指标（默认折叠，不打扰日常用户） */}
                  <div>
                    <button
                      type="button"
                      onClick={() => setShowAdvancedMetrics((v) => !v)}
                      className="qb-transition flex w-full cursor-pointer items-center justify-between rounded-[8px] border-0 px-3.5 py-2 text-[12px] font-medium"
                      style={{ backgroundColor: "var(--bg-subtle)", color: "var(--text-secondary)" }}
                    >
                      <span className="flex items-center gap-1.5">
                        {showAdvancedMetrics ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span>高级 · v0.1 交互性能与产品自测指标</span>
                      </span>
                      <span style={{ color: "var(--text-muted)" }}>
                        {showAdvancedMetrics ? "收起" : "展开"}
                      </span>
                    </button>

                    {showAdvancedMetrics && (
                      <div className="mt-3 grid grid-cols-2 gap-2.5">
                        <StatTile
                          label="平均捕获耗时"
                          value={`${telemetry.avgCaptureDurationMs} ms`}
                          sub="目标 ≤ 3,000 ms"
                        />
                        <StatTile
                          label="P95 呼出延迟"
                          value={`${telemetry.p95OpenLatencyMs} ms`}
                          sub="目标 < 50 ms"
                        />
                        <StatTile
                          label="选中文本捕获率"
                          value={`${telemetry.l1CaptureRatePct}%`}
                          sub="呼出时成功带上下文比例"
                        />
                        <StatTile
                          label="直接问 AI 占比"
                          value={`${telemetry.escapeRatePct}%`}
                          sub={telemetry.escapeRateAlert ? "高于 30% 参考线" : "参考线 < 30%"}
                          alert={telemetry.escapeRateAlert}
                        />
                        <StatTile
                          label="理解有误标记率"
                          value={`${telemetry.contextDriftRatePct}%`}
                          sub="批阅时按 R 标记理解有误占比"
                        />
                        <StatTile
                          label="存为笔记转化率"
                          value={`${telemetry.exportConversionRatePct}%`}
                          sub="已批阅中存为笔记比例"
                        />
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="text-[12px]" style={{ color: "var(--text-muted)" }}>
                  正在读取统计数据...
                </div>
              )}
            </div>
          )}
        </div>

        {/* 底部统一保存条（统计与快捷键引导页为只读视图，隐藏保存条） */}
        {section !== "stats" && section !== "shortcuts" && (
          <div
            className="flex shrink-0 items-center justify-between px-7 py-3"
            style={{ borderTop: "1px solid var(--border-hairline)" }}
          >
            <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
              修改会实时生效，API Key 会自动加密写入 Windows 凭据库
            </span>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="qb-transition inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border-0 px-4 py-2 text-[13px] font-medium"
              style={{ backgroundColor: "var(--accent-save)", color: "#fff" }}
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
              <span>{saving ? "保存中..." : "保存修改"}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

interface StatTileProps {
  label: string;
  value: string;
  sub: string;
  accent?: "save";
  alert?: boolean;
}

function StatTile({ label, value, sub, accent, alert = false }: StatTileProps) {
  return (
    <div
      className="flex flex-col gap-1 rounded-[10px] px-3.5 py-3"
      style={{
        backgroundColor: "var(--bg-subtle)",
        border: alert ? "1px solid var(--accent-challenge)" : "1px solid var(--border-hairline)",
      }}
    >
      <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
        {label}
      </span>
      <span
        className="qb-mono text-[18px] font-semibold"
        style={{
          color: alert
            ? "var(--accent-challenge)"
            : accent === "save"
              ? "var(--accent-save)"
              : "var(--text-primary)",
        }}
      >
        {value}
      </span>
      <span
        className="inline-flex items-center gap-1 text-[11px]"
        style={{ color: alert ? "var(--accent-challenge)" : "var(--text-muted)" }}
      >
        {alert && <AlertTriangle size={11} />}
        <span>{sub}</span>
      </span>
    </div>
  );
}

interface ShortcutItem {
  keys: string[];
  label: string;
  note?: string;
}

interface ShortcutGroupProps {
  title: string;
  items: ShortcutItem[];
}

function ShortcutGroup({ title, items }: ShortcutGroupProps) {
  return (
    <div className="flex flex-col gap-2">
      <div className="text-[12px] font-semibold" style={{ color: "var(--text-primary)" }}>
        {title}
      </div>
      <div
        className="flex flex-col divide-y rounded-[10px]"
        style={{
          backgroundColor: "var(--bg-subtle)",
          border: "1px solid var(--border-hairline)",
        }}
      >
        {items.map((item, idx) => (
          <div
            key={`${item.label}-${idx}`}
            className="flex items-start justify-between gap-4 px-3.5 py-2.5"
            style={{
              borderColor: "var(--border-hairline)",
            }}
          >
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-medium" style={{ color: "var(--text-primary)" }}>
                {item.label}
              </div>
              {item.note && (
                <div className="mt-0.5 text-[11.5px] leading-[1.5]" style={{ color: "var(--text-muted)" }}>
                  {item.note}
                </div>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 pt-0.5">
              {item.keys.map((keyLabel) => (
                <kbd
                  key={keyLabel}
                  className="qb-mono inline-flex h-[22px] items-center rounded-[6px] px-2 text-[11px] font-medium"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--border-float)",
                  }}
                >
                  {keyLabel}
                </kbd>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
