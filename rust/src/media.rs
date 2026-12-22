use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use uuid::Uuid;

use crate::state::{AppError, ModelEntry};

const MIB: usize = 1024 * 1024;

pub fn accepts_images(id: &str, route: Option<&ModelEntry>) -> bool {
    if let Some(r) = route {
        if let Some(ref cap) = r.capabilities {
            if let Some(v) = cap.vision {
                return v;
            }
        }
    }
    matches!(
        id.to_ascii_lowercase().as_str(),
        "auto" | "deepseek-v4-pro" | "deepseek-flash"
    )
}

pub struct SplitMediaResult {
    pub messages: Vec<Value>,
    pub images: Vec<Value>,
    pub attachments: Vec<PathBuf>,
    pub temp_dir: Option<PathBuf>,
}

impl Drop for SplitMediaResult {
    fn drop(&mut self) {
        if let Some(ref dir) = self.temp_dir {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

fn invalid_image(msg: &str, status: u16) -> AppError {
    AppError::new(status, "invalid_image", msg, "invalid_request_error")
}

fn invalid_attachment(msg: &str, status: u16) -> AppError {
    AppError::new(status, "invalid_attachment", msg, "invalid_request_error")
}

fn decode_image_part(part: &Value) -> Result<(usize, Value), AppError> {
    let part_type = part.get("type").and_then(Value::as_str).unwrap_or("");
    let url_owned: String;
    let url_opt: Option<&str> = if part_type == "image_url" {
        if let Some(u) = part.get("image_url").and_then(Value::as_str) {
            Some(u)
        } else {
            part.get("image_url")
                .and_then(|v| v.get("url"))
                .and_then(Value::as_str)
        }
    } else if part_type == "image"
        && part
            .get("source")
            .and_then(|s| s.get("type"))
            .and_then(Value::as_str)
            == Some("base64")
    {
        let mt = part
            .get("source")
            .and_then(|s| s.get("media_type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let data = part
            .get("source")
            .and_then(|s| s.get("data"))
            .and_then(Value::as_str)
            .unwrap_or("");
        url_owned = format!("data:{mt};base64,{data}");
        Some(url_owned.as_str())
    } else {
        part.get("image_url").and_then(Value::as_str)
    };

    let url = url_opt.ok_or_else(|| {
        invalid_image(
            "Use an inline base64 PNG, JPEG or WebP image. URLs and file paths are disabled.",
            400,
        )
    })?;

    let lower = url.get(..32.min(url.len())).unwrap_or(url).to_ascii_lowercase();
    let (declared_type, prefix_len) = if lower.starts_with("data:image/png;base64,") {
        ("png", "data:image/png;base64,".len())
    } else if lower.starts_with("data:image/jpeg;base64,") {
        ("jpeg", "data:image/jpeg;base64,".len())
    } else if lower.starts_with("data:image/jpg;base64,") {
        ("jpeg", "data:image/jpg;base64,".len())
    } else if lower.starts_with("data:image/webp;base64,") {
        ("webp", "data:image/webp;base64,".len())
    } else {
        return Err(invalid_image(
            "Use an inline base64 PNG, JPEG or WebP image. URLs and file paths are disabled.",
            400,
        ));
    };

    let cleaned: String = url[prefix_len..]
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty()
        || !cleaned
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
    {
        return Err(invalid_image("Invalid image encoding.", 400));
    }
    let rem = cleaned.len() % 4;
    let padded = if rem == 0 {
        cleaned
    } else {
        format!("{}{}", cleaned, "=".repeat(4 - rem))
    };
    if padded.len() > 4 * ((5 * MIB + 2) / 3) {
        return Err(invalid_image("Image exceeds 5 MiB.", 413));
    }
    let bytes = B64
        .decode(padded.as_bytes())
        .map_err(|_| invalid_image("Invalid image encoding.", 400))?;
    if bytes.len() > 5 * MIB {
        return Err(invalid_image("Image exceeds 5 MiB.", 413));
    }
    let canonical = B64.encode(&bytes);
    if bytes.len() < 16 || canonical != padded {
        return Err(invalid_image("Invalid image encoding.", 400));
    }

    let detected = if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        Some("png")
    } else if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        Some("jpeg")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    };
    if detected != Some(declared_type) {
        return Err(invalid_image(
            "Image signature does not match media type.",
            400,
        ));
    }

    Ok((
        bytes.len(),
        json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": format!("image/{declared_type}"),
                "data": canonical,
            }
        }),
    ))
}

fn sanitize_filename(raw: &str, fallback_ext: &str, index: usize) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_start_matches('.');
    if !trimmed.is_empty() && trimmed.len() <= 80 && Path::new(trimmed).extension().is_some() {
        return format!("{index}-{trimmed}");
    }
    let stem: String = if trimmed.is_empty() {
        format!("attachment-{index}")
    } else {
        trimmed.chars().take(48).collect()
    };
    format!("{stem}{fallback_ext}")
}

fn ext_for_mime(mime: &str) -> &'static str {
    match mime {
        "application/pdf" => ".pdf",
        "text/plain" => ".txt",
        "text/markdown" => ".md",
        "text/csv" => ".csv",
        "application/json" => ".json",
        "text/html" => ".html",
        "application/xml" | "text/xml" => ".xml",
        _ => ".dat",
    }
}

fn parse_data_uri(s: &str) -> Option<(String, &str)> {
    if !s.starts_with("data:") {
        return None;
    }
    let rest = &s[5..];
    let semi = rest.find(";base64,")?;
    let mime = rest[..semi].to_ascii_lowercase();
    let payload = &rest[semi + 8..];
    Some((mime, payload))
}

fn decode_file_part(part: &Value, index: usize) -> Result<(usize, Vec<u8>, String), AppError> {
    let ptype = part.get("type").and_then(Value::as_str).unwrap_or("");
    let mut mime = String::from("application/octet-stream");
    let mut raw_b64: Option<&str> = None;
    let mut filename = String::new();

    if ptype == "file" {
        if let Some(f) = part.get("file").and_then(Value::as_object) {
            filename = f
                .get("filename")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Some(fd) = f.get("file_data").and_then(Value::as_str) {
                if let Some((m, pay)) = parse_data_uri(fd) {
                    mime = m;
                    raw_b64 = Some(pay);
                } else if !fd.is_empty() {
                    raw_b64 = Some(fd);
                }
            }
        }
    } else if ptype == "input_file" {
        filename = part
            .get("filename")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if let Some(fd) = part.get("file_data").and_then(Value::as_str) {
            if let Some((m, pay)) = parse_data_uri(fd) {
                mime = m;
                raw_b64 = Some(pay);
            } else if !fd.is_empty() {
                raw_b64 = Some(fd);
            }
        }
    } else if ptype == "document" {
        filename = part
            .get("title")
            .or_else(|| part.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if let Some(src) = part.get("source").and_then(Value::as_object) {
            let stype = src.get("type").and_then(Value::as_str).unwrap_or("");
            if stype == "text" {
                if let Some(txt) = src.get("data").and_then(Value::as_str) {
                    let bytes = txt.as_bytes().to_vec();
                    if bytes.len() > 5 * MIB {
                        return Err(invalid_attachment("Attachment exceeds 5 MiB.", 413));
                    }
                    let fname = sanitize_filename(&filename, ".txt", index);
                    return Ok((bytes.len(), bytes, fname));
                }
            } else if stype == "base64" {
                mime = src
                    .get("media_type")
                    .and_then(Value::as_str)
                    .unwrap_or("application/pdf")
                    .to_ascii_lowercase();
                raw_b64 = src.get("data").and_then(Value::as_str);
            }
        }
    }

    let raw = raw_b64.ok_or_else(|| {
        invalid_attachment(
            "Use inline base64 file_data or document source. File IDs and URLs are disabled.",
            400,
        )
    })?;
    let cleaned: String = raw.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if cleaned.is_empty()
        || !cleaned
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
    {
        return Err(invalid_attachment("Invalid attachment base64 encoding.", 400));
    }
    let rem = cleaned.len() % 4;
    let padded = if rem == 0 {
        cleaned
    } else {
        format!("{}{}", cleaned, "=".repeat(4 - rem))
    };
    if padded.len() > 4 * ((5 * MIB + 2) / 3) {
        return Err(invalid_attachment("Attachment exceeds 5 MiB.", 413));
    }
    let bytes = B64
        .decode(padded.as_bytes())
        .map_err(|_| invalid_attachment("Invalid attachment base64 encoding.", 400))?;
    if bytes.is_empty() || bytes.len() > 5 * MIB {
        return Err(invalid_attachment("Attachment exceeds 5 MiB.", 413));
    }
    let fname = sanitize_filename(&filename, ext_for_mime(&mime), index);
    Ok((bytes.len(), bytes, fname))
}

pub fn split_media(
    input: &[Value],
    model: &str,
    route: Option<&ModelEntry>,
) -> Result<SplitMediaResult, AppError> {
    let mut images = Vec::new();
    let mut raw_files: Vec<(Vec<u8>, String)> = Vec::new();
    let mut total_bytes: usize = 0;
    let mut out_messages = Vec::with_capacity(input.len());

    for msg in input {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
        let Some(arr) = msg.get("content").and_then(Value::as_array) else {
            out_messages.push(msg.clone());
            continue;
        };
        let mut new_parts = Vec::with_capacity(arr.len());
        for part in arr {
            let ptype = part.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(ptype, "text" | "input_text" | "output_text") {
                new_parts.push(part.clone());
                continue;
            }
            if matches!(ptype, "file" | "input_file" | "document") {
                if !matches!(role, "user" | "tool") {
                    return Err(invalid_attachment(
                        "Attachments require a user or tool message.",
                        400,
                    ));
                }
                if raw_files.len() >= 4 {
                    return Err(invalid_attachment(
                        "Up to four file attachments per request.",
                        413,
                    ));
                }
                let (sz, bytes, fname) = decode_file_part(part, raw_files.len() + 1)?;
                total_bytes += sz;
                if total_bytes > 12 * MIB {
                    return Err(invalid_attachment("Combined attachments exceed 12 MiB.", 413));
                }
                let label = format!("[Attached file {}: {}]", raw_files.len() + 1, fname);
                raw_files.push((bytes, fname));
                new_parts.push(json!({ "type": "text", "text": label }));
                continue;
            }
            if !matches!(ptype, "image_url" | "input_image" | "image") {
                return Err(invalid_image("Unsupported input block.", 400));
            }
            if !matches!(role, "user" | "tool") {
                return Err(invalid_image("Images require a user or tool message.", 400));
            }
            if !accepts_images(model, route) {
                return Err(invalid_image(
                    "Image input is not supported or not verified for this model.",
                    400,
                ));
            }
            if images.len() >= 4 {
                return Err(invalid_image("Up to four images per request.", 413));
            }
            let (sz, block) = decode_image_part(part)?;
            total_bytes += sz;
            if total_bytes > 12 * MIB {
                return Err(invalid_image("Combined images exceed 12 MiB.", 413));
            }
            images.push(block);
            new_parts.push(json!({
                "type": "text",
                "text": format!("[Attached image {}]", images.len()),
            }));
        }
        let mut cloned = msg.clone();
        if let Some(obj) = cloned.as_object_mut() {
            obj.insert("content".to_string(), Value::Array(new_parts));
        }
        out_messages.push(cloned);
    }

    let mut temp_dir = None;
    let mut attachments = Vec::new();
    if !raw_files.is_empty() {
        let dir = std::env::temp_dir().join(format!("qorder-attach-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).map_err(|_| invalid_attachment("Attachment dir error.", 500))?;
        for (bytes, fname) in raw_files {
            let p = dir.join(fname);
            let res = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&p)
                .and_then(|mut f| std::io::Write::write_all(&mut f, &bytes));
            if res.is_err() {
                let _ = fs::remove_dir_all(&dir);
                return Err(invalid_attachment("Failed to write attachment.", 500));
            }
            attachments.push(p);
        }
        temp_dir = Some(dir);
    }

    Ok(SplitMediaResult {
        messages: out_messages,
        images,
        attachments,
        temp_dir,
    })
}

pub fn build_image_stream_input(prompt: &str, images: &[Value]) -> String {
    let mut content = images.to_vec();
    content.push(json!({
        "type": "text",
        "text": format!("Image numbers follow attachment order, starting at 1.\n{prompt}"),
    }));
    let envelope = json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": content,
        }
    });
    format!("{envelope}\n")
}
