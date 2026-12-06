use crate::models::{ExportMode, ReviewCardItem};
use crate::storage::attachments;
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

#[derive(Default)]
pub struct MarkdownExporter {
    pub data_dir: Option<PathBuf>,
}

impl MarkdownExporter {
    pub fn with_data_dir(data_dir: PathBuf) -> Self {
        Self {
            data_dir: Some(data_dir),
        }
    }

    fn copy_card_image(&self, card: &ReviewCardItem, export_dir: &Path) -> Option<String> {
        let rel = card.image_path.as_deref()?.trim();
        let data_dir = self.data_dir.as_deref()?;
        let bytes = attachments::read_attachment_bytes(data_dir, rel).ok()?;
        let assets_dir = export_dir.join("assets");
        fs::create_dir_all(&assets_dir).ok()?;
        let safe_uuid: String = card
            .uuid
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        let filename = format!("{safe_uuid}.jpg");
        let target = assets_dir.join(&filename);
        atomic_write(&target, &bytes).ok()?;
        Some(format!("assets/{filename}"))
    }
}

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
        let exported_image = self.copy_card_image(card, export_dir);

        match mode {
            ExportMode::SingleFile => {
                let short_id: String = card.uuid.chars().take(8).collect();
                let filename = format!("{}-{}.md", dt.format("%Y-%m-%d-%H%M"), short_id);
                let target = export_dir.join(filename);
                let content = render_single_markdown(card, dt, exported_image.as_deref());
                atomic_write(&target, content.as_bytes())?;
                Ok(target)
            }
            ExportMode::WeeklyAppend => {
                let filename = format!("QueryBeacon-{}.md", dt.format("%G-W%V"));
                let target = export_dir.join(filename);
                let section = render_weekly_section(card, dt, exported_image.as_deref());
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

fn render_single_markdown(
    card: &ReviewCardItem,
    dt: DateTime<Local>,
    exported_image: Option<&str>,
) -> String {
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
        let flag_label = if card.image_path.is_some()
            && card
                .context_text
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_none()
        {
            "截图零字插旗"
        } else {
            "划词零字插旗"
        };
        md.push_str(&format!("- 记录方式：{flag_label}\n"));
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
    if let Some(img_rel) = exported_image {
        md.push_str(&format!("\n![现场截图]({img_rel})\n"));
    }

    // 二、用户自己的判断与批注（有写直接带入，没写则预留空位）
    md.push_str("\n## 我的判断与补记\n\n");
    if let Some(note) = card.user_note.as_deref().filter(|s| !s.trim().is_empty()) {
        md.push_str(&format!("{note}\n"));
    } else {
        md.push_str("- \n");
    }

    // 三、清晰隔离的 AI 辅助线索（仅在已生成线索时写入，无 AI 时保持纯白纸导出）
    let has_ai_clue = !card.hook_sentence.trim().is_empty()
        || !card.modules.is_empty()
        || (!restored_trimmed.is_empty() && restored_trimmed != primary_title);
    if has_ai_clue {
        md.push_str("\n## AI 辅助线索（仅供参考）\n\n");
        if !restored_trimmed.is_empty() && restored_trimmed != primary_title {
            md.push_str(&format!("> AI 切入点：{restored_trimmed}\n\n"));
        }
        if !card.hook_sentence.trim().is_empty() {
            md.push_str(&format!("**{}**\n\n", card.hook_sentence.trim()));
        }
        for insight in &card.core_insights {
            md.push_str(&format!("- {}\n", insight));
        }
        if !card.modules.is_empty() {
            md.push_str("\n### 多视角参考\n\n");
            for m in &card.modules {
                md.push_str(&format!("#### {}\n\n{}\n\n", m.label, m.content));
            }
        }
    }
    md
}

fn render_weekly_section(
    card: &ReviewCardItem,
    dt: DateTime<Local>,
    exported_image: Option<&str>,
) -> String {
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
    if let Some(img_rel) = exported_image {
        md.push_str(&format!("\n![现场截图]({img_rel})\n"));
    }
    if let Some(note) = card.user_note.as_deref().filter(|s| !s.trim().is_empty()) {
        md.push_str(&format!("\n**我的判断与补记：**\n\n{note}\n"));
    }
    let has_ai_clue = !card.hook_sentence.trim().is_empty()
        || !card.modules.is_empty()
        || (!restored_trimmed.is_empty() && restored_trimmed != primary_title);
    if has_ai_clue {
        md.push_str("\n**AI 辅助线索（仅供参考）：**\n\n");
        if !restored_trimmed.is_empty() && restored_trimmed != primary_title {
            md.push_str(&format!("- AI 切入点：{restored_trimmed}\n"));
        }
        if !card.hook_sentence.trim().is_empty() {
            md.push_str(&format!("- **{}**\n", card.hook_sentence.trim()));
        }
        for insight in &card.core_insights {
            md.push_str(&format!("- {insight}\n"));
        }
        for m in &card.modules {
            md.push_str(&format!("\n### {}\n{}\n", m.label, m.content));
        }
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
            status: "ready".to_string(),
            raw_input: "为什么这里需要屏障？".to_string(),
            user_note: Some("  - **本质**是控制跨线程可见性顺序  \n    - 补充".to_string()),
            context_source: "L1_selection".to_string(),
            context_text: Some("Memory ordering guarantees...".to_string()),
            image_path: None,
            source_app: "msedge.exe".to_string(),
            source_title: "Rustonomicon".to_string(),
            source_anchor: Some("https://doc.rust-lang.org/nomicon/".to_string()),
            created_at: 1_730_000_000_000,
            touched_at: 1_730_000_000_000,
            analyzed_at: Some(1_730_000_010_000),
            reviewed_at: None,
            exported_at: None,
            exported_path: None,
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

        let exporter = MarkdownExporter::default();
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
        assert!(render_weekly_section(&card, date, None)
            .contains(&format!("**我的判断与补记：**\n\n{note}\n")));
        assert!(content.contains("## AI 辅助线索（仅供参考）"));
        assert!(content.contains("Acquire/Release 内存序如何阻止重排？"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn exports_clean_markdown_without_ai_section_when_unanalyzed() {
        let dir = std::env::temp_dir().join(format!("qb_export_noai_{}", uuid::Uuid::new_v4()));
        let card = ReviewCardItem {
            id: 2,
            uuid: "87654321-abcd-efgh".to_string(),
            status: "ready".to_string(),
            raw_input: "离线记下的一条速记灵感".to_string(),
            user_note: Some("先记下来，晚点展开。".to_string()),
            context_source: "none".to_string(),
            context_text: None,
            image_path: None,
            source_app: String::new(),
            source_title: String::new(),
            source_anchor: None,
            created_at: 1_730_000_000_000,
            touched_at: 1_730_000_000_000,
            analyzed_at: None,
            reviewed_at: None,
            exported_at: None,
            exported_path: None,
            restored_question: String::new(),
            hook_sentence: String::new(),
            core_insights: vec![],
            modules: vec![],
            topic_tags: vec![],
            model_used: String::new(),
        };

        let exporter = MarkdownExporter::default();
        let path = exporter
            .export_card(&card, &dir, ExportMode::SingleFile)
            .expect("export");
        let content = fs::read_to_string(&path).expect("read");
        assert!(content.contains("# 离线记下的一条速记灵感"));
        assert!(content.contains("先记下来，晚点展开。"));
        assert!(!content.contains("## AI 辅助线索"));
        assert!(!render_weekly_section(&card, Local::now(), None).contains("AI 辅助线索"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn exports_screenshot_asset_alongside_markdown() {
        let data_dir =
            std::env::temp_dir().join(format!("qb_export_data_{}", uuid::Uuid::new_v4()));
        let export_dir =
            std::env::temp_dir().join(format!("qb_export_img_{}", uuid::Uuid::new_v4()));
        let rel = attachments::save_jpeg_atomic(&data_dir, "img-card-1", b"jpeg-bytes")
            .expect("save attachment");
        let card = ReviewCardItem {
            id: 3,
            uuid: "img-card-1".to_string(),
            status: "ready".to_string(),
            raw_input: "拐点怎么解释？".to_string(),
            user_note: None,
            context_source: "none".to_string(),
            context_text: None,
            image_path: Some(rel),
            source_app: "msedge.exe".to_string(),
            source_title: "Paper.pdf".to_string(),
            source_anchor: None,
            created_at: 1_730_000_000_000,
            touched_at: 1_730_000_000_000,
            analyzed_at: None,
            reviewed_at: None,
            exported_at: None,
            exported_path: None,
            restored_question: String::new(),
            hook_sentence: String::new(),
            core_insights: vec![],
            modules: vec![],
            topic_tags: vec![],
            model_used: String::new(),
        };
        let exporter = MarkdownExporter::with_data_dir(data_dir.clone());
        let path = exporter
            .export_card(&card, &export_dir, ExportMode::SingleFile)
            .expect("export");
        let content = fs::read_to_string(&path).expect("read");
        assert!(content.contains("![现场截图](assets/img-card-1.jpg)"));
        assert_eq!(
            fs::read(export_dir.join("assets").join("img-card-1.jpg")).expect("asset"),
            b"jpeg-bytes"
        );
        let _ = fs::remove_dir_all(&data_dir);
        let _ = fs::remove_dir_all(&export_dir);
    }
}
