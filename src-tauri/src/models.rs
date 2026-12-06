use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ContextSource {
    L1Selection,
    Stripped,
    PrivacyBlocked,
    None,
}

impl ContextSource {
    pub fn as_db_str(&self) -> &'static str {
        match self {
            Self::L1Selection => "L1_selection",
            Self::Stripped => "stripped",
            Self::PrivacyBlocked => "privacy_blocked",
            Self::None => "none",
        }
    }
}

pub(crate) fn classify_input_mode(raw_input: &str) -> &'static str {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        "zero_flag"
    } else if matches!(trimmed, "?" | "？" | "!" | "！" | "~" | "～") {
        "symbol_flag"
    } else {
        "text"
    }
}

pub(crate) const MAX_AI_TOPIC_TAGS: usize = 4;
pub(crate) const MAX_USER_TOPIC_TAGS: usize = 8;
const MAX_TOPIC_TAG_CHARS: usize = 20;
pub(crate) const MAX_DRAWER_GROUP_NAME_CHARS: usize = 32;
pub(crate) const DRAWER_GROUP_PALETTES: [&str; 5] = ["amber", "slate", "sage", "ivory", "rose"];

/// 规范化抽屉分组色系，非法值回落 `amber`。
pub(crate) fn normalize_drawer_group_palette(raw: Option<&str>) -> &'static str {
    let Some(candidate) = raw.map(str::trim) else {
        return DRAWER_GROUP_PALETTES[0];
    };
    DRAWER_GROUP_PALETTES
        .iter()
        .copied()
        .find(|palette| palette.eq_ignore_ascii_case(candidate))
        .unwrap_or(DRAWER_GROUP_PALETTES[0])
}

/// 清洗抽屉分组名称：去首尾空白，非空且限长 32 字符。
pub(crate) fn normalize_drawer_group_name(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("分组名称不能为空");
    }
    if trimmed.chars().count() > MAX_DRAWER_GROUP_NAME_CHARS {
        return Err("分组名称最多 32 个字符");
    }
    Ok(trimmed.to_string())
}

/// 清洗并归一化标签列表：去空白、去前导 `#`/`＃` 与末尾逗号、按大小写不敏感去重并限长限数。
pub(crate) fn normalize_topic_tags<I, S>(tags: I, max_count: usize) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for raw in tags {
        let cleaned = raw
            .as_ref()
            .trim()
            .trim_start_matches(['#', '＃'])
            .trim_end_matches([',', '，', ';', '；'])
            .trim();
        if cleaned.is_empty() || cleaned.chars().count() > MAX_TOPIC_TAG_CHARS {
            continue;
        }
        let key = cleaned.to_lowercase();
        if seen.insert(key) {
            out.push(cleaned.to_string());
            if out.len() >= max_count {
                break;
            }
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSessionContext {
    pub source: ContextSource,
    pub context_text: Option<String>,
    pub selection_char_len: usize,
    pub source_app: String,
    pub source_title: String,
    pub source_anchor: Option<String>,
    pub open_latency_ms: u64,
    #[serde(default)]
    pub has_staged_screenshot: bool,
    #[serde(default)]
    pub has_attached_image: bool,
    #[serde(default)]
    pub attached_image_cropped: bool,
    #[serde(default)]
    pub attached_image_width: Option<u32>,
    #[serde(default)]
    pub attached_image_height: Option<u32>,
    #[serde(default)]
    pub attached_image_bytes: Option<usize>,
}

impl CaptureSessionContext {
    pub fn selection_text(&self) -> Option<&str> {
        if self.source != ContextSource::L1Selection {
            return None;
        }
        self.context_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

impl Default for CaptureSessionContext {
    fn default() -> Self {
        Self {
            source: ContextSource::None,
            context_text: None,
            selection_char_len: 0,
            source_app: String::new(),
            source_title: String::new(),
            source_anchor: None,
            open_latency_ms: 0,
            has_staged_screenshot: false,
            has_attached_image: false,
            attached_image_cropped: false,
            attached_image_width: None,
            attached_image_height: None,
            attached_image_bytes: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureImagePreview {
    pub context: CaptureSessionContext,
    pub data_url: Option<String>,
    pub original_data_url: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureOpenedPayload {
    pub context: CaptureSessionContext,
    pub selection_preview_space: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PerspectiveKind {
    // 新版客观拓展与灵感视角
    Analogy,
    Concept,
    Action,
    Boundary,
    // 兼容历史记录中的旧视角枚举
    Mechanism,
    Challenge,
    History,
    Mvp,
    // 默认拓展视角，同时兼容未知枚举值兜底
    #[serde(other)]
    Extend,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerspectiveModule {
    pub kind: PerspectiveKind,
    pub label: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisOutput {
    pub restored_question: String,
    pub hook_sentence: String,
    pub core_insights: Vec<String>,
    pub modules: Vec<PerspectiveModule>,
    pub topic_tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCardItem {
    pub id: i64,
    pub uuid: String,
    pub status: String,
    pub raw_input: String,
    pub user_note: Option<String>,
    pub context_source: String,
    pub context_text: Option<String>,
    pub image_path: Option<String>,
    pub source_app: String,
    pub source_title: String,
    pub source_anchor: Option<String>,
    pub created_at: i64,
    pub touched_at: i64,
    pub analyzed_at: Option<i64>,
    pub reviewed_at: Option<i64>,
    pub exported_at: Option<i64>,
    pub exported_path: Option<String>,
    pub restored_question: String,
    pub hook_sentence: String,
    pub core_insights: Vec<String>,
    pub modules: Vec<PerspectiveModule>,
    pub topic_tags: Vec<String>,
    pub model_used: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawerGroupItem {
    pub id: i64,
    pub name: String,
    pub palette: String,
    pub sort_order: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeaconRecordItem {
    pub id: i64,
    pub uuid: String,
    pub status: String,
    pub discard_reason: Option<String>,
    pub drawer_group_id: Option<i64>,
    pub raw_input: String,
    pub user_note: Option<String>,
    pub context_source: String,
    pub context_text: Option<String>,
    pub image_path: Option<String>,
    pub source_app: String,
    pub source_title: String,
    pub source_anchor: Option<String>,
    pub created_at: i64,
    pub touched_at: i64,
    pub analyzed_at: Option<i64>,
    pub reviewed_at: Option<i64>,
    pub exported_at: Option<i64>,
    pub exported_path: Option<String>,
    pub trashed_at: Option<i64>,
    pub restored_question: Option<String>,
    pub hook_sentence: Option<String>,
    pub core_insights: Vec<String>,
    pub modules: Vec<PerspectiveModule>,
    pub topic_tags: Vec<String>,
    pub model_used: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EdgeVisualState {
    Idle,
    Locked,
    Revealed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeStatePayload {
    pub visual_state: EdgeVisualState,
    pub ready_count: usize,
    pub estimated_minutes: usize,
    pub capture_paused: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeWindow {
    pub start: String,
    pub end: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeMode {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportMode {
    SingleFile,
    WeeklyAppend,
}

fn default_edge_anchor_y_ratio() -> f64 {
    0.50
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RevealMode {
    FixedWindow,
    AfterCapture,
    Immediate,
}

fn default_reveal_delay_hours() -> u32 {
    5
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiGenerateMode {
    #[default]
    Auto,
    Manual,
}

fn default_daily_ai_limit() -> u32 {
    50
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: ThemeMode,
    pub reveal_windows: Vec<TimeWindow>,
    pub always_reveal: bool,
    #[serde(default)]
    pub reveal_mode: Option<RevealMode>,
    #[serde(default = "default_reveal_delay_hours")]
    pub reveal_delay_hours: u32,
    pub llm_base_url: String,
    pub llm_model: String,
    #[serde(default)]
    pub ai_generate_mode: AiGenerateMode,
    #[serde(default = "default_daily_ai_limit")]
    pub daily_ai_limit: u32,
    pub export_dir: String,
    pub export_mode: ExportMode,
    pub escape_target_url: String,
    pub privacy_blacklist_apps: Vec<String>,
    pub privacy_blacklist_titles: Vec<String>,
    pub capture_paused: bool,
    #[serde(default)]
    pub edge_hidden: bool,
    #[serde(default = "default_edge_anchor_y_ratio")]
    pub edge_anchor_y_ratio: f64,
    #[serde(default)]
    pub voice_app_id: String,
}

impl AppSettings {
    pub fn effective_reveal_mode(&self) -> RevealMode {
        match self.reveal_mode {
            Some(mode) => mode,
            None if self.always_reveal => RevealMode::Immediate,
            None => RevealMode::FixedWindow,
        }
    }

    pub fn with_default_export_dir(export_dir: String) -> Self {
        Self {
            theme: ThemeMode::System,
            reveal_windows: vec![
                TimeWindow {
                    start: "12:00".to_string(),
                    end: "13:30".to_string(),
                },
                TimeWindow {
                    start: "18:00".to_string(),
                    end: "23:00".to_string(),
                },
            ],
            always_reveal: false,
            reveal_mode: Some(RevealMode::FixedWindow),
            reveal_delay_hours: default_reveal_delay_hours(),
            llm_base_url: "https://api.deepseek.com/v1".to_string(),
            llm_model: "deepseek-flash".to_string(),
            ai_generate_mode: AiGenerateMode::Auto,
            daily_ai_limit: default_daily_ai_limit(),
            export_dir,
            export_mode: ExportMode::SingleFile,
            escape_target_url: "https://chatgpt.com/?q={encoded_prompt}".to_string(),
            privacy_blacklist_apps: vec![
                "1password.exe".to_string(),
                "bitwarden.exe".to_string(),
                "keepass.exe".to_string(),
                "keepassxc.exe".to_string(),
                "enpass.exe".to_string(),
            ],
            privacy_blacklist_titles: vec![
                "隐私".to_string(),
                "无痕".to_string(),
                "inprivate".to_string(),
                "incognito".to_string(),
                "password".to_string(),
                "vault".to_string(),
            ],
            capture_paused: false,
            edge_hidden: false,
            edge_anchor_y_ratio: default_edge_anchor_y_ratio(),
            voice_app_id: String::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureDragState {
    pub docked_to_edge: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyStatus {
    pub configured: bool,
    pub masked_tail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCredentialStatus {
    pub configured: bool,
    pub api_key_configured: bool,
    pub api_key_masked_tail: Option<String>,
    pub api_secret_configured: bool,
    pub api_secret_masked_tail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStatePayload {
    pub session_id: u64,
    pub state: String,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscriptPayload {
    pub session_id: u64,
    pub committed_text: String,
    pub partial_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySummary {
    pub total_captured: usize,
    pub queued_count: usize,
    pub ready_count: usize,
    pub expired_count: usize,
    pub failed_count: usize,
    pub exported_count: usize,
    pub archived_count: usize,
    pub escalated_count: usize,
    pub avg_capture_duration_ms: u64,
    pub p95_open_latency_ms: u64,
    pub l1_capture_rate_pct: f64,
    pub escape_rate_pct: f64,
    pub escape_rate_alert: bool,
    pub context_drift_rate_pct: f64,
    pub export_conversion_rate_pct: f64,
    pub total_tokens: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscardReason {
    LowValue,
    ContextDrift,
}

impl DiscardReason {
    pub fn as_db_str(&self) -> &'static str {
        match self {
            Self::LowValue => "low_value",
            Self::ContextDrift => "context_drift",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewTab {
    Review,
    Records,
    Telemetry,
    Settings,
    SettingsVoice,
}

impl ReviewTab {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Review => "review",
            Self::Records => "records",
            Self::Telemetry => "telemetry",
            Self::Settings => "settings",
            Self::SettingsVoice => "settings_voice",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EscapeResult {
    pub used_url_param: bool,
    pub target_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub file_path: String,
}

#[derive(Debug, Clone)]
pub struct QueuedBeacon {
    pub id: i64,
    pub raw_input: String,
    pub input_mode: String,
    pub context_source: String,
    pub context_text: Option<String>,
    pub image_path: Option<String>,
    pub user_hint: Option<String>,
}
