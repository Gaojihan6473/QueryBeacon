use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use uuid::Uuid;

pub const ATTACHMENTS_DIR_NAME: &str = "attachments";

pub fn encode_jpeg_data_url(bytes: &[u8]) -> String {
    let encoded = BASE64_STANDARD.encode(bytes);
    format!("data:image/jpeg;base64,{encoded}")
}

pub fn decode_base64_payload(input: &str) -> Result<Vec<u8>, String> {
    let trimmed = input.trim();
    let b64 = match trimmed.find("base64,") {
        Some(idx) => &trimmed[idx + "base64,".len()..],
        None => trimmed,
    };
    BASE64_STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("图片编码解析失败：{e}"))
}

pub fn save_jpeg_atomic(
    data_dir: &Path,
    beacon_uuid: &str,
    jpeg_bytes: &[u8],
) -> Result<String, std::io::Error> {
    let dir = data_dir.join(ATTACHMENTS_DIR_NAME);
    fs::create_dir_all(&dir)?;

    let safe_name: String = beacon_uuid
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let stem = if safe_name.is_empty() {
        Uuid::new_v4().to_string()
    } else {
        safe_name
    };
    let filename = format!("{stem}.jpg");
    let target = dir.join(&filename);
    let tmp_path = dir.join(format!(".qb-{}.tmp", Uuid::new_v4()));

    {
        let mut file = File::create(&tmp_path)?;
        file.write_all(jpeg_bytes)?;
        file.sync_all()?;
    }

    fs::rename(&tmp_path, &target)?;
    Ok(format!("{ATTACHMENTS_DIR_NAME}/{filename}"))
}

pub fn resolve_attachment_path(data_dir: &Path, relative: &str) -> Option<PathBuf> {
    let trimmed = relative.trim();
    if trimmed.is_empty() {
        return None;
    }
    let rel = Path::new(trimmed);
    let mut comps = rel.components();
    let first = comps.next()?;
    let second = comps.next()?;
    if comps.next().is_some() {
        return None;
    }
    match (first, second) {
        (Component::Normal(dir), Component::Normal(file)) if dir == ATTACHMENTS_DIR_NAME => {
            Some(data_dir.join(dir).join(file))
        }
        _ => None,
    }
}

pub fn read_attachment_bytes(data_dir: &Path, relative: &str) -> Result<Vec<u8>, std::io::Error> {
    let Some(path) = resolve_attachment_path(data_dir, relative) else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "无效的附件路径",
        ));
    };
    fs::read(path)
}

pub fn remove_attachment_quietly(data_dir: &Path, relative: &str) {
    if let Some(path) = resolve_attachment_path(data_dir, relative) {
        let _ = fs::remove_file(path);
    }
}

pub fn cleanup_orphan_attachments(data_dir: &Path, active_paths: &HashSet<String>) -> usize {
    let dir = data_dir.join(ATTACHMENTS_DIR_NAME);
    let Ok(entries) = fs::read_dir(&dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let rel = format!("{ATTACHMENTS_DIR_NAME}/{name}");
        let is_temp = name.starts_with(".qb-") && name.ends_with(".tmp");
        if (is_temp || !active_paths.contains(&rel)) && fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_resolves_and_cleans_orphan_attachments() {
        let dir = std::env::temp_dir().join(format!("qb_attach_test_{}", Uuid::new_v4()));
        let rel = save_jpeg_atomic(&dir, "abc-123", b"fake-jpeg").expect("save");
        assert_eq!(rel, "attachments/abc-123.jpg");
        assert_eq!(
            read_attachment_bytes(&dir, &rel).expect("read"),
            b"fake-jpeg"
        );
        assert!(resolve_attachment_path(&dir, "../escape.jpg").is_none());
        assert!(resolve_attachment_path(&dir, "attachments/sub/a.jpg").is_none());

        let orphan = save_jpeg_atomic(&dir, "orphan-999", b"old").expect("save orphan");
        let mut active = HashSet::new();
        active.insert(rel.clone());
        let cleaned = cleanup_orphan_attachments(&dir, &active);
        assert_eq!(cleaned, 1);
        assert!(read_attachment_bytes(&dir, &rel).is_ok());
        assert!(read_attachment_bytes(&dir, &orphan).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
