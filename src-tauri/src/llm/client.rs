use crate::llm::prompts::{build_system_prompt, build_user_prompt, parse_analysis_json};
use crate::models::{AnalysisOutput, QueuedBeacon};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum LlmError {
    #[error("尚未配置 API Key")]
    MissingApiKey,
    #[error("网络请求失败：{0}")]
    Http(#[from] reqwest::Error),
    #[error("接口返回状态码 {0}")]
    ApiStatus(u16),
    #[error("模型输出解析失败：{0}")]
    ParseFailed(String),
}

pub fn is_local_endpoint(base_url: &str) -> bool {
    let lower = base_url.trim().to_ascii_lowercase();
    lower.starts_with("http://localhost")
        || lower.starts_with("http://127.0.0.1")
        || lower.starts_with("http://[::1]")
}

#[derive(Serialize)]
struct ChatRequest<'a> {
    model: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f32>,
    messages: Vec<ChatMessage<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_format: Option<ResponseFormat<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking: Option<ThinkingMode>,
}

#[derive(Serialize)]
struct PingRequest<'a> {
    model: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_completion_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking: Option<ThinkingMode>,
    messages: Vec<ChatMessage<'a>>,
}

#[derive(Clone, Copy, Serialize)]
struct ThinkingMode {
    #[serde(rename = "type")]
    kind: &'static str,
}

#[derive(Default)]
struct ModelOptions {
    openai_reasoning: bool,
    thinking: Option<ThinkingMode>,
}

impl ModelOptions {
    fn for_endpoint(base_url: &str, model: &str) -> Self {
        let url = reqwest::Url::parse(base_url).ok();
        match url.as_ref().and_then(reqwest::Url::host_str) {
            Some("api.openai.com") if model.starts_with("gpt-5") || model.starts_with("gpt-6") => {
                Self {
                    openai_reasoning: true,
                    ..Self::default()
                }
            }
            Some("api.deepseek.com") if model == "deepseek-flash" => Self {
                thinking: Some(ThinkingMode { kind: "disabled" }),
                ..Self::default()
            },
            _ => Self::default(),
        }
    }

    fn ping_request<'a>(&self, model: &'a str) -> PingRequest<'a> {
        PingRequest {
            model,
            max_tokens: (!self.openai_reasoning).then_some(8),
            max_completion_tokens: self.openai_reasoning.then_some(128),
            thinking: self.thinking,
            messages: vec![ChatMessage {
                role: "user",
                content: "Reply OK",
            }],
        }
    }
}

#[derive(Serialize)]
struct ChatMessage<'a> {
    role: &'a str,
    content: &'a str,
}

#[derive(Serialize)]
struct ResponseFormat<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
}

#[derive(Deserialize)]
struct ChatResponse {
    choices: Vec<ChatChoice>,
    usage: Option<UsageInfo>,
}

#[derive(Deserialize)]
struct ChatChoice {
    message: ChatChoiceMessage,
}

#[derive(Deserialize)]
struct ChatChoiceMessage {
    content: Option<String>,
}

#[derive(Deserialize)]
struct UsageInfo {
    total_tokens: Option<i64>,
}

pub struct LlmClient {
    http: reqwest::Client,
}

impl LlmClient {
    pub fn new() -> Result<Self, LlmError> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(45))
            .build()?;
        Ok(Self { http })
    }

    pub async fn analyze_beacon(
        &self,
        base_url: &str,
        api_key: &str,
        model: &str,
        beacon: &QueuedBeacon,
    ) -> Result<(AnalysisOutput, i64), LlmError> {
        if api_key.trim().is_empty() && !is_local_endpoint(base_url) {
            return Err(LlmError::MissingApiKey);
        }
        let effective_key = if api_key.trim().is_empty() {
            "ollama"
        } else {
            api_key.trim()
        };

        let endpoint = format!("{}/chat/completions", base_url.trim_end_matches('/'));
        let system_prompt = build_system_prompt();
        let user_prompt = build_user_prompt(beacon);
        let options = ModelOptions::for_endpoint(base_url, model);
        let send = |body: &ChatRequest<'_>| {
            self.http
                .post(&endpoint)
                .bearer_auth(effective_key)
                .json(body)
                .send()
        };

        let mut last_parse_err = String::new();
        let mut use_json_mode = true;
        for attempt in 0..3 {
            let mut body = ChatRequest {
                model,
                temperature: (use_json_mode && !options.openai_reasoning)
                    .then_some(if attempt == 0 { 0.3 } else { 0.1 }),
                messages: vec![
                    ChatMessage {
                        role: "system",
                        content: system_prompt,
                    },
                    ChatMessage {
                        role: "user",
                        content: &user_prompt,
                    },
                ],
                response_format: use_json_mode.then_some(ResponseFormat {
                    kind: "json_object",
                }),
                thinking: options.thinking,
            };

            let mut resp = send(&body).await?;
            if use_json_mode && matches!(resp.status().as_u16(), 400 | 422) {
                // Some compatible providers accept the JSON prompt but reject optional request parameters.
                use_json_mode = false;
                body.response_format = None;
                body.temperature = None;
                resp = send(&body).await?;
            }

            if !resp.status().is_success() {
                return Err(LlmError::ApiStatus(resp.status().as_u16()));
            }

            let parsed_resp: ChatResponse = resp.json().await?;
            let total_tokens = parsed_resp.usage.and_then(|u| u.total_tokens).unwrap_or(0);
            let content = parsed_resp
                .choices
                .into_iter()
                .next()
                .and_then(|c| c.message.content)
                .unwrap_or_default();

            match parse_analysis_json(&content) {
                Ok(output) => return Ok((output, total_tokens)),
                Err(err) => {
                    last_parse_err = err.to_string();
                }
            }
        }

        Err(LlmError::ParseFailed(last_parse_err))
    }

    pub async fn test_connection(
        &self,
        base_url: &str,
        api_key: &str,
        model: &str,
    ) -> Result<u64, LlmError> {
        if api_key.trim().is_empty() && !is_local_endpoint(base_url) {
            return Err(LlmError::MissingApiKey);
        }
        let effective_key = if api_key.trim().is_empty() {
            "ollama"
        } else {
            api_key.trim()
        };

        let endpoint = format!("{}/chat/completions", base_url.trim_end_matches('/'));
        let model = model.trim();
        let body = ModelOptions::for_endpoint(base_url, model).ping_request(model);

        let started = Instant::now();
        let resp = self
            .http
            .post(&endpoint)
            .bearer_auth(effective_key)
            .timeout(Duration::from_secs(15))
            .json(&body)
            .send()
            .await?;

        if !resp.status().is_success() {
            return Err(LlmError::ApiStatus(resp.status().as_u16()));
        }

        let _: ChatResponse = resp.json().await?;
        Ok(started.elapsed().as_millis() as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::ModelOptions;

    #[test]
    fn ping_parameters_match_provider() {
        for (base_url, model, token_field, thinking) in [
            (
                "https://api.openai.com/v1",
                "gpt-5.4-mini",
                "max_completion_tokens",
                false,
            ),
            (
                "https://openrouter.ai/api/v1",
                "google/gemini-3.5-flash",
                "max_tokens",
                false,
            ),
            (
                "https://api.deepseek.com/v1",
                "deepseek-flash",
                "max_tokens",
                true,
            ),
        ] {
            let options = ModelOptions::for_endpoint(base_url, model);
            let ping = serde_json::to_value(options.ping_request(model)).expect("request JSON");
            assert_eq!(ping["model"], model);
            assert!(ping[token_field].is_number());
            assert_ne!(
                ping["max_tokens"].is_null(),
                ping["max_completion_tokens"].is_null()
            );
            assert_eq!(
                ping["thinking"]["type"].as_str(),
                thinking.then_some("disabled")
            );
        }
    }
}
