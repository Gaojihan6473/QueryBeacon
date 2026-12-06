export type ContextSource = "L1Selection" | "Stripped" | "PrivacyBlocked" | "None";

export interface CaptureSessionContext {
  source: ContextSource;
  contextText: string | null;
  selectionCharLen: number;
  sourceApp: string;
  sourceTitle: string;
  sourceAnchor: string | null;
  openLatencyMs: number;
  hasStagedScreenshot?: boolean;
  hasAttachedImage?: boolean;
  attachedImageCropped?: boolean;
  attachedImageWidth?: number | null;
  attachedImageHeight?: number | null;
  attachedImageBytes?: number | null;
}

export interface CaptureImagePreview {
  context: CaptureSessionContext;
  dataUrl: string | null;
  originalDataUrl: string | null;
}

export interface CaptureOpenedPayload {
  context: CaptureSessionContext;
  selectionPreviewSpace: number;
}

export type BeaconStatus =
  | "queued"
  | "processing"
  | "ready"
  | "expired"
  | "failed"
  | "escalated"
  | "exported"
  | "archived"
  | "trashed";

export type PerspectiveKind =
  | "extend"
  | "analogy"
  | "concept"
  | "action"
  | "boundary"
  | "mechanism"
  | "challenge"
  | "history"
  | "mvp";

export interface PerspectiveModule {
  kind: PerspectiveKind;
  label: string;
  content: string;
}

export interface ReviewCardItem {
  id: number;
  uuid: string;
  status: BeaconStatus;
  rawInput: string;
  userNote: string | null;
  contextSource: string;
  contextText: string | null;
  imagePath: string | null;
  sourceApp: string;
  sourceTitle: string;
  sourceAnchor: string | null;
  createdAt: number;
  touchedAt: number;
  analyzedAt: number | null;
  reviewedAt: number | null;
  exportedAt: number | null;
  exportedPath: string | null;
  restoredQuestion: string;
  hookSentence: string;
  coreInsights: string[];
  modules: PerspectiveModule[];
  topicTags: string[];
  modelUsed: string;
}

export type DrawerGroupPalette = "amber" | "slate" | "sage" | "ivory" | "rose";

export interface DrawerGroupItem {
  id: number;
  name: string;
  palette: DrawerGroupPalette;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface BeaconRecordItem {
  id: number;
  uuid: string;
  status: BeaconStatus;
  discardReason: DiscardReason | null;
  drawerGroupId: number | null;
  rawInput: string;
  userNote: string | null;
  contextSource: string;
  contextText: string | null;
  imagePath: string | null;
  sourceApp: string;
  sourceTitle: string;
  sourceAnchor: string | null;
  createdAt: number;
  touchedAt: number;
  analyzedAt: number | null;
  reviewedAt: number | null;
  exportedAt: number | null;
  exportedPath: string | null;
  trashedAt: number | null;
  restoredQuestion: string | null;
  hookSentence: string | null;
  coreInsights: string[];
  modules: PerspectiveModule[];
  topicTags: string[];
  modelUsed: string | null;
}

export interface LlmTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
}

export type EdgeVisualState = "idle" | "locked" | "revealed";

export interface EdgeStatePayload {
  visualState: EdgeVisualState;
  readyCount: number;
  estimatedMinutes: number;
  capturePaused: boolean;
}

export interface TimeWindow {
  start: string;
  end: string;
}

export type ThemeMode = "system" | "light" | "dark";
export type ExportMode = "single_file" | "weekly_append";

export type RevealMode = "fixedWindow" | "afterCapture" | "immediate";
export type AiGenerateMode = "auto" | "manual";

export interface AppSettings {
  theme: ThemeMode;
  revealWindows: TimeWindow[];
  alwaysReveal: boolean;
  revealMode: RevealMode | null;
  revealDelayHours: number;
  llmBaseUrl: string;
  llmModel: string;
  aiGenerateMode: AiGenerateMode;
  dailyAiLimit: number;
  exportDir: string;
  exportMode: ExportMode;
  escapeTargetUrl: string;
  privacyBlacklistApps: string[];
  privacyBlacklistTitles: string[];
  capturePaused: boolean;
  edgeHidden: boolean;
  edgeAnchorYRatio: number;
  voiceAppId: string;
}

export interface CaptureDragState {
  dockedToEdge: boolean;
}

export interface ApiKeyStatus {
  configured: boolean;
  maskedTail: string | null;
}

export interface VoiceCredentialStatus {
  configured: boolean;
  apiKeyConfigured: boolean;
  apiKeyMaskedTail: string | null;
  apiSecretConfigured: boolean;
  apiSecretMaskedTail: string | null;
}

export type VoiceSessionState = "idle" | "connecting" | "recording" | "error";

export interface VoiceStatePayload {
  sessionId: number;
  state: VoiceSessionState;
  message: string | null;
}

export interface VoiceTranscriptPayload {
  sessionId: number;
  committedText: string;
  partialText: string;
}

export interface TelemetrySummary {
  totalCaptured: number;
  queuedCount: number;
  readyCount: number;
  expiredCount: number;
  failedCount: number;
  exportedCount: number;
  archivedCount: number;
  escalatedCount: number;
  avgCaptureDurationMs: number;
  p95OpenLatencyMs: number;
  l1CaptureRatePct: number;
  escapeRatePct: number;
  escapeRateAlert: boolean;
  contextDriftRatePct: number;
  exportConversionRatePct: number;
  totalTokens: number;
}

export type DiscardReason = "low_value" | "context_drift";
export type ReviewTab = "review" | "records" | "telemetry" | "settings" | "settings_voice";

export interface EscapeResult {
  usedUrlParam: boolean;
  targetUrl: string;
}

export interface ExportResult {
  filePath: string;
}
