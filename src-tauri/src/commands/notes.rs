use std::collections::HashMap;

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde_json::Value as JsonValue;
use tauri::State;

use crate::activity::{record_activity, RecordActivityOptions};
use crate::commands::versions::auto_snapshot_if_due;
use crate::db::DbPool;
use crate::error::{AppError, AppResult};
use crate::ids::new_id;
use crate::models::{
    char_count, count_words, ms_to_iso, now_ms, ts_col, CreateNoteInput, FolderDto, NoteDto,
    NoteTagDto, NotesFilter, SearchResponseDto, TagDto,
};
use crate::state::AppState;

pub const NOTE_COLS: &str = r#""id", "title", "content", "folderId", "isFavorite", "isPinned", "isTrashed", "wordCount", "charCount", "accentColor", "sortOrder", "createdAt", "updatedAt""#;
pub const FOLDER_COLS: &str =
    r#""id", "name", "icon", "color", "parentId", "sortOrder", "createdAt", "updatedAt""#;

pub fn escape_like(input: &str) -> String {
    input
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

pub fn row_to_note_core(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteDto> {
    Ok(NoteDto {
        id: row.get(0)?,
        title: row.get(1)?,
        content: row.get(2)?,
        folder_id: row.get(3)?,
        is_favorite: row.get::<_, i64>(4)? != 0,
        is_pinned: row.get::<_, i64>(5)? != 0,
        is_trashed: row.get::<_, i64>(6)? != 0,
        word_count: row.get(7)?,
        char_count: row.get(8)?,
        accent_color: row.get(9)?,
        sort_order: row.get(10)?,
        created_at: ms_to_iso(ts_col(row, 11)?),
        updated_at: ms_to_iso(ts_col(row, 12)?),
        folder: None,
        tags: Vec::new(),
    })
}

pub fn row_to_folder_core(row: &rusqlite::Row<'_>) -> rusqlite::Result<FolderDto> {
    Ok(FolderDto {
        id: row.get(0)?,
        name: row.get(1)?,
        icon: row.get(2)?,
        color: row.get(3)?,
        parent_id: row.get(4)?,
        sort_order: row.get(5)?,
        created_at: ms_to_iso(ts_col(row, 6)?),
        updated_at: ms_to_iso(ts_col(row, 7)?),
        count: None,
    })
}

pub fn row_to_tag_core(row: &rusqlite::Row<'_>) -> rusqlite::Result<TagDto> {
    Ok(TagDto {
        id: row.get(0)?,
        name: row.get(1)?,
        color: row.get(2)?,
        created_at: ms_to_iso(ts_col(row, 3)?),
        count: None,
    })
}

/// Hydrate `folder` and `tags` joins for a batch of notes in two queries.
pub fn hydrate_notes(conn: &Connection, notes: &mut [NoteDto]) -> AppResult<()> {
    if notes.is_empty() {
        return Ok(());
    }

    let mut folders: HashMap<String, FolderDto> = HashMap::new();
    {
        let mut stmt = conn.prepare(&format!(r#"SELECT {FOLDER_COLS} FROM "Folder""#))?;
        let rows = stmt.query_map([], row_to_folder_core)?;
        for folder in rows {
            let folder = folder?;
            folders.insert(folder.id.clone(), folder);
        }
    }

    let mut tags_by_note: HashMap<String, Vec<NoteTagDto>> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            r#"
            SELECT nt."noteId", nt."tagId", t."id", t."name", t."color", t."createdAt"
            FROM "NoteTag" nt
            JOIN "Tag" t ON t."id" = nt."tagId"
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(NoteTagDto {
                note_id: row.get(0)?,
                tag_id: row.get(1)?,
                tag: TagDto {
                    id: row.get(2)?,
                    name: row.get(3)?,
                    color: row.get(4)?,
                    created_at: ms_to_iso(ts_col(row, 5)?),
                    count: None,
                },
            })
        })?;
        for row in rows {
            let tag = row?;
            tags_by_note
                .entry(tag.note_id.clone())
                .or_default()
                .push(tag);
        }
    }

    for note in notes.iter_mut() {
        note.folder = note
            .folder_id
            .as_ref()
            .and_then(|id| folders.get(id).cloned());
        note.tags = tags_by_note.remove(&note.id).unwrap_or_default();
    }
    Ok(())
}

pub fn load_note_by_id(conn: &Connection, id: &str) -> AppResult<Option<NoteDto>> {
    let mut note = conn
        .query_row(
            &format!(r#"SELECT {NOTE_COLS} FROM "Note" WHERE "id" = ?1"#),
            params![id],
            row_to_note_core,
        )
        .optional()?;
    let Some(note_ref) = note.as_mut() else {
        return Ok(None);
    };

    if let Some(folder_id) = note_ref.folder_id.as_ref() {
        note_ref.folder = conn
            .query_row(
                &format!(r#"SELECT {FOLDER_COLS} FROM "Folder" WHERE "id" = ?1"#),
                params![folder_id],
                row_to_folder_core,
            )
            .optional()?;
    }

    let mut stmt = conn.prepare(
        r#"
        SELECT nt."noteId", nt."tagId", t."id", t."name", t."color", t."createdAt"
        FROM "NoteTag" nt
        JOIN "Tag" t ON t."id" = nt."tagId"
        WHERE nt."noteId" = ?1
        "#,
    )?;
    let tags = stmt
        .query_map(params![id], |row| {
            Ok(NoteTagDto {
                note_id: row.get(0)?,
                tag_id: row.get(1)?,
                tag: TagDto {
                    id: row.get(2)?,
                    name: row.get(3)?,
                    color: row.get(4)?,
                    created_at: ms_to_iso(ts_col(row, 5)?),
                    count: None,
                },
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    note_ref.tags = tags;

    Ok(note)
}

pub fn list_notes(pool: &DbPool, filter: &NotesFilter) -> AppResult<Vec<NoteDto>> {
    let conn = pool.get()?;

    let mut clauses: Vec<String> = Vec::new();
    let mut values: Vec<Value> = Vec::new();

    if let Some(folder_id) = filter.folder_id.as_deref().filter(|s| !s.is_empty()) {
        clauses.push(r#""folderId" = ?"#.to_string());
        values.push(Value::Text(folder_id.to_string()));
    }

    if let Some(is_favorite) = filter.is_favorite {
        clauses.push(r#""isFavorite" = ?"#.to_string());
        values.push(Value::Integer(if is_favorite { 1 } else { 0 }));
    }

    if filter.all == Some(true) {
        // Complete collection (trashed included) — the client filters locally.
    } else if let Some(is_trashed) = filter.is_trashed {
        clauses.push(r#""isTrashed" = ?"#.to_string());
        values.push(Value::Integer(if is_trashed { 1 } else { 0 }));
    } else {
        clauses.push(r#""isTrashed" = 0"#.to_string());
    }

    if let Some(search) = filter.search.as_deref().filter(|s| !s.is_empty()) {
        clauses
            .push(r#"(("title" LIKE ? ESCAPE '\' ) OR ("content" LIKE ? ESCAPE '\'))"#.to_string());
        let pattern = format!("%{}%", escape_like(search));
        values.push(Value::Text(pattern.clone()));
        values.push(Value::Text(pattern));
    }

    if let Some(tag) = filter.tag.as_deref().filter(|s| !s.is_empty()) {
        clauses.push(
            r#"EXISTS (SELECT 1 FROM "NoteTag" nt JOIN "Tag" t ON t."id" = nt."tagId" WHERE nt."noteId" = "Note"."id" AND t."name" = ?)"#.to_string(),
        );
        values.push(Value::Text(tag.to_string()));
    }

    let mut sql = format!(r#"SELECT {NOTE_COLS} FROM "Note""#);
    if !clauses.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&clauses.join(" AND "));
    }
    sql.push_str(r#" ORDER BY "updatedAt" DESC"#);

    let mut stmt = conn.prepare(&sql)?;
    let mut notes = stmt
        .query_map(params_from_iter(values.iter()), row_to_note_core)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    hydrate_notes(&conn, &mut notes)?;
    Ok(notes)
}

pub fn create_note(pool: &DbPool, data: &CreateNoteInput) -> AppResult<NoteDto> {
    let title = match data.title.as_deref() {
        Some(t) if !t.is_empty() => t.to_string(),
        _ => "Untitled".to_string(),
    };
    let content = data.content.clone().unwrap_or_default();
    let folder_id = data.folder_id.clone().filter(|s| !s.is_empty());
    let accent_color = data.accent_color.clone().filter(|s| !s.is_empty());
    let word_count = count_words(&content);
    let char_count = char_count(&content);
    let now = now_ms();
    let id = new_id();

    let mut conn = pool.get()?;
    {
        let tx = conn.transaction()?;
        tx.execute(
            r#"
            INSERT INTO "Note"
                ("id", "title", "content", "folderId", "isFavorite", "isPinned", "isTrashed",
                 "wordCount", "charCount", "accentColor", "sortOrder", "createdAt", "updatedAt")
            VALUES (?1, ?2, ?3, ?4, 0, 0, 0, ?5, ?6, ?7, 0, ?8, ?8)
            "#,
            params![
                id,
                title,
                content,
                folder_id,
                word_count,
                char_count,
                accent_color,
                now
            ],
        )?;
        tx.commit()?;
    }

    // Track writing activity for streaks / heatmap; never fail note creation.
    {
        let conn2 = pool.get()?;
        if let Err(error) = record_activity(
            &conn2,
            RecordActivityOptions {
                words_delta: word_count,
                note_created: true,
            },
        ) {
            eprintln!("Error recording activity: {error}");
        }
    }

    load_note_by_id(&conn, &id)?.ok_or_else(|| AppError::msg("Failed to load created note"))
}

pub fn get_note_impl(pool: &DbPool, id: &str) -> AppResult<Option<NoteDto>> {
    let conn = pool.get()?;
    load_note_by_id(&conn, id)
}

fn bool_from_patch(obj: &serde_json::Map<String, JsonValue>, key: &str) -> Option<bool> {
    match obj.get(key) {
        Some(JsonValue::Bool(b)) => Some(*b),
        Some(JsonValue::Number(n)) => Some(n.as_i64().unwrap_or(0) != 0),
        _ => None,
    }
}

fn nullable_string_from_patch(
    obj: &serde_json::Map<String, JsonValue>,
    key: &str,
) -> Option<Option<String>> {
    if !obj.contains_key(key) {
        return None;
    }
    match obj.get(key) {
        Some(JsonValue::Null) => Some(None),
        Some(JsonValue::String(s)) => Some(Some(s.clone())),
        _ => None,
    }
}

fn parse_tags_from_patch(value: &JsonValue) -> Vec<String> {
    let Some(items) = value.as_array() else {
        return Vec::new();
    };
    let mut tags = Vec::new();
    for item in items {
        if let Some(s) = item.as_str() {
            tags.push(s.to_string());
        } else if let Some(obj) = item.as_object() {
            if let Some(s) = obj.get("id").and_then(|v| v.as_str()) {
                tags.push(s.to_string());
            } else if let Some(s) = obj.get("tagId").and_then(|v| v.as_str()) {
                tags.push(s.to_string());
            } else if let Some(s) = obj
                .get("tag")
                .and_then(|v| v.as_object())
                .and_then(|t| t.get("id"))
                .and_then(|v| v.as_str())
            {
                tags.push(s.to_string());
            }
        }
    }
    tags
}

pub fn update_note(pool: &DbPool, id: &str, patch: &JsonValue) -> AppResult<NoteDto> {
    let obj = patch
        .as_object()
        .ok_or_else(|| AppError::msg("Invalid note patch"))?;

    let title = obj.get("title").and_then(|v| v.as_str()).map(String::from);
    let content = obj
        .get("content")
        .and_then(|v| v.as_str())
        .map(String::from);
    let folder_id =
        nullable_string_from_patch(obj, "folderId").map(|opt| opt.filter(|s| !s.is_empty()));
    let accent_color =
        nullable_string_from_patch(obj, "accentColor").map(|opt| opt.filter(|s| !s.is_empty()));
    let is_favorite = bool_from_patch(obj, "isFavorite");
    let is_pinned = bool_from_patch(obj, "isPinned");
    let is_trashed = bool_from_patch(obj, "isTrashed");
    let tags = if obj.contains_key("tags") {
        Some(
            obj.get("tags")
                .map(parse_tags_from_patch)
                .unwrap_or_default(),
        )
    } else {
        None
    };

    let mut conn = pool.get()?;
    let tx = conn.transaction()?;
    let now = now_ms();

    let previous = tx
        .query_row(
            r#"
            SELECT "title", "content", "folderId", "isFavorite", "isPinned", "isTrashed",
                   "wordCount", "charCount", "accentColor"
            FROM "Note" WHERE "id" = ?1
            "#,
            params![id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, i64>(3)? != 0,
                    row.get::<_, i64>(4)? != 0,
                    row.get::<_, i64>(5)? != 0,
                    row.get::<_, i64>(6)?,
                    row.get::<_, i64>(7)?,
                    row.get::<_, Option<String>>(8)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::msg("Note not found"))?;

    let content_changed = match &content {
        Some(new_content) => new_content != &previous.1,
        None => false,
    };

    // Version history: snapshot PREVIOUS content before it is overwritten,
    // rate-limited to once per 5 minutes. Snapshot failure never blocks save.
    if content_changed {
        if let Err(error) = auto_snapshot_if_due(&tx, id, now) {
            eprintln!("Auto snapshot failed: {error}");
        }
    }

    let final_title = title.unwrap_or(previous.0);
    let final_content = content.clone().unwrap_or_else(|| previous.1.clone());
    let final_folder_id = match folder_id {
        Some(value) => value,
        None => previous.2,
    };
    let final_favorite = is_favorite.unwrap_or(previous.3);
    let final_pinned = is_pinned.unwrap_or(previous.4);
    let final_trashed = is_trashed.unwrap_or(previous.5);
    let final_word_count = match &content {
        Some(c) => count_words(c),
        None => previous.6,
    };
    let final_char_count = match &content {
        Some(c) => char_count(c),
        None => previous.7,
    };
    let final_accent_color = match accent_color {
        Some(value) => value,
        None => previous.8,
    };

    tx.execute(
        r#"
        UPDATE "Note"
        SET "title" = ?1, "content" = ?2, "folderId" = ?3, "isFavorite" = ?4,
            "isPinned" = ?5, "isTrashed" = ?6, "wordCount" = ?7, "charCount" = ?8,
            "accentColor" = ?9, "updatedAt" = ?10
        WHERE "id" = ?11
        "#,
        params![
            final_title,
            final_content,
            final_folder_id,
            if final_favorite { 1 } else { 0 },
            if final_pinned { 1 } else { 0 },
            if final_trashed { 1 } else { 0 },
            final_word_count,
            final_char_count,
            final_accent_color,
            now,
            id
        ],
    )?;

    if let Some(tag_ids) = tags {
        tx.execute(r#"DELETE FROM "NoteTag" WHERE "noteId" = ?1"#, params![id])?;
        for tag_id in tag_ids {
            tx.execute(
                r#"INSERT INTO "NoteTag" ("noteId", "tagId") VALUES (?1, ?2)"#,
                params![id, tag_id],
            )?;
        }
    }

    // Track writing activity only when content actually changed.
    if content_changed {
        let delta = count_words(&final_content) - count_words(&previous.1);
        if let Err(error) = record_activity(
            &tx,
            RecordActivityOptions {
                words_delta: delta,
                note_created: false,
            },
        ) {
            eprintln!("Error recording activity: {error}");
        }
    }
    let _ = previous.0;

    tx.commit()?;

    load_note_by_id(&conn, id)?.ok_or_else(|| AppError::msg("Note not found"))
}

/// Hard delete (matches the web DELETE route). Soft trash is done via
/// `update_note` with `{ isTrashed: true }`.
pub fn delete_note_impl(pool: &DbPool, id: &str) -> AppResult<()> {
    let conn = pool.get()?;
    let changed = conn.execute(r#"DELETE FROM "Note" WHERE "id" = ?1"#, params![id])?;
    if changed == 0 {
        return Err(AppError::msg("Note not found"));
    }
    Ok(())
}

pub fn restore_note_impl(pool: &DbPool, id: &str) -> AppResult<NoteDto> {
    let conn = pool.get()?;
    let changed = conn.execute(
        r#"UPDATE "Note" SET "isTrashed" = 0, "updatedAt" = ?1 WHERE "id" = ?2"#,
        params![now_ms(), id],
    )?;
    if changed == 0 {
        return Err(AppError::msg("Note not found"));
    }
    load_note_by_id(&conn, id)?.ok_or_else(|| AppError::msg("Note not found"))
}

pub fn bulk_delete_notes_impl(pool: &DbPool, ids: &[String], permanent: bool) -> AppResult<i64> {
    if ids.is_empty() {
        return Ok(0);
    }
    let conn = pool.get()?;
    let placeholders = std::iter::repeat("?")
        .take(ids.len())
        .collect::<Vec<_>>()
        .join(",");
    let count = if permanent {
        let sql = format!(r#"DELETE FROM "Note" WHERE "id" IN ({placeholders})"#);
        conn.execute(&sql, params_from_iter(ids.iter()))? as i64
    } else {
        let now = now_ms();
        let sql = format!(
            r#"UPDATE "Note" SET "isTrashed" = 1, "updatedAt" = ? WHERE "id" IN ({placeholders})"#
        );
        let mut values: Vec<Value> = Vec::with_capacity(ids.len() + 1);
        values.push(Value::Integer(now));
        values.extend(ids.iter().map(|s| Value::Text(s.clone())));
        conn.execute(&sql, params_from_iter(values.iter()))? as i64
    };
    Ok(count)
}

pub fn reorder_notes_impl(pool: &DbPool, ids: &[String]) -> AppResult<()> {
    let mut conn = pool.get()?;
    let tx = conn.transaction()?;
    for (index, id) in ids.iter().enumerate() {
        let changed = tx.execute(
            r#"UPDATE "Note" SET "sortOrder" = ?1, "updatedAt" = ?2 WHERE "id" = ?3"#,
            params![index as i64, now_ms(), id],
        )?;
        if changed == 0 {
            return Err(AppError::msg("Note not found"));
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn list_note_tags(pool: &DbPool, note_id: &str) -> AppResult<Vec<TagDto>> {
    let conn = pool.get()?;
    let mut stmt = conn.prepare(
        r#"
        SELECT t."id", t."name", t."color", t."createdAt"
        FROM "NoteTag" nt
        JOIN "Tag" t ON t."id" = nt."tagId"
        WHERE nt."noteId" = ?1
        "#,
    )?;
    let tags = stmt
        .query_map(params![note_id], row_to_tag_core)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(tags)
}

pub fn add_note_tag_impl(pool: &DbPool, note_id: &str, tag_id: &str) -> AppResult<()> {
    let conn = pool.get()?;
    conn.execute(
        r#"INSERT INTO "NoteTag" ("noteId", "tagId") VALUES (?1, ?2)"#,
        params![note_id, tag_id],
    )?;
    Ok(())
}

pub fn remove_note_tag_impl(pool: &DbPool, note_id: &str, tag_id: &str) -> AppResult<()> {
    let conn = pool.get()?;
    conn.execute(
        r#"DELETE FROM "NoteTag" WHERE "noteId" = ?1 AND "tagId" = ?2"#,
        params![note_id, tag_id],
    )?;
    Ok(())
}

pub fn search_notes_impl(pool: &DbPool, query: &str) -> AppResult<SearchResponseDto> {
    crate::search::search_notes_impl(pool, query)
}

// ── Tauri commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn notes_list(
    state: State<'_, AppState>,
    filter: Option<NotesFilter>,
) -> Result<Vec<NoteDto>, String> {
    let pool = state.pool.clone();
    let filter = filter.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || list_notes(&pool, &filter))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn notes_create(
    state: State<'_, AppState>,
    data: Option<CreateNoteInput>,
) -> Result<NoteDto, String> {
    let pool = state.pool.clone();
    let data = data.unwrap_or_default();
    let result = tauri::async_runtime::spawn_blocking(move || create_note(&pool, &data))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    state.invalidate_graph();
    Ok(result)
}

#[tauri::command]
pub async fn notes_get(state: State<'_, AppState>, id: String) -> Result<Option<NoteDto>, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || get_note_impl(&pool, &id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn notes_update(
    state: State<'_, AppState>,
    id: String,
    patch: JsonValue,
) -> Result<NoteDto, String> {
    let pool = state.pool.clone();
    let result = tauri::async_runtime::spawn_blocking(move || update_note(&pool, &id, &patch))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    state.invalidate_graph();
    Ok(result)
}

#[tauri::command]
pub async fn notes_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || delete_note_impl(&pool, &id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    state.invalidate_graph();
    Ok(())
}

#[tauri::command]
pub async fn notes_restore(state: State<'_, AppState>, id: String) -> Result<NoteDto, String> {
    let pool = state.pool.clone();
    let result = tauri::async_runtime::spawn_blocking(move || restore_note_impl(&pool, &id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    state.invalidate_graph();
    Ok(result)
}

#[tauri::command]
pub async fn notes_bulk_delete(
    state: State<'_, AppState>,
    ids: Vec<String>,
    permanent: Option<bool>,
) -> Result<i64, String> {
    let pool = state.pool.clone();
    let permanent = permanent.unwrap_or(true);
    let count = tauri::async_runtime::spawn_blocking(move || {
        bulk_delete_notes_impl(&pool, &ids, permanent)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    state.invalidate_graph();
    Ok(count)
}

#[tauri::command]
pub async fn notes_reorder(state: State<'_, AppState>, ids: Vec<String>) -> Result<(), String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || reorder_notes_impl(&pool, &ids))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    state.invalidate_graph();
    Ok(())
}

#[tauri::command]
pub async fn note_tags_list(
    state: State<'_, AppState>,
    note_id: String,
) -> Result<Vec<TagDto>, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || list_note_tags(&pool, &note_id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn note_tags_add(
    state: State<'_, AppState>,
    note_id: String,
    tag_id: String,
) -> Result<(), String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || add_note_tag_impl(&pool, &note_id, &tag_id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn note_tags_remove(
    state: State<'_, AppState>,
    note_id: String,
    tag_id: String,
) -> Result<(), String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || remove_note_tag_impl(&pool, &note_id, &tag_id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn search_notes(
    state: State<'_, AppState>,
    query: String,
) -> Result<SearchResponseDto, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || search_notes_impl(&pool, &query))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
