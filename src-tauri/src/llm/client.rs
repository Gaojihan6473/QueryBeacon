use crate::llm::prompts::{
    build_system_prompt, build_user_prompt, parse_analysis_json_with_candidates,
};
use crate::models::{AnalysisOutput, ContextSource, QueuedBeacon};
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
    #[error("当前模型暂不支持图片输入")]
    VisionNotSupported,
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
                content: MessageContent::Text("Reply OK"),
            }],
        }
    }
}

#[derive(Serialize)]
#[serde(untagged)]
enum MessageContent<'a> {
    Text(&'a str),
    Parts(Vec<ContentPart<'a>>),
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ContentPart<'a> {
    Text { text: &'a str },
    ImageUrl { image_url: ImageUrlPayload<'a> },
}

#[derive(Serialize)]
struct ImageUrlPayload<'a> {
    url: &'a str,
}

#[derive(Serialize)]
struct ChatMessage<'a> {
    role: &'a str,
    content: MessageContent<'a>,
}

fn looks_like_vision_unsupported(err_body: &str) -> bool {
    let lower = err_body.to_ascii_lowercase();
    [
        "image_url",
        "does not support image",
        "not support image",
        "unsupported image",
        "multimodal",
        "vision",
        "content must be a string",
        "expected a string",
        "unknown variant `image_url`",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

fn has_text_fallback(beacon: &QueuedBeacon) -> bool {
    if !beacon.raw_input.trim().is_empty() {
        return true;
    }
    beacon.context_source == ContextSource::L1Selection.as_db_str()
        && beacon
            .context_text
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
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
            .timeout(Duration::from_secs(60))
            .build()?;
        Ok(Self { http })
    }

    pub async fn analyze_beacon(
        &self,
        base_url: &str,
        api_key: &str,
        model: &str,
        beacon: &QueuedBeacon,
        image_data_url: Option<&str>,
        frequent_tags: &[String],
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
        let mut active_image = image_data_url.filter(|s| !s.trim().is_empty());

        for attempt in 0..3 {
            let mut user_prompt = build_user_prompt(beacon, active_image.is_some(), frequent_tags);
            let mut resp = send(&build_chat_request(
                model,
                attempt,
                use_json_mode,
                &options,
                system_prompt,
                &user_prompt,
                active_image,
            ))
            .await?;

            if matches!(resp.status().as_u16(), 400 | 422) {
                let status_code = resp.status().as_u16();
                let err_body = resp.text().await.unwrap_or_default();
                let vision_rejected =
                    active_image.is_some() && looks_like_vision_unsupported(&err_body);

                if vision_rejected {
                    if !has_text_fallback(beacon) {
                        return Err(LlmError::VisionNotSupported);
                    }
                    active_image = None;
                    user_prompt = build_user_prompt(beacon, false, frequent_tags);
                    resp = send(&build_chat_request(
                        model,
                        attempt,
                        use_json_mode,
                        &options,
                        system_prompt,
                        &user_prompt,
                        None,
                    ))
                    .await?;
                } else if use_json_mode {
                    // Some compatible providers accept the JSON prompt but reject optional request parameters.
                    use_json_mode = false;
                    resp = send(&build_chat_request(
                        model,
                        attempt,
                        false,
                        &options,
                        system_prompt,
                        &user_prompt,
                        active_image,
                    ))
                    .await?;
                    // 若关闭 JSON 模式后仍 400/422 且带图，再检查一次是否为视觉不支持
                    if matches!(resp.status().as_u16(), 400 | 422) && active_image.is_some() {
                        let retry_body = resp.text().await.unwrap_or_default();
                        if looks_like_vision_unsupported(&retry_body) {
                            if !has_text_fallback(beacon) {
                                return Err(LlmError::VisionNotSupported);
                            }
                            active_image = None;
                            user_prompt = build_user_prompt(beacon, false, frequent_tags);
                            resp = send(&build_chat_request(
                                model,
                                attempt,
                                false,
                                &options,
                                system_prompt,
                                &user_prompt,
                                None,
                            ))
                            .await?;
                        } else {
                            return Err(LlmError::ApiStatus(status_code));
                        }
                    }
                } else {
                    return Err(LlmError::ApiStatus(status_code));
                }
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

            match parse_analysis_json_with_candidates(&content, frequent_tags) {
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

fn build_chat_request<'a>(
    model: &'a str,
    attempt: usize,
    use_json_mode: bool,
    options: &ModelOptions,
    system_prompt: &'a str,
    user_prompt: &'a str,
    image_data_url: Option<&'a str>,
) -> ChatRequest<'a> {
    let user_content = match image_data_url {
        Some(url) => MessageContent::Parts(vec![
            ContentPart::Text { text: user_prompt },
            ContentPart::ImageUrl {
                image_url: ImageUrlPayload { url },
            },
        ]),
        None => MessageContent::Text(user_prompt),
    };
    ChatRequest {
        model,
        temperature: (use_json_mode && !options.openai_reasoning).then_some(if attempt == 0 {
            0.3
        } else {
            0.1
        }),
        messages: vec![
            ChatMessage {
                role: "system",
                content: MessageContent::Text(system_prompt),
            },
            ChatMessage {
                role: "user",
                content: user_content,
            },
        ],
        response_format: use_json_mode.then_some(ResponseFormat {
            kind: "json_object",
        }),
        thinking: options.thinking,
    }
}

#[cfg(test)]
mod tests {
    use super::{build_chat_request, looks_like_vision_unsupported, ModelOptions};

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

    #[test]
    fn serializes_text_only_and_multimodal_requests_cleanly() {
        let options = ModelOptions::for_endpoint("https://api.deepseek.com/v1", "deepseek-flash");

        let text_req = serde_json::to_value(build_chat_request(
            "deepseek-flash",
            0,
            true,
            &options,
            "sys",
            "hello",
            None,
        ))
        .expect("text json");
        assert_eq!(text_req["messages"][0]["content"], "sys");
        assert_eq!(text_req["messages"][1]["content"], "hello");

        let vision_req = serde_json::to_value(build_chat_request(
            "deepseek-flash",
            0,
            true,
            &options,
            "sys",
            "look at chart",
            Some("data:image/jpeg;base64,AAAA"),
        ))
        .expect("vision json");
        assert_eq!(vision_req["messages"][0]["content"], "sys");
        assert_eq!(vision_req["messages"][1]["content"][0]["type"], "text");
        assert_eq!(vision_req["messages"][1]["content"][1]["type"], "image_url");
        assert_eq!(
            vision_req["messages"][1]["content"][1]["image_url"]["url"],
            "data:image/jpeg;base64,AAAA"
        );

        assert!(looks_like_vision_unsupported(
            r#"{"error":{"message":"unknown variant `image_url`, expected `text`"}}"#
        ));
        assert!(!looks_like_vision_unsupported(
            r#"{"error":{"message":"response_format json_object is not supported"}}"#
        ));
    }
}
