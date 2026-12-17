use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use tauri::State;

use crate::commands::notes::{row_to_folder_core, FOLDER_COLS};
use crate::db::DbPool;
use crate::error::{AppError, AppResult};
use crate::ids::new_id;
use crate::models::{now_ms, FolderCount, FolderCreateInput, FolderDto, FolderUpdateInput};
use crate::state::AppState;

fn folder_counts(conn: &Connection) -> AppResult<(HashMap<String, i64>, HashMap<String, i64>)> {
    let mut notes: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            r#"SELECT "folderId", COUNT(*) FROM "Note" WHERE "folderId" IS NOT NULL GROUP BY "folderId""#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (id, count) = row?;
            notes.insert(id, count);
        }
    }
    let mut children: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            r#"SELECT "parentId", COUNT(*) FROM "Folder" WHERE "parentId" IS NOT NULL GROUP BY "parentId""#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (id, count) = row?;
            children.insert(id, count);
        }
    }
    Ok((notes, children))
}

fn load_folder(conn: &Connection, id: &str) -> AppResult<Option<FolderDto>> {
    let mut folder = conn
        .query_row(
            &format!(r#"SELECT {FOLDER_COLS} FROM "Folder" WHERE "id" = ?1"#),
            params![id],
            row_to_folder_core,
        )
        .optional()?;
    if let Some(f) = folder.as_mut() {
        let notes: i64 = conn.query_row(
            r#"SELECT COUNT(*) FROM "Note" WHERE "folderId" = ?1"#,
            params![id],
            |row| row.get(0),
        )?;
        let children: i64 = conn.query_row(
            r#"SELECT COUNT(*) FROM "Folder" WHERE "parentId" = ?1"#,
            params![id],
            |row| row.get(0),
        )?;
        f.count = Some(FolderCount { notes, children });
    }
    Ok(folder)
}

pub fn list_folders(pool: &DbPool) -> AppResult<Vec<FolderDto>> {
    let conn = pool.get()?;
    let mut folders = {
        let mut stmt = conn.prepare(&format!(
            r#"SELECT {FOLDER_COLS} FROM "Folder" ORDER BY "sortOrder" ASC"#
        ))?;
        let rows = stmt.query_map([], row_to_folder_core)?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let (notes, children) = folder_counts(&conn)?;
    for folder in folders.iter_mut() {
        folder.count = Some(FolderCount {
            notes: notes.get(&folder.id).copied().unwrap_or(0),
            children: children.get(&folder.id).copied().unwrap_or(0),
        });
    }
    Ok(folders)
}

pub fn create_folder(pool: &DbPool, data: &FolderCreateInput) -> AppResult<FolderDto> {
    let conn = pool.get()?;
    let id = new_id();
    let now = now_ms();
    let icon = data
        .icon
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "📁".to_string());
    let color = data
        .color
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "#1A1A1A".to_string());
    let parent_id = data.parent_id.clone().filter(|s| !s.is_empty());
    conn.execute(
        r#"
        INSERT INTO "Folder" ("id", "name", "icon", "color", "parentId", "sortOrder", "createdAt", "updatedAt")
        VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?6)
        "#,
        params![id, data.name, icon, color, parent_id, now],
    )?;
    load_folder(&conn, &id)?.ok_or_else(|| AppError::msg("Failed to load created folder"))
}

pub fn update_folder(pool: &DbPool, id: &str, data: &FolderUpdateInput) -> AppResult<FolderDto> {
    let conn = pool.get()?;
    let current = conn
        .query_row(
            r#"SELECT "name", "icon", "color" FROM "Folder" WHERE "id" = ?1"#,
            params![id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| AppError::msg("Folder not found"))?;
    let name = data.name.clone().unwrap_or(current.0);
    let icon = data.icon.clone().unwrap_or(current.1);
    let color = data.color.clone().unwrap_or(current.2);
    conn.execute(
        r#"UPDATE "Folder" SET "name" = ?1, "icon" = ?2, "color" = ?3, "updatedAt" = ?4 WHERE "id" = ?5"#,
        params![name, icon, color, now_ms(), id],
    )?;
    load_folder(&conn, id)?.ok_or_else(|| AppError::msg("Folder not found"))
}

pub fn delete_folder_impl(pool: &DbPool, id: &str) -> AppResult<()> {
    let conn = pool.get()?;
    let changed = conn.execute(r#"DELETE FROM "Folder" WHERE "id" = ?1"#, params![id])?;
    if changed == 0 {
        return Err(AppError::msg("Folder not found"));
    }
    Ok(())
}

// ── Tauri commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn folders_list(state: State<'_, AppState>) -> Result<Vec<FolderDto>, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || list_folders(&pool))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn folders_create(
    state: State<'_, AppState>,
    data: FolderCreateInput,
) -> Result<FolderDto, String> {
    let pool = state.pool.clone();
    let folder = tauri::async_runtime::spawn_blocking(move || create_folder(&pool, &data))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    state.invalidate_graph();
    Ok(folder)
}

#[tauri::command]
pub async fn folders_update(
    state: State<'_, AppState>,
    id: String,
    data: FolderUpdateInput,
) -> Result<FolderDto, String> {
    let pool = state.pool.clone();
    let folder = tauri::async_runtime::spawn_blocking(move || update_folder(&pool, &id, &data))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    state.invalidate_graph();
    Ok(folder)
}

#[tauri::command]
pub async fn folders_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || delete_folder_impl(&pool, &id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    state.invalidate_graph();
    Ok(())
}
