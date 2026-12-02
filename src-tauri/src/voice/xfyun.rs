use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha1::Sha1;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

pub const XFYUN_AST_ENDPOINT: &str = "wss://office-api-ast-dx.iflyaisol.com/ast/communicate/v1";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);

type HmacSha1 = Hmac<Sha1>;

#[derive(Debug, Clone)]
pub struct XfyunCredentials {
    pub app_id: String,
    pub api_key: String,
    pub api_secret: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum XfyunServerEvent {
    Started {
        session_id: Option<String>,
    },
    Transcript {
        seg_id: Option<i64>,
        text: String,
        is_final: bool,
        is_last: bool,
    },
    Error {
        code: String,
        desc: String,
    },
    Ignored,
}

#[derive(Debug, Default)]
pub struct TranscriptAccumulator {
    committed_segments: BTreeMap<i64, String>,
    unindexed_committed: Vec<String>,
    partial_text: String,
}

impl TranscriptAccumulator {
    pub fn apply(&mut self, seg_id: Option<i64>, text: String, is_final: bool) -> (String, String) {
        if is_final {
            if !text.is_empty() {
                if let Some(id) = seg_id {
                    self.committed_segments.insert(id, text);
                } else {
                    self.unindexed_committed.push(text);
                }
            }
            self.partial_text.clear();
        } else {
            self.partial_text = text;
        }
        (self.committed_text(), self.partial_text.clone())
    }

    pub fn flush_partial_to_committed(&mut self) -> (String, String) {
        let trailing = std::mem::take(&mut self.partial_text);
        if !trailing.is_empty() {
            let next_id = self
                .committed_segments
                .keys()
                .next_back()
                .map(|k| k + 1)
                .unwrap_or(0);
            if self.committed_segments.is_empty() {
                self.unindexed_committed.push(trailing);
            } else {
                self.committed_segments.insert(next_id, trailing);
            }
        }
        (self.committed_text(), String::new())
    }

    pub fn committed_text(&self) -> String {
        let mut out = String::new();
        for seg in self.committed_segments.values() {
            out.push_str(seg);
        }
        for seg in &self.unindexed_committed {
            out.push_str(seg);
        }
        out
    }
}

pub fn format_beijing_utc_now() -> String {
    (Utc::now() + chrono::Duration::hours(8))
        .format("%Y-%m-%dT%H:%M:%S+0800")
        .to_string()
}

pub fn build_signed_ws_url(
    creds: &XfyunCredentials,
    utc_str: &str,
    request_uuid: &str,
) -> Result<String, String> {
    let app_id = creds.app_id.trim();
    let api_key = creds.api_key.trim();
    let api_secret = creds.api_secret.trim();
    if app_id.is_empty() || api_key.is_empty() || api_secret.is_empty() {
        return Err("请先填写完整的 APPID、APIKey 与 APISecret".to_string());
    }

    let mut params = BTreeMap::new();
    params.insert("accessKeyId", api_key.to_string());
    params.insert("appId", app_id.to_string());
    params.insert("audio_encode", "pcm_s16le".to_string());
    params.insert("lang", "autodialect".to_string());
    params.insert("samplerate", "16000".to_string());
    params.insert("utc", utc_str.to_string());
    params.insert("uuid", request_uuid.to_string());

    let base_string = params
        .iter()
        .filter(|(_, value)| !value.is_empty())
        .map(|(key, value)| {
            format!(
                "{}={}",
                urlencoding::encode(key),
                urlencoding::encode(value)
            )
        })
        .collect::<Vec<_>>()
        .join("&");

    let mut mac = HmacSha1::new_from_slice(api_secret.as_bytes())
        .map_err(|_| "初始化签名算法失败".to_string())?;
    mac.update(base_string.as_bytes());
    let signature = BASE64.encode(mac.finalize().into_bytes());
    let encoded_sig = urlencoding::encode(&signature);

    Ok(format!(
        "{XFYUN_AST_ENDPOINT}?{base_string}&signature={encoded_sig}"
    ))
}

pub fn build_end_frame(session_id: Option<&str>) -> String {
    match session_id.filter(|s| !s.trim().is_empty()) {
        Some(sid) => serde_json::json!({ "end": true, "sessionId": sid }).to_string(),
        None => serde_json::json!({ "end": true }).to_string(),
    }
}

pub fn friendly_error_message(code: &str, desc: &str) -> String {
    let lower = desc.to_ascii_lowercase();
    if code == "10105"
        || code == "10313"
        || lower.contains("signature")
        || lower.contains("auth")
        || lower.contains("unauthorized")
        || lower.contains("accesskey")
        || lower.contains("appid")
    {
        return "讯飞鉴权失败，请检查 APPID、APIKey 与 APISecret".to_string();
    }
    if lower.contains("concurrency") || lower.contains("limit") || code == "10114" {
        return "讯飞语音并发已满，请稍后再试".to_string();
    }
    if desc.trim().is_empty() {
        if code.trim().is_empty() {
            "讯飞语音服务返回异常".to_string()
        } else {
            format!("讯飞语音服务异常（错误码 {code}）")
        }
    } else if code.trim().is_empty() {
        format!("讯飞语音服务异常：{desc}")
    } else {
        format!("讯飞语音服务异常（{code}）：{desc}")
    }
}

fn value_as_non_zero_code(val: Option<&Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed == "0" {
            None
        } else {
            Some(trimmed.to_string())
        }
    } else if let Some(n) = v.as_i64() {
        if n == 0 {
            None
        } else {
            Some(n.to_string())
        }
    } else {
        None
    }
}

fn extract_text_from_st(st: &Value) -> String {
    let mut text = String::new();
    let Some(rt_list) = st.get("rt").and_then(Value::as_array) else {
        return text;
    };
    for rt in rt_list {
        let Some(ws_list) = rt.get("ws").and_then(Value::as_array) else {
            continue;
        };
        for ws in ws_list {
            let Some(cw_list) = ws.get("cw").and_then(Value::as_array) else {
                continue;
            };
            if let Some(first_word) = cw_list.first() {
                if first_word.get("wp").and_then(Value::as_str) == Some("g") {
                    continue;
                }
                if let Some(w) = first_word.get("w").and_then(Value::as_str) {
                    text.push_str(w);
                }
            }
        }
    }
    text
}

fn is_final_st_type(st: &Value) -> bool {
    match st.get("type") {
        Some(Value::String(s)) => s.trim() == "0",
        Some(Value::Number(n)) => n.as_i64() == Some(0),
        _ => false,
    }
}

fn parse_data_node(root: &Value) -> Option<Value> {
    let data = root.get("data")?;
    if let Some(raw_str) = data.as_str() {
        let trimmed = raw_str.trim();
        if trimmed.is_empty() {
            None
        } else {
            serde_json::from_str::<Value>(trimmed).ok()
        }
    } else if data.is_object() {
        Some(data.clone())
    } else {
        None
    }
}

pub fn parse_server_message(raw: &str) -> XfyunServerEvent {
    let Ok(root) = serde_json::from_str::<Value>(raw) else {
        return XfyunServerEvent::Ignored;
    };

    let msg_type = root
        .get("msg_type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let action = root
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let res_type = root
        .get("res_type")
        .and_then(Value::as_str)
        .unwrap_or_default();

    let data_obj = parse_data_node(&root);
    let inner_action = data_obj
        .as_ref()
        .and_then(|d| d.get("action"))
        .and_then(Value::as_str)
        .unwrap_or_default();

    // 错误响应优先判定
    let top_err_code = value_as_non_zero_code(root.get("code"));
    let data_err_code = data_obj
        .as_ref()
        .and_then(|d| value_as_non_zero_code(d.get("code")));

    if msg_type == "error"
        || action == "error"
        || inner_action == "error"
        || top_err_code.is_some()
        || data_err_code.is_some()
    {
        let code = top_err_code.or(data_err_code).unwrap_or_default();
        let desc = root
            .get("desc")
            .and_then(Value::as_str)
            .or_else(|| {
                data_obj
                    .as_ref()
                    .and_then(|d| d.get("desc"))
                    .and_then(Value::as_str)
            })
            .or_else(|| root.get("message").and_then(Value::as_str))
            .unwrap_or_default()
            .to_string();
        return XfyunServerEvent::Error { code, desc };
    }

    // 握手成功通知
    if action == "started" || (msg_type == "action" && inner_action == "started") {
        let session_id = data_obj
            .as_ref()
            .and_then(|d| d.get("sessionId").or_else(|| d.get("sid")))
            .and_then(Value::as_str)
            .or_else(|| root.get("sid").and_then(Value::as_str))
            .map(|s| s.to_string());
        return XfyunServerEvent::Started { session_id };
    }

    // 非 ASR 业务帧（如流控/心跳等）忽略
    if !res_type.is_empty() && res_type != "asr" {
        return XfyunServerEvent::Ignored;
    }

    if msg_type == "result"
        || action == "result"
        || data_obj.as_ref().and_then(|d| d.get("cn")).is_some()
    {
        let Some(data) = data_obj else {
            return XfyunServerEvent::Ignored;
        };
        let is_last = data.get("ls").and_then(Value::as_bool).unwrap_or(false);
        let seg_id = data.get("seg_id").and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
        });
        let Some(st) = data.get("cn").and_then(|cn| cn.get("st")) else {
            return XfyunServerEvent::Ignored;
        };
        let is_final = is_final_st_type(st);
        let text = extract_text_from_st(st);
        return XfyunServerEvent::Transcript {
            seg_id,
            text,
            is_final,
            is_last,
        };
    }

    XfyunServerEvent::Ignored
}

pub async fn test_connection(creds: &XfyunCredentials) -> Result<u64, String> {
    let utc_str = format_beijing_utc_now();
    let req_uuid = Uuid::new_v4().simple().to_string();
    let url = build_signed_ws_url(creds, &utc_str, &req_uuid)?;

    let start = Instant::now();
    let connect_res = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(&url))
        .await
        .map_err(|_| "连接超时，请检查网络环境".to_string())?;

    let (mut ws, _) = match connect_res {
        Ok(pair) => pair,
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => {
            let status = resp.status().as_u16();
            if status == 401 || status == 403 {
                return Err("讯飞鉴权失败，请检查 APPID、APIKey 与 APISecret".to_string());
            }
            return Err(format!(
                "讯飞握手被拒绝（HTTP {status}），请检查凭据或服务权限"
            ));
        }
        Err(_) => {
            return Err("无法连接讯飞语音服务，请检查网络后重试".to_string());
        }
    };

    // 等待首条服务端事件（最多 4 秒），验证业务层鉴权是否通过
    let mut session_id: Option<String> = None;
    let first_msg = tokio::time::timeout(Duration::from_secs(4), ws.next()).await;
    match first_msg {
        Ok(Some(Ok(Message::Text(text)))) => match parse_server_message(&text) {
            XfyunServerEvent::Started { session_id: sid } => {
                session_id = sid;
            }
            XfyunServerEvent::Error { code, desc } => {
                let _ = ws.close(None).await;
                return Err(friendly_error_message(&code, &desc));
            }
            XfyunServerEvent::Transcript { .. } | XfyunServerEvent::Ignored => {}
        },
        Ok(Some(Ok(Message::Close(frame)))) => {
            let reason = frame.map(|f| f.reason.to_string()).unwrap_or_default();
            if !reason.is_empty() {
                return Err(friendly_error_message("", &reason));
            }
            return Err("连接被服务端关闭，请检查讯飞服务是否已开通".to_string());
        }
        Ok(Some(Err(_))) => {
            return Err("语音连接异常中断，请稍后重试".to_string());
        }
        Ok(None) => {
            return Err("连接已关闭，请检查凭据是否有效".to_string());
        }
        Ok(Some(Ok(_))) | Err(_) => {}
    }

    let elapsed_ms = start.elapsed().as_millis().max(1) as u64;
    let _ = ws
        .send(Message::Text(build_end_frame(session_id.as_deref())))
        .await;
    let _ = ws.close(None).await;
    Ok(elapsed_ms)
}

#[cfg(test)]
mod tests {
    use super::{
        build_signed_ws_url, parse_server_message, TranscriptAccumulator, XfyunCredentials,
        XfyunServerEvent,
    };

    #[test]
    fn builds_sorted_signed_ws_url() {
        let creds = XfyunCredentials {
            app_id: "demo_app".to_string(),
            api_key: "demo_key".to_string(),
            api_secret: "demo_secret".to_string(),
        };
        let url = build_signed_ws_url(&creds, "2026-12-02T11:30:00+0800", "abc123").expect("url");
        assert!(url.starts_with(
            "wss://office-api-ast-dx.iflyaisol.com/ast/communicate/v1?accessKeyId=demo_key&appId=demo_app&audio_encode=pcm_s16le&lang=autodialect&samplerate=16000&utc=2026-12-02T11%3A30%3A00%2B0800&uuid=abc123&signature="
        ));
    }

    #[test]
    fn parses_msg_type_object_result_and_started() {
        let started = r#"{"msg_type":"action","data":{"action":"started","sessionId":"sid-001"}}"#;
        assert_eq!(
            parse_server_message(started),
            XfyunServerEvent::Started {
                session_id: Some("sid-001".to_string())
            }
        );

        let partial = r#"{"msg_type":"result","res_type":"asr","data":{"seg_id":0,"ls":false,"cn":{"st":{"type":"1","rt":[{"ws":[{"cw":[{"w":"你好"}]}]}]}}}}"#;
        assert_eq!(
            parse_server_message(partial),
            XfyunServerEvent::Transcript {
                seg_id: Some(0),
                text: "你好".to_string(),
                is_final: false,
                is_last: false,
            }
        );

        let final_msg = r#"{"action":"result","code":"0","data":"{\"seg_id\":1,\"cn\":{\"st\":{\"type\":0,\"rt\":[{\"ws\":[{\"cw\":[{\"w\":\"科大\"}]},{\"cw\":[{\"w\":\"讯飞\"}]}]}]}}}"}"#;
        assert_eq!(
            parse_server_message(final_msg),
            XfyunServerEvent::Transcript {
                seg_id: Some(1),
                text: "科大讯飞".to_string(),
                is_final: true,
                is_last: false,
            }
        );
    }

    #[test]
    fn accumulates_committed_and_partial_without_duplicates() {
        let mut acc = TranscriptAccumulator::default();
        assert_eq!(
            acc.apply(Some(0), "你好".to_string(), false),
            ("".to_string(), "你好".to_string())
        );
        assert_eq!(
            acc.apply(Some(0), "你好，".to_string(), true),
            ("你好，".to_string(), "".to_string())
        );
        assert_eq!(
            acc.apply(Some(1), "世界".to_string(), false),
            ("你好，".to_string(), "世界".to_string())
        );
        assert_eq!(
            acc.flush_partial_to_committed(),
            ("你好，世界".to_string(), "".to_string())
        );
    }

    #[tokio::test]
    #[ignore = "requires live XFYUN credentials via env vars"]
    async fn live_handshake_probe() {
        let creds = XfyunCredentials {
            app_id: std::env::var("QB_XF_APPID").expect("QB_XF_APPID"),
            api_key: std::env::var("QB_XF_KEY").expect("QB_XF_KEY"),
            api_secret: std::env::var("QB_XF_SECRET").expect("QB_XF_SECRET"),
        };
        let utc_str = super::format_beijing_utc_now();
        let req_uuid = uuid::Uuid::new_v4().simple().to_string();
        let url = build_signed_ws_url(&creds, &utc_str, &req_uuid).expect("url");
        let (mut ws, resp) = tokio_tungstenite::connect_async(&url)
            .await
            .expect("connect");
        println!("HTTP status: {}", resp.status());
        let mut sid: Option<String> = None;
        if let Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Text(txt)))) =
            tokio::time::timeout(
                std::time::Duration::from_secs(4),
                futures_util::StreamExt::next(&mut ws),
            )
            .await
        {
            println!("First server msg: {txt}");
            let parsed = parse_server_message(&txt);
            println!("Parsed: {parsed:?}");
            if let XfyunServerEvent::Started { session_id } = parsed {
                sid = session_id;
            }
        }
        // 发 2 帧静音 PCM (80ms) 再发结束帧，确认服务端完整响应格式
        let silence = vec![0u8; 1280];
        for _ in 0..2 {
            futures_util::SinkExt::send(
                &mut ws,
                tokio_tungstenite::tungstenite::Message::Binary(silence.clone()),
            )
            .await
            .expect("send pcm");
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        }
        futures_util::SinkExt::send(
            &mut ws,
            tokio_tungstenite::tungstenite::Message::Text(super::build_end_frame(sid.as_deref())),
        )
        .await
        .expect("send end");
        while let Ok(Some(Ok(msg))) = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            futures_util::StreamExt::next(&mut ws),
        )
        .await
        {
            if let tokio_tungstenite::tungstenite::Message::Text(txt) = msg {
                println!("Follow-up server msg: {txt}");
                println!("Parsed follow-up: {:?}", parse_server_message(&txt));
            }
        }
    }
}
