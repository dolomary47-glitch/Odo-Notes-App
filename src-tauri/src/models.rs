use chrono::{DateTime, NaiveDateTime, SecondsFormat, Utc};
use rusqlite::types::ValueRef;
use serde::{Deserialize, Serialize};

// ── Timestamp helpers ───────────────────────────────────────────────────────
//
// Prisma stores SQLite `DateTime` columns as INTEGER epoch milliseconds.
// Legacy rows could also be ISO-ish text; `ts_from_value` accepts both while
// every write uses epoch milliseconds so the web app can still open the file.

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn ms_to_iso(ms: i64) -> String {
    match DateTime::<Utc>::from_timestamp_millis(ms) {
        Some(dt) => dt.to_rfc3339_opts(SecondsFormat::Millis, true),
        None => DateTime::<Utc>::from_timestamp_millis(0)
            .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
            .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string()),
    }
}

pub fn ts_from_value(value: ValueRef<'_>) -> i64 {
    match value {
        ValueRef::Integer(i) => {
            // Defensive: seconds vs milliseconds (millisecond epochs are > 1e11).
            if i.abs() > 0 && i.abs() < 100_000_000_000 {
                i * 1000
            } else {
                i
            }
        }
        ValueRef::Real(f) => f as i64,
        ValueRef::Text(bytes) => {
            let text = String::from_utf8_lossy(bytes);
            let trimmed = text.trim();
            if let Ok(i) = trimmed.parse::<i64>() {
                return if i.abs() > 0 && i.abs() < 100_000_000_000 {
                    i * 1000
                } else {
                    i
                };
            }
            if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
                return dt.with_timezone(&Utc).timestamp_millis();
            }
            for fmt in ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f"] {
                if let Ok(naive) = NaiveDateTime::parse_from_str(trimmed, fmt) {
                    return naive.and_utc().timestamp_millis();
                }
            }
            0
        }
        _ => 0,
    }
}

pub fn ts_col(row: &rusqlite::Row<'_>, idx: usize) -> rusqlite::Result<i64> {
    Ok(ts_from_value(row.get_ref(idx)?))
}

// ── Text helpers (mirroring the JavaScript implementations) ─────────────────

/// `text.trim().split(/\s+/).filter(Boolean).length`
pub fn count_words(text: &str) -> i64 {
    text.split_whitespace().count() as i64
}

/// JavaScript `string.length` counts UTF-16 code units.
pub fn char_count(text: &str) -> i64 {
    text.encode_utf16().count() as i64
}

// ── DTOs ────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TagCount {
    pub notes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FolderCount {
    pub notes: i64,
    pub children: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TagDto {
    pub id: String,
    pub name: String,
    pub color: String,
    pub created_at: String,
    #[serde(rename = "_count", skip_serializing_if = "Option::is_none")]
    pub count: Option<TagCount>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FolderDto {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub color: String,
    pub parent_id: Option<String>,
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(rename = "_count", skip_serializing_if = "Option::is_none")]
    pub count: Option<FolderCount>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NoteTagDto {
    pub note_id: String,
    pub tag_id: String,
    pub tag: TagDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NoteDto {
    pub id: String,
    pub title: String,
    pub content: String,
    pub folder_id: Option<String>,
    pub is_favorite: bool,
    pub is_pinned: bool,
    pub is_trashed: bool,
    pub word_count: i64,
    pub char_count: i64,
    pub accent_color: Option<String>,
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
    pub folder: Option<FolderDto>,
    pub tags: Vec<NoteTagDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NoteVersionMetaDto {
    pub id: String,
    pub title: String,
    pub word_count: i64,
    pub char_count: i64,
    pub source: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NoteVersionFullDto {
    pub id: String,
    pub note_id: String,
    pub title: String,
    pub content: String,
    pub word_count: i64,
    pub char_count: i64,
    pub source: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BacklinkDto {
    pub id: String,
    pub title: String,
    pub excerpt: String,
    pub accent_color: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BacklinksResponse {
    pub backlinks: Vec<BacklinkDto>,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GraphNodeDto {
    pub id: String,
    pub title: String,
    pub folder_id: Option<String>,
    pub accent_color: Option<String>,
    pub is_favorite: bool,
    pub word_count: i64,
    pub updated_at: String,
    pub degree: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GraphEdgeDto {
    pub source: String,
    pub target: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GhostDto {
    pub id: String,
    pub title: String,
    pub degree: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GraphFolderDto {
    pub id: String,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GraphDataResponse {
    pub nodes: Vec<GraphNodeDto>,
    pub edges: Vec<GraphEdgeDto>,
    pub ghosts: Vec<GhostDto>,
    pub folders: Vec<GraphFolderDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityDayDto {
    pub date: String,
    pub words: i64,
    pub notes: i64,
    pub edits: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityResponseDto {
    pub days: Vec<ActivityDayDto>,
    pub current_streak: i64,
    pub longest_streak: i64,
    pub total_words: i64,
    pub total_notes_created: i64,
    pub active_days: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponseDto {
    pub notes: Vec<NoteDto>,
    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MarkdownFileDto {
    pub name: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DictationResponseDto {
    pub text: String,
    pub words: i64,
    pub provider: String,
    pub language: String,
}

// ── Inputs ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NotesFilter {
    pub all: Option<bool>,
    pub folder_id: Option<String>,
    pub search: Option<String>,
    pub is_favorite: Option<bool>,
    pub is_trashed: Option<bool>,
    pub tag: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CreateNoteInput {
    pub title: Option<String>,
    pub content: Option<String>,
    pub folder_id: Option<String>,
    pub accent_color: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FolderCreateInput {
    pub name: String,
    pub icon: Option<String>,
    pub color: Option<String>,
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FolderUpdateInput {
    pub name: Option<String>,
    pub icon: Option<String>,
    pub color: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TagCreateInput {
    pub name: String,
    pub color: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TagUpdateInput {
    pub name: Option<String>,
    pub color: Option<String>,
}
