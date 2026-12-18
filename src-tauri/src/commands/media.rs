use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use tauri::http::{header, HeaderValue, Request, Response, StatusCode};
use tauri::State;

use crate::db::DbPool;
use crate::error::{AppError, AppResult};
use crate::ids::new_id;
use crate::models::now_ms;
use crate::state::AppState;

pub const MAX_MEDIA_SIZE: usize = 25 * 1024 * 1024; // 25 MB

/// File extension for a MIME type, falling back to the filename extension.
pub fn extension_for_mime(mime: &str, filename: &str) -> String {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let mapped = match base.as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        "image/svg+xml" => Some("svg"),
        "image/bmp" => Some("bmp"),
        "image/avif" => Some("avif"),
        "audio/mpeg" | "audio/mp3" => Some("mp3"),
        "audio/wav" | "audio/x-wav" | "audio/wave" => Some("wav"),
        "audio/ogg" => Some("ogg"),
        "audio/oga" => Some("oga"),
        "audio/opus" => Some("opus"),
        "audio/webm" => Some("webm"),
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => Some("m4a"),
        "audio/aac" => Some("aac"),
        "audio/flac" | "audio/x-flac" => Some("flac"),
        _ => None,
    };
    if let Some(ext) = mapped {
        return ext.to_string();
    }
    if let Some((_, ext)) = filename.rsplit_once('.') {
        let cleaned: String = ext
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(8)
            .collect::<String>()
            .to_ascii_lowercase();
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    "bin".to_string()
}

fn header_string(request: &tauri::ipc::Request<'_>, name: &str) -> String {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string()
}

pub fn upload_media_impl(
    pool: &DbPool,
    media_dir: &Path,
    filename: String,
    mime_type: String,
    bytes: Vec<u8>,
) -> AppResult<String> {
    let mime = mime_type.trim().to_string();
    if !(mime.starts_with("image/") || mime.starts_with("audio/")) {
        let shown = if mime.is_empty() {
            "unknown"
        } else {
            mime.as_str()
        };
        return Err(AppError::msg(format!(
            "Unsupported file type \"{shown}\" — images and audio only"
        )));
    }
    if bytes.len() > MAX_MEDIA_SIZE {
        return Err(AppError::msg("File too large (max 25 MB)"));
    }

    let filename = if filename.trim().is_empty() {
        "untitled".to_string()
    } else {
        filename
    };
    let id = new_id();
    let ext = extension_for_mime(&mime, &filename);
    let rel_path = format!("{id}.{ext}");
    std::fs::create_dir_all(media_dir)?;
    let full_path = media_dir.join(&rel_path);
    std::fs::write(&full_path, &bytes)?;

    let insert = (|| -> AppResult<()> {
        let conn = pool.get()?;
        conn.execute(
            r#"
            INSERT INTO "MediaFile" ("id", "filename", "mimeType", "size", "path", "createdAt")
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            "#,
            params![id, filename, mime, bytes.len() as i64, rel_path, now_ms()],
        )?;
        Ok(())
    })();
    if let Err(error) = insert {
        let _ = std::fs::remove_file(&full_path);
        return Err(error);
    }
    Ok(id)
}

#[tauri::command]
pub async fn media_upload(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("No file provided".to_string()),
    };
    let raw_filename = header_string(&request, "x-filename");
    let filename = percent_decode_str(&raw_filename)
        .decode_utf8_lossy()
        .to_string();
    let mime_type = header_string(&request, "x-mime-type");

    let pool = state.pool.clone();
    let media_dir = state.paths.media_dir.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        upload_media_impl(&pool, &media_dir, filename, mime_type, bytes)
    })
    .await
    .map_err(|e| e.to_string())?;

    result.map_err(|error| {
        let message = error.to_string();
        if message.starts_with("Unsupported file type") || message.starts_with("File too large") {
            message
        } else {
            eprintln!("Error uploading media: {message}");
            "Upload failed".to_string()
        }
    })
}

// ── Media lookup (for the odo-media:// protocol and audio playback) ─────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub id: String,
    pub filename: String,
    pub mime_type: String,
    pub size: u64,
}

pub enum MediaBacking {
    File(PathBuf),
    Blob(Vec<u8>),
}

pub struct MediaRecord {
    pub filename: String,
    pub mime_type: String,
    pub size: u64,
    pub backing: MediaBacking,
}

pub fn lookup_media(pool: &DbPool, media_dir: &Path, id: &str) -> AppResult<Option<MediaRecord>> {
    let conn = pool.get()?;

    let file_row: Option<(String, String, String, i64)> = conn
        .query_row(
            r#"SELECT "filename", "mimeType", "path", "size" FROM "MediaFile" WHERE "id" = ?1"#,
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;

    if let Some((filename, mime_type, path, size)) = file_row {
        let candidate = Path::new(&path);
        let full_path = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            media_dir.join(candidate)
        };
        if let Ok(meta) = std::fs::metadata(&full_path) {
            if meta.is_file() {
                let actual_size = if meta.len() > 0 || size <= 0 {
                    meta.len()
                } else {
                    size as u64
                };
                return Ok(Some(MediaRecord {
                    filename,
                    mime_type,
                    size: actual_size,
                    backing: MediaBacking::File(full_path),
                }));
            }
        }
    }

    // Legacy BLOB fallback (also keeps legacy rows readable if export failed).
    let blob_row: Option<(String, String, Vec<u8>)> = conn
        .query_row(
            r#"SELECT "filename", "mimeType", "data" FROM "Media" WHERE "id" = ?1"#,
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    if let Some((filename, mime_type, data)) = blob_row {
        let size = data.len() as u64;
        return Ok(Some(MediaRecord {
            filename,
            mime_type,
            size,
            backing: MediaBacking::Blob(data),
        }));
    }

    Ok(None)
}

/// Metadata for a stored media row (used by the frontend audio loader to
/// rebuild a correctly-typed `Blob` URL).
pub fn media_info_impl(pool: &DbPool, media_dir: &Path, id: &str) -> AppResult<MediaInfo> {
    match lookup_media(pool, media_dir, id)? {
        Some(record) => Ok(MediaInfo {
            id: id.to_string(),
            filename: record.filename,
            mime_type: record.mime_type,
            size: record.size,
        }),
        None => Err(AppError::msg("Media not found")),
    }
}

/// Read the full bytes of a stored media row. Used by the frontend audio
/// player because WebKitGTK refuses to feed `<audio>` from custom URI schemes
/// (`odo-media://`); the bytes are wrapped in a `blob:` URL instead.
pub fn read_media_bytes_impl(pool: &DbPool, media_dir: &Path, id: &str) -> AppResult<Vec<u8>> {
    match lookup_media(pool, media_dir, id)? {
        Some(record) => read_backing_range(&record.backing, 0, record.size),
        None => Err(AppError::msg("Media not found")),
    }
}

#[tauri::command]
pub async fn media_info(state: State<'_, AppState>, id: String) -> Result<MediaInfo, String> {
    let pool = state.pool.clone();
    let media_dir = state.paths.media_dir.clone();
    tauri::async_runtime::spawn_blocking(move || media_info_impl(&pool, &media_dir, &id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn media_read(
    state: State<'_, AppState>,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    let pool = state.pool.clone();
    let media_dir = state.paths.media_dir.clone();
    let bytes =
        tauri::async_runtime::spawn_blocking(move || read_media_bytes_impl(&pool, &media_dir, &id))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Extract the media id from any the platform-specific request URI forms:
/// `odo-media://{id}`, `odo-media://localhost/{id}`,
/// `http(s)://odo-media.localhost/{id}`.
pub fn extract_id_from_uri(uri: &str) -> Option<String> {
    let clean = uri.split(['?', '#']).next().unwrap_or("");
    let lower = clean.to_ascii_lowercase();

    let rest = if lower.starts_with("odo-media://") {
        &clean["odo-media://".len()..]
    } else if lower.starts_with("http://odo-media.localhost/") {
        &clean["http://odo-media.localhost/".len()..]
    } else if lower.starts_with("https://odo-media.localhost/") {
        &clean["https://odo-media.localhost/".len()..]
    } else if lower == "http://odo-media.localhost" || lower == "https://odo-media.localhost" {
        ""
    } else {
        return None;
    };

    let mut rest = rest.trim_start_matches('/');
    if rest.len() >= "localhost/".len()
        && rest[.."localhost/".len()].eq_ignore_ascii_case("localhost/")
    {
        rest = &rest["localhost/".len()..];
    } else if rest.eq_ignore_ascii_case("localhost") {
        rest = "";
    }
    let segment = rest.trim_matches('/').split('/').next().unwrap_or("");
    let decoded = percent_decode_str(segment).decode_utf8_lossy().to_string();
    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RangeDecision {
    Full,
    /// Inclusive byte bounds.
    Partial(u64, u64),
    Unsatisfiable,
}

pub fn resolve_range(range_header: Option<&str>, total: u64) -> RangeDecision {
    let Some(raw) = range_header else {
        return RangeDecision::Full;
    };
    let raw = raw.trim();
    let Some(spec) = raw.strip_prefix("bytes=") else {
        return RangeDecision::Full;
    };
    let spec = spec.split(',').next().unwrap_or("").trim();
    if spec.is_empty() || total == 0 {
        return RangeDecision::Unsatisfiable;
    }
    let Some((start_s, end_s)) = spec.split_once('-') else {
        return RangeDecision::Full;
    };
    let start_s = start_s.trim();
    let end_s = end_s.trim();

    if start_s.is_empty() {
        let Ok(suffix) = end_s.parse::<u64>() else {
            return RangeDecision::Full;
        };
        if suffix == 0 {
            return RangeDecision::Unsatisfiable;
        }
        let start = total.saturating_sub(suffix);
        return RangeDecision::Partial(start, total - 1);
    }

    let Ok(start) = start_s.parse::<u64>() else {
        return RangeDecision::Full;
    };
    if start >= total {
        return RangeDecision::Unsatisfiable;
    }
    let end = if end_s.is_empty() {
        total - 1
    } else {
        match end_s.parse::<u64>() {
            Ok(value) => value.min(total - 1),
            Err(_) => return RangeDecision::Full,
        }
    };
    if end < start {
        return RangeDecision::Unsatisfiable;
    }
    RangeDecision::Partial(start, end)
}

fn read_backing_range(backing: &MediaBacking, start: u64, len: u64) -> AppResult<Vec<u8>> {
    match backing {
        MediaBacking::File(path) => {
            let mut file = File::open(path)?;
            file.seek(SeekFrom::Start(start))?;
            let mut buffer = vec![0u8; len as usize];
            file.read_exact(&mut buffer)?;
            Ok(buffer)
        }
        MediaBacking::Blob(data) => {
            let start = start as usize;
            let end = start.saturating_add(len as usize).min(data.len());
            if start > data.len() {
                return Err(AppError::msg("Range out of bounds"));
            }
            Ok(data[start..end].to_vec())
        }
    }
}

fn serve_lookup(
    pool: &DbPool,
    media_dir: &Path,
    id: &str,
    request: &Request<Vec<u8>>,
) -> AppResult<Response<Vec<u8>>> {
    let Some(record) = lookup_media(pool, media_dir, id)? else {
        return Ok(Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(header::CONTENT_TYPE, "text/plain")
            .body(b"Not found".to_vec())
            .unwrap());
    };

    let total = record.size;
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok());
    let decision = resolve_range(range_header, total);

    let disposition = format!(
        "inline; filename=\"{}\"",
        utf8_percent_encode(&record.filename, NON_ALPHANUMERIC)
    );
    let cache_control = if cfg!(debug_assertions) {
        "no-cache"
    } else {
        "public, max-age=31536000, immutable"
    };

    let builder = Response::builder()
        .header(header::CONTENT_TYPE, record.mime_type.as_str())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, cache_control)
        .header(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&disposition)
                .unwrap_or_else(|_| HeaderValue::from_static("inline")),
        );

    match decision {
        RangeDecision::Unsatisfiable => {
            let response = builder
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                .header(header::CONTENT_LENGTH, "0")
                .body(Vec::new())
                .unwrap();
            Ok(response)
        }
        RangeDecision::Partial(start, end) => {
            let len = end - start + 1;
            let body = read_backing_range(&record.backing, start, len)?;
            let response = builder
                .status(StatusCode::PARTIAL_CONTENT)
                .header(
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{end}/{total}"),
                )
                .header(header::CONTENT_LENGTH, len.to_string())
                .body(body)
                .unwrap();
            Ok(response)
        }
        RangeDecision::Full => {
            let body = read_backing_range(&record.backing, 0, total)?;
            let response = builder
                .status(StatusCode::OK)
                .header(header::CONTENT_LENGTH, total.to_string())
                .body(body)
                .unwrap();
            Ok(response)
        }
    }
}

/// Synchronous handler for the `odo-media://` custom URI scheme.
pub fn protocol_response(
    pool: &DbPool,
    media_dir: &Path,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let method = request.method().as_str().to_ascii_uppercase();
    if method != "GET" && method != "HEAD" {
        return Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .header(header::ALLOW, "GET, HEAD")
            .body(Vec::new())
            .unwrap();
    }

    let uri = request.uri().to_string();
    let Some(id) = extract_id_from_uri(&uri) else {
        return Response::builder()
            .status(StatusCode::BAD_REQUEST)
            .header(header::CONTENT_TYPE, "text/plain")
            .body(b"Bad media request".to_vec())
            .unwrap();
    };

    match serve_lookup(pool, media_dir, &id, request) {
        Ok(mut response) => {
            if method == "HEAD" {
                *response.body_mut() = Vec::new();
            }
            response
        }
        Err(error) => {
            eprintln!("Error serving media: {error}");
            Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .header(header::CONTENT_TYPE, "text/plain")
                .body(b"Failed to serve media".to_vec())
                .unwrap()
        }
    }
}
