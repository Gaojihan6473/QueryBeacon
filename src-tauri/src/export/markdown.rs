use crate::models::{ExportMode, ReviewCardItem};
use chrono::{DateTime, Local, TimeZone};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ExportError {
    #[error("Export IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Export directory is empty")]
    EmptyDirectory,
}

pub trait NoteExporter {
    fn export_card(
        &self,
        card: &ReviewCardItem,
        export_dir: &Path,
        mode: ExportMode,
    ) -> Result<PathBuf, ExportError>;
}

pub struct MarkdownExporter;

impl NoteExporter for MarkdownExporter {
    fn export_card(
        &self,
        card: &ReviewCardItem,
        export_dir: &Path,
        mode: ExportMode,
    ) -> Result<PathBuf, ExportError> {
        if export_dir.as_os_str().is_empty() {
            return Err(ExportError::EmptyDirectory);
        }
        fs::create_dir_all(export_dir)?;

        let dt = Local
            .timestamp_millis_opt(card.created_at)
            .single()
            .unwrap_or_else(Local::now);

        match mode {
            ExportMode::SingleFile => {
                let short_id: String = card.uuid.chars().take(8).collect();
                let filename = format!("{}-{}.md", dt.format("%Y-%m-%d-%H%M"), short_id);
                let target = export_dir.join(filename);
                let content = render_single_markdown(card, dt);
                atomic_write(&target, content.as_bytes())?;
                Ok(target)
            }
            ExportMode::WeeklyAppend => {
                let filename = format!("QueryBeacon-{}.md", dt.format("%G-W%V"));
                let target = export_dir.join(filename);
                let section = render_weekly_section(card, dt);
                let mut existing = if target.exists() {
                    fs::read_to_string(&target)?
                } else {
                    format!(
                        "---\ntype: querybeacon_weekly\nweek: \"{}\"\n---\n\n# 认知信标周度沉淀 ({})\n\n",
                        dt.format("%G-W%V"),
                        dt.format("%G-W%V")
                    )
                };
                if !existing.ends_with('\n') {
                    existing.push('\n');
                }
                existing.push_str(&section);
                atomic_write(&target, existing.as_bytes())?;
                Ok(target)
            }
        }
    }
}

fn atomic_write(target: &Path, data: &[u8]) -> Result<(), ExportError> {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let tmp_name = format!(".qb-{}.tmp", uuid::Uuid::new_v4());
    let tmp_path = parent.join(tmp_name);

    {
        let mut file = File::create(&tmp_path)?;
        file.write_all(data)?;
        file.sync_all()?;
    }

    fs::rename(&tmp_path, target)?;
    Ok(())
}

fn yaml_escape(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', " ")
}

fn is_single_symbol_flag(raw: &str) -> bool {
    matches!(raw.trim(), "?" | "？" | "!" | "！" | "~" | "～")
}

fn resolve_primary_title(card: &ReviewCardItem) -> String {
    let raw = card.raw_input.trim();
    if !raw.is_empty() && !is_single_symbol_flag(raw) {
        return raw.to_string();
    }
    let restored = card.restored_question.trim();
    if !restored.is_empty() {
        return restored.to_string();
    }
    "未命名思考记录".to_string()
}

fn render_single_markdown(card: &ReviewCardItem, dt: DateTime<Local>) -> String {
    let tags_yaml = if card.topic_tags.is_empty() {
        "[\"querybeacon\"]".to_string()
    } else {
        let items: Vec<String> = card
            .topic_tags
            .iter()
            .map(|t| format!("\"{}\"", yaml_escape(t)))
            .collect();
        format!("[{}]", items.join(", "))
    };

    let primary_title = resolve_primary_title(card);
    let raw_trimmed = card.raw_input.trim();
    let restored_trimmed = card.restored_question.trim();
    let anchor = card.source_anchor.as_deref().unwrap_or("");
    let mut md = format!(
        "---\nbeacon_id: \"{}\"\ncaptured_at: \"{}\"\nsource_app: \"{}\"\nsource_title: \"{}\"\nsource_anchor: \"{}\"\ntags: {}\n---\n\n",
        yaml_escape(&card.uuid),
        dt.to_rfc3339(),
        yaml_escape(&card.source_app),
        yaml_escape(&card.source_title),
        yaml_escape(anchor),
        tags_yaml
    );

    md.push_str(&format!("# {}\n\n", primary_title));

    // 一、用户自己的原始想法与现场情境（个人思想史主体）
    md.push_str("## 我的想法与现场\n\n");
    if raw_trimmed.is_empty() {
        md.push_str("- 记录方式：划词零字插旗\n");
    } else if is_single_symbol_flag(raw_trimmed) {
        md.push_str(&format!("- 记录方式：单符号直觉插旗（`{raw_trimmed}`）\n"));
    } else {
        md.push_str(&format!("- 原始想法：{raw_trimmed}\n"));
    }
    if !card.source_title.trim().is_empty() || !card.source_app.trim().is_empty() {
        let source_label =
            if !card.source_title.trim().is_empty() && !card.source_app.trim().is_empty() {
                format!(
                    "{} (`{}`)",
                    card.source_title.trim(),
                    card.source_app.trim()
                )
            } else if !card.source_title.trim().is_empty() {
                card.source_title.trim().to_string()
            } else {
                format!("`{}`", card.source_app.trim())
            };
        md.push_str(&format!("- 来源现场：{source_label}\n"));
    } else {
        md.push_str("- 来源现场：纯独立念头（已剥离窗口上下文）\n");
    }
    if !anchor.is_empty() {
        md.push_str(&format!("- 原文锚点：[回跳来源]({anchor})\n"));
    }
    if let Some(ctx) = card
        .context_text
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        md.push_str(&format!("\n> {}\n", ctx.trim().replace('\n', "\n> ")));
    }

    // 二、用户自己的判断与批注（有写直接带入，没写则预留空位）
    md.push_str("\n## 我的判断与补记\n\n");
    if let Some(note) = card.user_note.as_deref().filter(|s| !s.trim().is_empty()) {
        md.push_str(&format!("{note}\n"));
    } else {
        md.push_str("- \n");
    }

    // 三、清晰隔离的 AI 辅助线索
    md.push_str("\n## AI 辅助线索（仅供参考）\n\n");
    if !restored_trimmed.is_empty() && restored_trimmed != primary_title {
        md.push_str(&format!("> AI 切入点：{restored_trimmed}\n\n"));
    }
    md.push_str(&format!("**{}**\n\n", card.hook_sentence));
    for insight in &card.core_insights {
        md.push_str(&format!("- {}\n", insight));
    }
    if !card.modules.is_empty() {
        md.push_str("\n### 多视角参考\n\n");
        for m in &card.modules {
            md.push_str(&format!("#### {}\n\n{}\n\n", m.label, m.content));
        }
    }
    md
}

fn render_weekly_section(card: &ReviewCardItem, dt: DateTime<Local>) -> String {
    let primary_title = resolve_primary_title(card);
    let restored_trimmed = card.restored_question.trim();
    let mut md = format!("## {} · {}\n\n", dt.format("%m-%d %H:%M"), primary_title);
    if !card.source_title.trim().is_empty() || !card.source_app.trim().is_empty() {
        md.push_str(&format!(
            "- 来源：`{}` · {}\n",
            card.source_app, card.source_title
        ));
    } else {
        md.push_str("- 来源：纯独立念头\n");
    }
    if let Some(anchor) = card.source_anchor.as_deref().filter(|s| !s.is_empty()) {
        md.push_str(&format!("- 锚点：{anchor}\n"));
    }
    if let Some(ctx) = card
        .context_text
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        md.push_str(&format!("\n> {}\n", ctx.trim().replace('\n', "\n> ")));
    }
    if let Some(note) = card.user_note.as_deref().filter(|s| !s.trim().is_empty()) {
        md.push_str(&format!("\n**我的判断与补记：**\n\n{note}\n"));
    }
    md.push_str("\n**AI 辅助线索（仅供参考）：**\n\n");
    if !restored_trimmed.is_empty() && restored_trimmed != primary_title {
        md.push_str(&format!("- AI 切入点：{restored_trimmed}\n"));
    }
    md.push_str(&format!("- **{}**\n", card.hook_sentence));
    for insight in &card.core_insights {
        md.push_str(&format!("- {insight}\n"));
    }
    for m in &card.modules {
        md.push_str(&format!("\n### {}\n{}\n", m.label, m.content));
    }
    md.push_str("\n---\n\n");
    md
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::PerspectiveKind;

    #[test]
    fn exports_single_markdown_atomically() {
        let dir = std::env::temp_dir().join(format!("qb_export_test_{}", uuid::Uuid::new_v4()));
        let card = ReviewCardItem {
            id: 1,
            uuid: "12345678-abcd-efgh".to_string(),
            raw_input: "为什么这里需要屏障？".to_string(),
            user_note: Some("  - **本质**是控制跨线程可见性顺序  \n    - 补充".to_string()),
            context_source: "L1_selection".to_string(),
            context_text: Some("Memory ordering guarantees...".to_string()),
            source_app: "msedge.exe".to_string(),
            source_title: "Rustonomicon".to_string(),
            source_anchor: Some("https://doc.rust-lang.org/nomicon/".to_string()),
            created_at: 1_730_000_000_000,
            analyzed_at: Some(1_730_000_010_000),
            reviewed_at: None,
            restored_question: "Acquire/Release 内存序如何阻止重排？".to_string(),
            hook_sentence: "它约束的不是指令本身，而是跨线程的可见性前沿。".to_string(),
            core_insights: vec!["Release 之前的写对 Acquire 之后可见".to_string()],
            modules: vec![crate::models::PerspectiveModule {
                kind: PerspectiveKind::Mechanism,
                label: "底层机制".to_string(),
                content: "建立 happens-before 偏序关系。".to_string(),
            }],
            topic_tags: vec!["并发".to_string(), "内存模型".to_string()],
            model_used: "gpt-4o-mini".to_string(),
        };

        let exporter = MarkdownExporter;
        let path = exporter
            .export_card(&card, &dir, ExportMode::SingleFile)
            .expect("export");
        assert!(path.exists());
        let content = fs::read_to_string(&path).expect("read");
        assert!(content.contains("beacon_id: \"12345678-abcd-efgh\""));
        assert!(content.contains("# 为什么这里需要屏障？"));
        assert!(content.contains("## 我的判断与补记"));
        let note = card.user_note.as_deref().expect("note");
        assert!(content.contains(&format!("## 我的判断与补记\n\n{note}\n")));
        let date = Local::now();
        assert!(render_weekly_section(&card, date)
            .contains(&format!("**我的判断与补记：**\n\n{note}\n")));
        assert!(content.contains("## AI 辅助线索（仅供参考）"));
        assert!(content.contains("Acquire/Release 内存序如何阻止重排？"));
        let _ = fs::remove_dir_all(&dir);
    }
}
