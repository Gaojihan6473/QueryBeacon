import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ApiKeyStatus,
  AppSettings,
  BeaconRecordItem,
  CaptureDragState,
  CaptureImagePreview,
  CaptureOpenedPayload,
  CaptureSessionContext,
  DiscardReason,
  DrawerGroupItem,
  DrawerGroupPalette,
  EdgeStatePayload,
  EscapeResult,
  ExportResult,
  LlmTestResult,
  ReviewCardItem,
  ReviewTab,
  TelemetrySummary,
  VoiceCredentialStatus,
  VoiceStatePayload,
  VoiceTranscriptPayload,
} from "./types";

export const ipc = {
  getCaptureContext: (): Promise<CaptureSessionContext> =>
    invoke<CaptureSessionContext>("get_capture_context"),

  stripCaptureContext: (): Promise<CaptureSessionContext> =>
    invoke<CaptureSessionContext>("strip_capture_context"),

  attachCaptureScreenshot: (): Promise<CaptureImagePreview> =>
    invoke<CaptureImagePreview>("attach_capture_screenshot"),

  attachClipboardImage: (imageDataUrl: string): Promise<CaptureImagePreview> =>
    invoke<CaptureImagePreview>("attach_clipboard_image", { imageDataUrl }),

  cropCaptureScreenshot: (
    x: number,
    y: number,
    width: number,
    height: number,
  ): Promise<CaptureImagePreview> =>
    invoke<CaptureImagePreview>("crop_capture_screenshot", { x, y, width, height }),

  restoreCaptureScreenshot: (): Promise<CaptureImagePreview> =>
    invoke<CaptureImagePreview>("restore_capture_screenshot"),

  removeCaptureScreenshot: (): Promise<CaptureSessionContext> =>
    invoke<CaptureSessionContext>("remove_capture_screenshot"),

  getCaptureImagePreview: (): Promise<CaptureImagePreview> =>
    invoke<CaptureImagePreview>("get_capture_image_preview"),

  getBeaconImageDataUrl: (beaconId: number): Promise<string | null> =>
    invoke<string | null>("get_beacon_image_data_url", { beaconId }),

  submitBeacon: (rawInput: string, captureDurationMs: number): Promise<void> =>
    invoke<void>("submit_beacon", { rawInput, captureDurationMs }),

  escapeToAi: (rawInput: string, captureDurationMs: number): Promise<EscapeResult> =>
    invoke<EscapeResult>("escape_to_ai", { rawInput, captureDurationMs }),

  cancelCapture: (): Promise<void> => invoke<void>("cancel_capture"),

  finishCaptureHide: (
    flashEdge: boolean,
    restoreFocus = true,
    keepImageDraft = false,
  ): Promise<void> =>
    invoke<void>("finish_capture_hide", { flashEdge, restoreFocus, keepImageDraft }),

  openCaptureFromEdge: (): Promise<void> => invoke<void>("open_capture_from_edge"),

  resizeCaptureWindow: (cardHeight: number): Promise<void> =>
    invoke<void>("resize_capture_window", { cardHeight }),

  beginEdgeDrag: (): Promise<void> => invoke<void>("begin_edge_drag"),

  updateEdgeDrag: (): Promise<void> => invoke<void>("update_edge_drag"),

  endEdgeDrag: (): Promise<void> => invoke<void>("end_edge_drag"),

  beginCaptureDrag: (): Promise<void> => invoke<void>("begin_capture_drag"),

  updateCaptureDrag: (): Promise<CaptureDragState> =>
    invoke<CaptureDragState>("update_capture_drag"),

  endCaptureDrag: (): Promise<CaptureDragState> =>
    invoke<CaptureDragState>("end_capture_drag"),

  getEdgeState: (): Promise<EdgeStatePayload> =>
    invoke<EdgeStatePayload>("get_edge_state"),

  openReviewWindow: (initialTab?: ReviewTab): Promise<void> =>
    invoke<void>("open_review_window", { initialTab: initialTab ?? null }),

  closeReviewWindow: (): Promise<void> => invoke<void>("close_review_window"),

  minimizeReviewWindow: (): Promise<void> => invoke<void>("minimize_review_window"),

  toggleMaximizeReviewWindow: (): Promise<boolean> =>
    invoke<boolean>("toggle_maximize_review_window"),

  isReviewWindowMaximized: (): Promise<boolean> =>
    invoke<boolean>("is_review_window_maximized"),

  getAppVersion: (): Promise<string> => getVersion(),

  triggerCaptureTest: (): Promise<void> => invoke<void>("trigger_capture_test"),

  listReadyBeacons: (): Promise<ReviewCardItem[]> =>
    invoke<ReviewCardItem[]>("list_ready_beacons"),

  listAllRecords: (): Promise<BeaconRecordItem[]> =>
    invoke<BeaconRecordItem[]>("list_all_records"),

  listTrashedRecords: (): Promise<BeaconRecordItem[]> =>
    invoke<BeaconRecordItem[]>("list_trashed_records"),

  listDrawerGroups: (): Promise<DrawerGroupItem[]> =>
    invoke<DrawerGroupItem[]>("list_drawer_groups"),

  getDrawerUnfiledSortOrder: (): Promise<number | null> =>
    invoke<number | null>("get_drawer_unfiled_sort_order"),

  createDrawerGroup: (
    name: string,
    palette: DrawerGroupPalette | null,
    beaconIds: number[],
  ): Promise<DrawerGroupItem> =>
    invoke<DrawerGroupItem>("create_drawer_group", {
      name,
      palette,
      beaconIds,
    }),

  renameDrawerGroup: (groupId: number, name: string): Promise<DrawerGroupItem> =>
    invoke<DrawerGroupItem>("rename_drawer_group", { groupId, name }),

  deleteDrawerGroup: (groupId: number): Promise<void> =>
    invoke<void>("delete_drawer_group", { groupId }),

  moveBeaconToGroup: (beaconId: number, groupId: number | null): Promise<void> =>
    invoke<void>("move_beacon_to_group", { beaconId, groupId }),

  moveBeaconToDraft: (beaconId: number): Promise<void> =>
    invoke<void>("move_beacon_to_draft", { beaconId }),


  reorderDrawerGroups: (groupIds: (number | null)[]): Promise<void> =>
    invoke<void>("reorder_drawer_groups", { groupIds }),

  markBeaconViewed: (beaconId: number): Promise<boolean> =>
    invoke<boolean>("mark_beacon_viewed", { beaconId }),

  createBlankDraft: (rawInput: string, userNote?: string | null): Promise<ReviewCardItem> =>
    invoke<ReviewCardItem>("create_blank_draft", {
      rawInput,
      userNote: userNote ?? null,
    }),

  trashBeacon: (beaconId: number): Promise<void> =>
    invoke<void>("trash_beacon", { beaconId }),

  undoTrashBeacon: (beaconId: number): Promise<void> =>
    invoke<void>("undo_trash_beacon", { beaconId }),

  restoreFromTrash: (beaconId: number): Promise<void> =>
    invoke<void>("restore_from_trash", { beaconId }),

  permanentlyDeleteBeacon: (beaconId: number): Promise<void> =>
    invoke<void>("permanently_delete_beacon", { beaconId }),

  emptyTrash: (): Promise<number> => invoke<number>("empty_trash"),

  saveBeaconText: (beaconId: number, rawInput: string): Promise<string> =>
    invoke<string>("save_beacon_text", { beaconId, rawInput }),

  saveUserNote: (beaconId: number, userNote: string): Promise<string | null> =>
    invoke<string | null>("save_user_note", { beaconId, userNote }),

  saveBeaconTags: (beaconId: number, tags: string[]): Promise<string[]> =>
    invoke<string[]>("save_beacon_tags", { beaconId, tags }),

  reanalyzeBeaconWithHint: (beaconId: number, hint: string): Promise<void> =>
    invoke<void>("reanalyze_beacon_with_hint", { beaconId, hint }),

  reviewExportBeacon: (beaconId: number): Promise<ExportResult> =>
    invoke<ExportResult>("review_export_beacon", { beaconId }),

  reviewArchiveBeacon: (beaconId: number, reason: DiscardReason): Promise<void> =>
    invoke<void>("review_archive_beacon", { beaconId, reason }),

  restoreBeaconToReady: (beaconId: number): Promise<string> =>
    invoke<string>("restore_beacon_to_ready", { beaconId }),

  retrySingleBeacon: (beaconId: number): Promise<void> =>
    invoke<void>("retry_single_beacon", { beaconId }),

  deleteBeacon: (beaconId: number): Promise<number> =>
    invoke<number>("delete_beacon", { beaconId }),

  undoDeleteBeacon: (beaconId: number): Promise<void> =>
    invoke<void>("undo_delete_beacon", { beaconId }),

  escapeRecordToAi: (beaconId: number): Promise<EscapeResult> =>
    invoke<EscapeResult>("escape_record_to_ai", { beaconId }),

  openExternalAnchor: (target: string): Promise<void> =>
    invoke<void>("open_external_anchor", { target }),

  openExportDirectory: (): Promise<string> =>
    invoke<string>("open_export_directory"),

  copyTextToClipboard: (text: string): Promise<void> =>
    invoke<void>("copy_text_to_clipboard", { text }),

  testLlmConnection: (
    baseUrl: string,
    model: string,
    apiKeyOverride?: string,
  ): Promise<LlmTestResult> =>
    invoke<LlmTestResult>("test_llm_connection", {
      baseUrl,
      model,
      apiKeyOverride: apiKeyOverride ?? null,
    }),

  getTelemetrySummary: (): Promise<TelemetrySummary> =>
    invoke<TelemetrySummary>("get_telemetry_summary"),

  retryFailedBeacons: (): Promise<number> =>
    invoke<number>("retry_failed_beacons"),

  getSettings: (): Promise<AppSettings> => invoke<AppSettings>("get_settings"),

  saveSettings: (settings: AppSettings): Promise<void> =>
    invoke<void>("save_settings", { settings }),

  getApiKeyStatus: (): Promise<ApiKeyStatus> =>
    invoke<ApiKeyStatus>("get_api_key_status"),

  saveApiKey: (apiKey: string): Promise<ApiKeyStatus> =>
    invoke<ApiKeyStatus>("save_api_key", { apiKey }),

  deleteApiKey: (): Promise<ApiKeyStatus> =>
    invoke<ApiKeyStatus>("delete_api_key"),

  getVoiceCredentialStatus: (): Promise<VoiceCredentialStatus> =>
    invoke<VoiceCredentialStatus>("get_voice_credential_status"),

  saveVoiceCredentials: (
    appId: string,
    apiKey?: string,
    apiSecret?: string,
  ): Promise<VoiceCredentialStatus> =>
    invoke<VoiceCredentialStatus>("save_voice_credentials", {
      appId,
      apiKey: apiKey ?? null,
      apiSecret: apiSecret ?? null,
    }),

  deleteVoiceCredentials: (): Promise<VoiceCredentialStatus> =>
    invoke<VoiceCredentialStatus>("delete_voice_credentials"),

  testVoiceConnection: (
    appId: string,
    apiKeyOverride?: string,
    apiSecretOverride?: string,
  ): Promise<LlmTestResult> =>
    invoke<LlmTestResult>("test_voice_connection", {
      appId,
      apiKeyOverride: apiKeyOverride ?? null,
      apiSecretOverride: apiSecretOverride ?? null,
    }),

  startVoiceInput: (): Promise<number> => invoke<number>("start_voice_input"),

  stopVoiceInput: (abort = false): Promise<void> =>
    invoke<void>("stop_voice_input", { abort }),

  splashReady: (): Promise<void> => invoke<void>("splash_ready"),

  finishSplash: (): Promise<void> => invoke<void>("finish_splash"),

  edgeDockPrepared: (): Promise<boolean> => invoke<boolean>("edge_dock_prepared"),

  onEdgeDocked: (handler: (settleFirst: boolean) => void): Promise<UnlistenFn> =>
    listen<boolean>("beacon:edge-docked", (event) => handler(event.payload)),

  onCaptureOpened: (
    handler: (opened: CaptureOpenedPayload) => void,
  ): Promise<UnlistenFn> =>
    listen<CaptureOpenedPayload>("beacon:capture-opened", (e) => handler(e.payload)),

  onEdgeState: (
    handler: (state: EdgeStatePayload) => void,
  ): Promise<UnlistenFn> =>
    listen<EdgeStatePayload>("beacon:edge-state", (e) => handler(e.payload)),

  onCaptureFlash: (handler: () => void): Promise<UnlistenFn> =>
    listen<void>("beacon:capture-flash", () => handler()),

  onEdgeHover: (handler: (hovered: boolean) => void): Promise<UnlistenFn> =>
    listen<boolean>("beacon:edge-hover", (e) => handler(e.payload)),

  onEdgeCaptureOpen: (handler: (open: boolean) => void): Promise<UnlistenFn> =>
    listen<boolean>("beacon:edge-capture-open", (e) => handler(e.payload)),

  onReviewSwitchTab: (handler: (tab: ReviewTab) => void): Promise<UnlistenFn> =>
    listen<ReviewTab>("beacon:review-tab", (e) => handler(e.payload)),

  onReviewMaximizedChanged: (handler: (maximized: boolean) => void): Promise<UnlistenFn> =>
    listen<boolean>("beacon:review-maximized", (e) => handler(e.payload)),

  onDataChanged: (handler: () => void): Promise<UnlistenFn> =>
    listen<void>("beacon:data-changed", () => handler()),

  onThemeChanged: (handler: (theme: AppSettings["theme"]) => void): Promise<UnlistenFn> =>
    listen<AppSettings["theme"]>("beacon:theme-changed", (e) => handler(e.payload)),

  onVoiceState: (handler: (state: VoiceStatePayload) => void): Promise<UnlistenFn> =>
    listen<VoiceStatePayload>("beacon:voice-state", (e) => handler(e.payload)),

  onVoiceTranscript: (
    handler: (payload: VoiceTranscriptPayload) => void,
  ): Promise<UnlistenFn> =>
    listen<VoiceTranscriptPayload>("beacon:voice-transcript", (e) => handler(e.payload)),

  onVoiceConfigChanged: (handler: (configured: boolean) => void): Promise<UnlistenFn> =>
    listen<boolean>("beacon:voice-config-changed", (e) => handler(e.payload)),
};
