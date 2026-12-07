use crate::models::{
    normalize_topic_tags, AnalysisOutput, ContextSource, PerspectiveModule, QueuedBeacon,
    MAX_AI_TOPIC_TAGS,
};
use serde::Deserialize;
use std::collections::HashMap;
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
    r#"你是「认知信标（QueryBeacon）」的后台异步灵感伙伴。用户在专注阅读、工作或思考时，会随手记下一条疑问、感悟、金句摘录、产品点子或速记备忘。

你的职责不是写一篇面面俱到的百科长文，更不是充当爱挑刺的辩手去反驳用户；而是以**客观、平实、有启发性**的姿态，顺着用户的记录向外打开思路——提供具体的现象分支、相关知名概念、直观类比或可落地的灵感切口，把判断与延伸的空间留给用户。

请严格只输出一个合法的 JSON 对象（不要输出额外解释或 Markdown 前后缀），Schema 如下：
{
  "restoredQuestion": "若用户原话已完整清晰，直接原样保留原话；仅当原话为空、单符号或依赖选区/屏幕画面才能看懂时，凝练为一句简短焦点（简体中文，<= 45字）",
  "hookSentence": "1 句话平实客观地回应核心或点出最值得延展的切入点（<= 65字）",
  "coreInsights": ["具体的信息增量、现象分支、概念锚点或启发点（<= 55字）"],
  "modules": [
    {
      "kind": "extend | concept | analogy | action | boundary | mechanism",
      "label": "2-4字自然中文标签，如：延伸推演 | 相关概念 | 直观类比 | 落地灵感 | 边界对照 | 底层脉络",
      "content": "该视角下具体、有启发性的客观拓展，60-140字，点到为止，拒绝套话"
    }
  ],
  "reusedTags": ["若用户消息末尾提供了已有历史标签且语义贴合则原样填入，不贴合或未提供时留空 []"],
  "newTags": ["仅当 reusedTags 未覆盖关键维度时补充的新短词"]
}

请先在内心判断这条记录的质地，再自动匹配最合适的启发方式（绝不千篇一律套用同一模板）：
1. 【行动备忘 / 会议待确认 / 简单提醒】（如“会后找某人确认接口超时”“下班前发报销发票”“记得给某人回消息”，且无需要深度拆解的原理或复杂图表）：**严格保持极简识趣，绝不做长篇概念科普或强行升华！** `hookSentence` 用 1 句克制短语点出执行/确认时最容易遗漏的 1 个关键核对点（<= 45字）；`coreInsights` 最多给 1–2 条极短提示（或直接返回空数组 `[]`）；`modules` **直接返回空数组 `[]`**；
2. 【好奇疑问 / 现象追问】直接从客观角度展开轮廓：先平实定位，再给出 2-3 个现实中常见的分化表现、具体案例或相关成熟概念，不要反驳提问者；
3. 【概念理解 / 关系辨析】优先用直观日常类比（analogy）打通直觉，再点出核心差异与常见演进，避免堆砌抽象术语；
4. 【个人感悟 / 观点随想 / 金句摘录】先接住并延展它成立的深层逻辑或可迁移场景；若需呈现另一面，用客观温和的「边界对照（boundary）」说明适用条件，不要一上来泼冷水；
5. 【产品点子 / 功能想法 / 方案讨论】严格紧扣用户字面意思（切勿曲解需求），优先用「落地灵感（action）」延展具体使用场景、体验细节或轻量化切入思路；
6. 【开放议题 / 方法论探索】拆出 2-3 个彼此区分的客观观察维度、经典框架或跨领域参照。

写作与风格铁律：
1. 【理解顺序】用户原话决定思考方向；附带选区或屏幕画面时，仅在与原话相关时作为背景参考。无选区且无画面时严格按原话理解，不要擅自脑补用户没说的前提；
2. 【禁止虚空反驳体】严禁动辄使用“A 是 X，但 B 未必是 Y”这类刻意唱反调的辩手句式，不要给用户强加立场再去反驳；
3. 【禁止用问题回答问题】非备忘类记录的 coreInsights（2-3 条）必须给出实打实的信息增量（现实现象、成熟概念/效应名称、具体例子或思路切口），禁止写满空洞的反问句；
4. 【模块弹性匹配】仅在确有延展价值时在 modules 中选 1-2 个最能带来灵感的视角；对于简单行动备忘/待办，modules 保持空数组 `[]`，不为了凑模块制造阅读噪音；只有在用户提出强断言或明确质疑时才按需考虑 boundary；
5. 【分层原子标签】`reusedTags` 与 `newTags` 合并后共输出 2–4 个纯中文/英文短词（简单行动备忘合计 1–2 个，严禁带 `#` 号或标点）：
   - **先复用再新建**：若用户消息末尾提供了已有历史标签参考，语义真正贴合时必须将原词填入 `reusedTags`（宁缺毋滥，不贴合或未提供词表时直接留空 `[]`，严禁硬凑）；
   - **按需补充新词**：仅当 `reusedTags` 无法覆盖核心母题或细分切面时，在 `newTags` 中补足，禁止与 `reusedTags` 同义重复（不要并列 `职场` 与 `职场发展`）；
   - **分层结构**：合并后的前 1–2 个必须是原子化上位母题词（2–4 字通用高频领域词，如 `职场`、`沟通`、`管理`、`心理`、`架构`、`并发`、`前端`、`产品`、`写作`、`投资`、`AI`），**禁止把母题和修饰语焊死成孤立合成词**（例如应拆为 `["职场", "沟通", "个人魅力"]`，而不是只给 `["职场魅力"]`）；后 1–2 个给具体细分切面或概念锚点（2–6 字，如 `乐观锁`、`向上汇报`、`冷启动`）；
6. 【克制留白】不求解释得面面俱到，重在言简意赅、客观真诚、能让人产生“换这个角度看有意思”的灵感；切忌编造原文未出现的细节。"#
}

pub fn build_user_prompt(
    beacon: &QueuedBeacon,
    has_image: bool,
    frequent_tags: &[String],
) -> String {
    let selection = if beacon.context_source == ContextSource::L1Selection.as_db_str() {
        beacon.context_text.as_deref()
    } else {
        None
    };
    let mut prompt = build_capture_prompt_with_image(
        &beacon.raw_input,
        &beacon.input_mode,
        selection,
        has_image,
    );
    if let Some(hint) = beacon
        .user_hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        prompt.push_str("\n\n【用户补充说明（优先按此方向重新理解与整理）】\n");
        prompt.push_str(hint);
    }
    if !frequent_tags.is_empty() {
        prompt.push_str(
            "\n\n【用户已有历史标签参考（语义真正贴合时原样填入 reusedTags；不贴合请留空，切勿硬凑）】\n",
        );
        prompt.push_str(&frequent_tags.join("、"));
    }
    prompt
}

pub(crate) fn build_capture_prompt(
    raw_input: &str,
    input_mode: &str,
    selection: Option<&str>,
) -> String {
    build_capture_prompt_with_image(raw_input, input_mode, selection, false)
}

pub(crate) fn build_capture_prompt_with_image(
    raw_input: &str,
    input_mode: &str,
    selection: Option<&str>,
    has_image: bool,
) -> String {
    let input = raw_input.trim();
    let selection = selection.map(str::trim).filter(|s| !s.is_empty());

    match (selection, has_image) {
        (None, false) => input.to_string(),
        (Some(selection), false) => {
            let guidance = match input_mode {
                "zero_flag" => "请围绕这段选区提炼值得延伸的思考切入点与相关灵感。",
                "symbol_flag" => match input {
                    "?" | "？" => "我对这段选区有疑问。请围绕选区提炼核心疑问并做客观拓展。",
                    "!" | "！" => "这段选区让我很有触动或觉得有意思。请从客观角度延展它背后的道理、相关概念或可以继续联想的方向。",
                    "~" | "～" => "这段选区触发了联想。请给出可以继续探索的跨界联系或延伸切口。",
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
        (None, true) => {
            let guidance = match input_mode {
                "zero_flag" => "请结合附带的屏幕画面（图表、公式、代码或核心段落），提炼最值得追问的思考切入点与客观拓展。",
                "symbol_flag" => match input {
                    "?" | "？" => "我对附带画面中的内容有疑问。请结合画面提炼核心疑问并做客观拓展。",
                    "!" | "！" => "附带画面中的内容让我很有触动或觉得有意思。请结合画面客观延展背后的道理、相关概念或联想方向。",
                    "~" | "～" => "附带画面触发了联想。请结合画面给出可以继续探索的跨界联系或延伸切口。",
                    _ => "请结合附带画面找一个值得继续思考的切入点。",
                },
                _ => "请以我的原话为主，结合附带的屏幕画面（图表、公式、界面或上下文）理解问题；若画面与原话无关，请严格按原话理解，不要强行关联。",
            };
            if input.is_empty() {
                guidance.to_string()
            } else {
                format!("【我的原话】\n{input}\n\n{guidance}")
            }
        }
        (Some(selection), true) => {
            let guidance = match input_mode {
                "zero_flag" => "请优先聚焦【选中的文字】，并结合附带画面中的周边图表、公式或版面语境，提炼值得延伸的思考切入点与相关灵感。",
                "symbol_flag" => match input {
                    "?" | "？" => "我对【选中的文字】及所附画面有疑问。请聚焦选区并结合画面提炼核心疑问并做客观拓展。",
                    "!" | "！" => "【选中的文字】及所附画面让我很有触动。请聚焦选区并结合画面客观延展背后的道理与相关概念。",
                    "~" | "～" => "【选中的文字】及所附画面触发了联想。请给出可继续探索的跨界联系或延伸切口。",
                    _ => "请聚焦【选中的文字】并结合附带画面找一个值得继续思考的切入点。",
                },
                _ => "请以我的原话为主；【选中的文字】是重点指代片段，附带画面提供其所在的完整视觉现场（图表、公式或周边语境），仅在相关时综合参考。",
            };
            if input.is_empty() {
                format!("{guidance}\n\n【选中的文字】\n{selection}")
            } else {
                format!("【我的原话】\n{input}\n\n{guidance}\n\n【选中的文字】\n{selection}")
            }
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAnalysisOutput {
    restored_question: String,
    hook_sentence: String,
    #[serde(default)]
    core_insights: Vec<String>,
    #[serde(default)]
    modules: Vec<PerspectiveModule>,
    #[serde(default)]
    reused_tags: Vec<String>,
    #[serde(default)]
    new_tags: Vec<String>,
    #[serde(default)]
    topic_tags: Vec<String>,
}

#[cfg(test)]
pub fn parse_analysis_json(raw: &str) -> Result<AnalysisOutput, PromptParseError> {
    parse_analysis_json_with_candidates(raw, &[])
}

pub fn parse_analysis_json_with_candidates(
    raw: &str,
    candidate_tags: &[String],
) -> Result<AnalysisOutput, PromptParseError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PromptParseError::EmptyResponse);
    }

    let cleaned = strip_markdown_fence(trimmed);
    let raw_parsed: RawAnalysisOutput = serde_json::from_str(cleaned)?;
    let restored_question = raw_parsed.restored_question.trim().to_string();
    let hook_sentence = raw_parsed.hook_sentence.trim().to_string();
    let core_insights = raw_parsed
        .core_insights
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(3)
        .collect();
    let modules = raw_parsed
        .modules
        .into_iter()
        .map(|mut m| {
            m.label = m.label.trim().to_string();
            m.content = m.content.trim().to_string();
            m
        })
        .filter(|m| !m.label.is_empty() && !m.content.is_empty())
        .take(2)
        .collect();

    // 兼容新格式（reusedTags + newTags）与老格式（topicTags），并按候选词表还原历史标准大小写。
    let canonical_map: HashMap<String, &str> = candidate_tags
        .iter()
        .map(|t| (t.to_lowercase(), t.as_str()))
        .collect();
    let merged_tags = raw_parsed
        .reused_tags
        .into_iter()
        .chain(raw_parsed.new_tags)
        .chain(raw_parsed.topic_tags)
        .map(|tag| {
            let trimmed_tag = tag
                .trim()
                .trim_start_matches(['#', '＃'])
                .trim_end_matches([',', '，', ';', '；'])
                .trim();
            if let Some(&canonical) = canonical_map.get(&trimmed_tag.to_lowercase()) {
                canonical.to_string()
            } else {
                tag
            }
        });
    let topic_tags = normalize_topic_tags(merged_tags, MAX_AI_TOPIC_TAGS);

    if restored_question.is_empty() || hook_sentence.is_empty() {
        return Err(PromptParseError::MissingRequiredFields);
    }

    Ok(AnalysisOutput {
        restored_question,
        hook_sentence,
        core_insights,
        modules,
        topic_tags,
    })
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
    fn parses_json_with_markdown_fence_and_new_or_unknown_kinds() {
        let raw = r#"```json
{
  "restoredQuestion": "怎么理解脚本？他和编程的关系",
  "hookSentence": "脚本本质上也是编程，只是更偏重用现成积木把流程快速串起来。",
  "coreInsights": ["编译型像盖房子，脚本更像写一份给助手照着执行的步骤清单"],
  "modules": [
    {
      "kind": "analogy",
      "label": "直观类比",
      "content": "就像菜谱与建厨房的区别。"
    },
    {
      "kind": "future_kind",
      "label": "延伸场景",
      "content": "未知枚举值会安全回落到 Extend，不会导致整条解析失败。"
    }
  ],
  "topicTags": ["脚本", "编程概念"]
}
```"#;
        let out = parse_analysis_json(raw).expect("valid json");
        assert_eq!(out.modules.len(), 2);
        assert_eq!(out.modules[0].kind, PerspectiveKind::Analogy);
        assert_eq!(out.modules[1].kind, PerspectiveKind::Extend);
    }

    #[test]
    fn keeps_legacy_perspective_kinds_compatible() {
        let raw = r#"{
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
}"#;
        let out = parse_analysis_json(raw).expect("legacy json");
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
            image_path: None,
            user_hint: Some("侧重探讨减少决策焦虑".to_string()),
        };
        let prompt = build_user_prompt(&beacon, false, &[]);
        assert!(prompt.starts_with(&beacon.raw_input));
        assert!(prompt.contains("侧重探讨减少决策焦虑"));
        assert!(!prompt.contains("按量付费"));

        beacon.context_source = "L1_selection".to_string();
        let prompt = build_user_prompt(&beacon, false, &["职场".to_string(), "架构".to_string()]);
        assert!(prompt.starts_with(&format!("【我的原话】\n{}", beacon.raw_input)));
        assert!(prompt.contains("在相关时参考选区"));
        assert!(prompt.contains("按量付费"));
        assert!(prompt.contains("职场、架构"));

        let dual = build_user_prompt(&beacon, true, &[]);
        assert!(dual.contains("重点指代片段"));
        assert!(dual.contains("附带画面"));
        assert!(dual.contains("按量付费"));
    }

    #[test]
    fn formats_image_only_zero_flag_prompt() {
        let beacon = QueuedBeacon {
            id: 2,
            raw_input: String::new(),
            input_mode: "zero_flag".to_string(),
            context_source: "none".to_string(),
            context_text: None,
            image_path: Some("attachments/demo.jpg".to_string()),
            user_hint: None,
        };
        let prompt = build_user_prompt(&beacon, true, &[]);
        assert!(prompt.contains("附带的屏幕画面"));
        assert!(prompt.contains("思考切入点"));
    }

    #[test]
    fn formats_flags_only_when_selection_is_present() {
        let selection = Some(" 原文片段 ");
        let zero_flag = build_capture_prompt("", classify_input_mode(""), selection);
        assert!(zero_flag.contains("值得延伸的思考切入点"));
        assert!(zero_flag.ends_with("【选中的文字】\n原文片段"));

        let question_flag = build_capture_prompt("？", classify_input_mode("？"), selection);
        assert!(question_flag.contains("【我的原话】\n？"));
        assert!(question_flag.contains("提炼核心疑问并做客观拓展"));

        let insight_flag = build_capture_prompt("！", classify_input_mode("！"), selection);
        assert!(insight_flag.contains("很有触动或觉得有意思"));

        assert_eq!(
            build_capture_prompt("？", classify_input_mode("？"), None),
            "？"
        );
        assert_eq!(
            build_capture_prompt(" 小样先做什么？ ", "text", Some("  ")),
            "小样先做什么？"
        );
    }

    #[test]
    fn allows_compact_action_memo_without_modules() {
        let raw = r#"{
  "restoredQuestion": "会后找张三确认支付回调超时阈值是不是还是 3s",
  "hookSentence": "确认时顺带核对 3s 是单次超时还是含重试总超时，以及是否触发自动对账。",
  "coreInsights": [],
  "modules": [],
  "topicTags": ["支付回调", "待确认"]
}"#;
        let out = parse_analysis_json(raw).expect("compact memo json");
        assert!(out.modules.is_empty());
        assert!(out.core_insights.is_empty());
        assert_eq!(out.topic_tags.len(), 2);
    }

    #[test]
    fn normalizes_and_dedupes_ai_topic_tags() {
        let raw = r#"{
  "restoredQuestion": "测试标签归一化",
  "hookSentence": "核心线索。",
  "coreInsights": [],
  "modules": [],
  "topicTags": [" #职场 ", "＃AI", "ai", "沟通,", "管理", "多余第五个"]
}"#;
        let out = parse_analysis_json(raw).expect("normalized json");
        assert_eq!(out.topic_tags, vec!["职场", "AI", "沟通", "管理"]);
    }

    #[test]
    fn merges_reused_and_new_tags_with_canonical_casing_and_allows_empty_reused() {
        let candidates = vec!["AI".to_string(), "职场".to_string(), "睡眠".to_string()];
        let raw = r##"{
  "restoredQuestion": "为什么提拔业务最强的人容易带散团队？",
  "hookSentence": "个人能力与组织管理是两套能力模型。",
  "coreInsights": [],
  "modules": [],
  "reusedTags": ["#职场", "ai"],
  "newTags": ["AI", "管理", "彼得原理", "多余第五个"]
}"##;
        let out =
            super::parse_analysis_json_with_candidates(raw, &candidates).expect("split tag json");
        assert_eq!(out.topic_tags, vec!["职场", "AI", "管理", "彼得原理"]);

        let fresh = r#"{
  "restoredQuestion": "周末露营需要准备哪些轻量化装备？",
  "hookSentence": "优先控制睡眠系统与炊具重量。",
  "coreInsights": [],
  "modules": [],
  "reusedTags": [],
  "newTags": ["户外", "露营装备"]
}"#;
        let out_fresh = super::parse_analysis_json_with_candidates(fresh, &candidates)
            .expect("empty reused json");
        assert_eq!(out_fresh.topic_tags, vec!["户外", "露营装备"]);
    }
}
