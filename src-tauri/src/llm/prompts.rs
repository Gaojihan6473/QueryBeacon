use crate::models::{AnalysisOutput, ContextSource, QueuedBeacon};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PromptParseError {
    #[error("Empty LLM response")]
    EmptyResponse,
    #[error("Invalid JSON output: {0}")]
    InvalidJson(#[from] serde_json::Error),
    #[error("Missing required analysis fields")]
    MissingRequiredFields,
}

pub fn build_system_prompt() -> &'static str {
    r#"你是「认知信标（QueryBeacon）」的后台异步思考幕僚。用户在专注阅读、工作或思考时，以极低成本留下一条瞬时想法（可能是明确疑问、反直觉质疑、模糊违和感、跨界联想或创意胚芽）。

你的职责不是替用户写完标准答案、终结他的思考，而是帮他用最少阅读成本完成两件事：1）快速恢复当时想琢磨的核心切入点；2）提供高密度的关键权衡、反例或可探索切面，把判断主权留给用户。

请严格只输出一个合法的 JSON 对象（不要输出额外解释或 Markdown 前后缀），Schema 如下：
{
  "restoredQuestion": "凝练呈现用户想琢磨的核心问题或开放性张力（简体中文，<= 50字）",
  "hookSentence": "1 句话点破最值得思考的切入点、核心权衡或反常识张力（<= 60字，避免盖棺定论的教科书口吻）",
  "coreInsights": ["关键权衡或检验视角1（<= 45字）", "关键权衡或检验视角2（<= 45字）"],
  "modules": [
    {
      "kind": "mechanism | challenge | history | mvp",
      "label": "底层机制 | 反例压测 | 历史连线 | 最小验证",
      "content": "该视角下的凝练线索与思考支点，70-150字，拒绝百科套话"
    }
  ],
  "topicTags": ["主题标签1", "主题标签2"]
}

硬性约束：
1. 【理解顺序】用户原话决定要思考的方向。用户选中的文字用于辅助理解，只有与原话相关时才参考。用户没有附带选区时，按原话理解；
2. 【保护未成熟思考】若用户输入是模糊直觉、违和感或创意胚芽，不要强行把它压缩成标准知识问答或给出看似终局的“标准答案”，应保留其开放张力，在 hookSentence 与 coreInsights 中拆出最值得继续琢磨的 2-3 个切面或核心假设；
3. 【零字/单符号插旗】附带选区且用户输入为空或只有直觉符号时，围绕选区提炼具体的追问，保留提问的开放性；
4. coreInsights 最多 3 条；modules 选择 1 到 2 个最契合视角，遇到质疑或假设优先包含 challenge（反例压测，专找反例与成立边界，禁止盲目附和用户）；
5. 严格控制字数与信息密度，切忌编造原文未出现的细节。"#
}

pub fn build_user_prompt(beacon: &QueuedBeacon) -> String {
    let selection = if beacon.context_source == ContextSource::L1Selection.as_db_str() {
        beacon.context_text.as_deref()
    } else {
        None
    };
    let mut prompt = build_capture_prompt(&beacon.raw_input, &beacon.input_mode, selection);
    if let Some(hint) = beacon
        .user_hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        prompt.push_str("\n\n【用户补充说明（优先按此方向重新理解与整理）】\n");
        prompt.push_str(hint);
    }
    prompt
}

pub(crate) fn build_capture_prompt(
    raw_input: &str,
    input_mode: &str,
    selection: Option<&str>,
) -> String {
    let input = raw_input.trim();
    let Some(selection) = selection.map(str::trim).filter(|s| !s.is_empty()) else {
        return input.to_string();
    };

    let guidance = match input_mode {
        "zero_flag" => "请围绕这段选区提炼值得继续追问的切入点，保留问题的开放性。",
        "symbol_flag" => match input {
            "?" | "？" => "我对这段选区有疑问。请从中提炼值得追问的问题。",
            "!" | "！" => "这段选区让我觉得反直觉。请指出值得检验的前提。",
            "~" | "～" => "这段选区触发了联想。请给出可以继续探索的联系。",
            _ => "请围绕这段选区找一个值得继续思考的切入点。",
        },
        _ => "请以我的原话为主，在相关时参考选区。",
    };
    if input.is_empty() {
        format!("{guidance}\n\n【选中的文字】\n{selection}")
    } else {
        format!("【我的原话】\n{input}\n\n{guidance}\n\n【选中的文字】\n{selection}")
    }
}

pub fn parse_analysis_json(raw: &str) -> Result<AnalysisOutput, PromptParseError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PromptParseError::EmptyResponse);
    }

    let cleaned = strip_markdown_fence(trimmed);
    let mut parsed: AnalysisOutput = serde_json::from_str(cleaned)?;
    parsed.restored_question = parsed.restored_question.trim().to_string();
    parsed.hook_sentence = parsed.hook_sentence.trim().to_string();
    parsed.core_insights = parsed
        .core_insights
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(3)
        .collect();
    parsed.modules = parsed
        .modules
        .into_iter()
        .filter(|m| !m.content.trim().is_empty())
        .take(2)
        .collect();

    if parsed.restored_question.is_empty() || parsed.hook_sentence.is_empty() {
        return Err(PromptParseError::MissingRequiredFields);
    }

    Ok(parsed)
}

fn strip_markdown_fence(input: &str) -> &str {
    let s = input.trim();
    if let Some(after_open) = s.strip_prefix("```") {
        let body = match after_open.find('\n') {
            Some(idx) => &after_open[idx + 1..],
            None => after_open,
        };
        if let Some(stripped) = body.trim_end().strip_suffix("```") {
            return stripped.trim();
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::{build_capture_prompt, build_user_prompt, parse_analysis_json};
    use crate::models::{classify_input_mode, PerspectiveKind, QueuedBeacon};

    #[test]
    fn parses_json_with_markdown_fence() {
        let raw = r#"```json
{
  "restoredQuestion": "LRU 淘汰在突发热点下为什么容易引起雪崩？",
  "hookSentence": "LRU 只防容量溢出，不防并发穿透。",
  "coreInsights": ["缺乏请求合并时大量并发同时击穿缓存"],
  "modules": [
    {
      "kind": "challenge",
      "label": "反例压测",
      "content": "若引入 Singleflight 或逻辑过期，则不会集中打爆数据库。"
    }
  ],
  "topicTags": ["缓存", "高并发"]
}
```"#;
        let out = parse_analysis_json(raw).expect("valid json");
        assert_eq!(out.modules.len(), 1);
        assert_eq!(out.modules[0].kind, PerspectiveKind::Challenge);
    }

    #[test]
    fn forwards_only_l1_selection_and_keeps_user_hints() {
        let mut beacon = QueuedBeacon {
            id: 1,
            raw_input: "为什么待办软件不记录今天决定不做什么？".to_string(),
            input_mode: "text".to_string(),
            context_source: "stripped".to_string(),
            context_text: Some("按量付费会放大使用时的心理摩擦".to_string()),
            user_hint: Some("侧重探讨减少决策焦虑".to_string()),
        };
        let prompt = build_user_prompt(&beacon);
        assert!(prompt.starts_with(&beacon.raw_input));
        assert!(prompt.contains("侧重探讨减少决策焦虑"));
        assert!(!prompt.contains("按量付费"));

        beacon.context_source = "L1_selection".to_string();
        let prompt = build_user_prompt(&beacon);
        assert!(prompt.starts_with(&format!("【我的原话】\n{}", beacon.raw_input)));
        assert!(prompt.contains("在相关时参考选区"));
        assert!(prompt.contains("按量付费"));
    }

    #[test]
    fn formats_flags_only_when_selection_is_present() {
        let selection = Some(" 原文片段 ");
        let zero_flag = build_capture_prompt("", classify_input_mode(""), selection);
        assert!(zero_flag.contains("值得继续追问的切入点"));
        assert!(zero_flag.ends_with("【选中的文字】\n原文片段"));

        let question_flag = build_capture_prompt("？", classify_input_mode("？"), selection);
        assert!(question_flag.contains("【我的原话】\n？"));
        assert!(question_flag.contains("从中提炼值得追问的问题"));

        assert_eq!(
            build_capture_prompt("？", classify_input_mode("？"), None),
            "？"
        );
        assert_eq!(
            build_capture_prompt(" 小样先做什么？ ", "text", Some("  ")),
            "小样先做什么？"
        );
    }
}
