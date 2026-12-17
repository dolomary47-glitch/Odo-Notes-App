use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use tauri::State;

use crate::commands::notes::row_to_tag_core;
use crate::db::DbPool;
use crate::error::{AppError, AppResult};
use crate::ids::new_id;
use crate::models::{now_ms, TagCount, TagCreateInput, TagDto, TagUpdateInput};
use crate::state::AppState;

fn tag_counts(conn: &Connection) -> AppResult<HashMap<String, i64>> {
    let mut counts = HashMap::new();
    let mut stmt = conn.prepare(r#"SELECT "tagId", COUNT(*) FROM "NoteTag" GROUP BY "tagId""#)?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    for row in rows {
        let (id, count) = row?;
        counts.insert(id, count);
    }
    Ok(counts)
}

fn load_tag(conn: &Connection, id: &str) -> AppResult<Option<TagDto>> {
    let mut tag = conn
        .query_row(
            r#"SELECT "id", "name", "color", "createdAt" FROM "Tag" WHERE "id" = ?1"#,
            params![id],
            row_to_tag_core,
        )
        .optional()?;
    if let Some(t) = tag.as_mut() {
        let notes: i64 = conn.query_row(
            r#"SELECT COUNT(*) FROM "NoteTag" WHERE "tagId" = ?1"#,
            params![id],
            |row| row.get(0),
        )?;
        t.count = Some(TagCount { notes });
    }
    Ok(tag)
}

pub fn list_tags(pool: &DbPool) -> AppResult<Vec<TagDto>> {
    let conn = pool.get()?;
    let mut tags = {
        let mut stmt = conn.prepare(
            r#"SELECT "id", "name", "color", "createdAt" FROM "Tag" ORDER BY "createdAt" DESC"#,
        )?;
        let rows = stmt.query_map([], row_to_tag_core)?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let counts = tag_counts(&conn)?;
    for tag in tags.iter_mut() {
        tag.count = Some(TagCount {
            notes: counts.get(&tag.id).copied().unwrap_or(0),
        });
    }
    Ok(tags)
}

pub fn create_tag(pool: &DbPool, data: &TagCreateInput) -> AppResult<TagDto> {
    let conn = pool.get()?;
    let id = new_id();
    let now = now_ms();
    let color = data
        .color
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "#22C55E".to_string());
    conn.execute(
        r#"INSERT INTO "Tag" ("id", "name", "color", "createdAt") VALUES (?1, ?2, ?3, ?4)"#,
        params![id, data.name, color, now],
    )?;
    load_tag(&conn, &id)?.ok_or_else(|| AppError::msg("Failed to load created tag"))
}

pub fn update_tag(pool: &DbPool, id: &str, data: &TagUpdateInput) -> AppResult<TagDto> {
    let conn = pool.get()?;
    let current = conn
        .query_row(
            r#"SELECT "name", "color" FROM "Tag" WHERE "id" = ?1"#,
            params![id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
        .ok_or_else(|| AppError::msg("Tag not found"))?;
    let name = data.name.clone().unwrap_or(current.0);
    let color = data.color.clone().unwrap_or(current.1);
    conn.execute(
        r#"UPDATE "Tag" SET "name" = ?1, "color" = ?2 WHERE "id" = ?3"#,
        params![name, color, id],
    )?;
    load_tag(&conn, id)?.ok_or_else(|| AppError::msg("Tag not found"))
}

pub fn delete_tag_impl(pool: &DbPool, id: &str) -> AppResult<()> {
    let conn = pool.get()?;
    let changed = conn.execute(r#"DELETE FROM "Tag" WHERE "id" = ?1"#, params![id])?;
    if changed == 0 {
        return Err(AppError::msg("Tag not found"));
    }
    Ok(())
}

// ── Tauri commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn tags_list(state: State<'_, AppState>) -> Result<Vec<TagDto>, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || list_tags(&pool))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn tags_create(
    state: State<'_, AppState>,
    data: TagCreateInput,
) -> Result<TagDto, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || create_tag(&pool, &data))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn tags_update(
    state: State<'_, AppState>,
    id: String,
    data: TagUpdateInput,
) -> Result<TagDto, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || update_tag(&pool, &id, &data))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn tags_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || delete_tag_impl(&pool, &id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
