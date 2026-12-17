use rusqlite::{params, Connection, OptionalExtension};
use tauri::State;

use crate::activity::{record_activity, RecordActivityOptions};
use crate::commands::notes::load_note_by_id;
use crate::db::DbPool;
use crate::error::{AppError, AppResult};
use crate::ids::new_id;
use crate::models::{
    count_words, ms_to_iso, now_ms, ts_col, NoteDto, NoteVersionFullDto, NoteVersionMetaDto,
};
use crate::state::AppState;

/// Maximum stored snapshots per note (oldest pruned beyond this).
pub const MAX_VERSIONS_PER_NOTE: i64 = 50;

/// Minimum interval between automatic snapshots (5 minutes).
pub const MIN_AUTO_VERSION_INTERVAL_MS: i64 = 5 * 60 * 1000;

pub fn prune_versions(conn: &Connection, note_id: &str) -> AppResult<()> {
    conn.execute(
        r#"
        DELETE FROM "NoteVersion"
        WHERE "noteId" = ?1
          AND "id" NOT IN (
              SELECT "id" FROM "NoteVersion"
              WHERE "noteId" = ?1
              ORDER BY "createdAt" DESC, rowid DESC
              LIMIT ?2
          )
        "#,
        params![note_id, MAX_VERSIONS_PER_NOTE],
    )?;
    Ok(())
}

/// Snapshot the note's current state into `NoteVersion` (and prune to cap).
fn insert_snapshot(
    conn: &Connection,
    note_id: &str,
    source: &str,
    now: i64,
) -> AppResult<Option<NoteVersionFullDto>> {
    let row = conn
        .query_row(
            r#"SELECT "title", "content", "wordCount", "charCount" FROM "Note" WHERE "id" = ?1"#,
            params![note_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((title, content, word_count, char_count)) = row else {
        return Ok(None);
    };

    let id = new_id();
    conn.execute(
        r#"
        INSERT INTO "NoteVersion"
            ("id", "noteId", "title", "content", "wordCount", "charCount", "source", "createdAt")
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        "#,
        params![id, note_id, title, content, word_count, char_count, source, now],
    )?;
    prune_versions(conn, note_id)?;

    Ok(Some(NoteVersionFullDto {
        id,
        note_id: note_id.to_string(),
        title,
        content,
        word_count,
        char_count,
        source: source.to_string(),
        created_at: ms_to_iso(now),
    }))
}

/// Auto-snapshot gate: only snapshot when the note has no snapshot yet or at
/// least 5 minutes elapsed since the latest snapshot. Returns true if a
/// snapshot was written.
pub fn auto_snapshot_if_due(conn: &Connection, note_id: &str, now: i64) -> AppResult<bool> {
    let last: Option<i64> = conn
        .query_row(
            r#"SELECT "createdAt" FROM "NoteVersion" WHERE "noteId" = ?1 ORDER BY "createdAt" DESC, rowid DESC LIMIT 1"#,
            params![note_id],
            |row| ts_col(row, 0),
        )
        .optional()?;

    let due = match last {
        None => true,
        Some(last_at) => now - last_at >= MIN_AUTO_VERSION_INTERVAL_MS,
    };
    if !due {
        return Ok(false);
    }
    Ok(insert_snapshot(conn, note_id, "auto", now)?.is_some())
}

/// Create a manual snapshot of the note's current state.
pub fn create_manual_snapshot(
    conn: &Connection,
    note_id: &str,
    now: i64,
) -> AppResult<NoteVersionFullDto> {
    insert_snapshot(conn, note_id, "manual", now)?.ok_or_else(|| AppError::msg("Note not found"))
}

pub fn create_version_impl(pool: &DbPool, note_id: &str) -> AppResult<NoteVersionFullDto> {
    let mut conn = pool.get()?;
    let tx = conn.transaction()?;
    let version = create_manual_snapshot(&tx, note_id, now_ms())?;
    tx.commit()?;
    Ok(version)
}

pub fn list_versions(pool: &DbPool, note_id: &str) -> AppResult<Vec<NoteVersionMetaDto>> {
    let conn = pool.get()?;
    let mut stmt = conn.prepare(
        r#"
        SELECT "id", "title", "wordCount", "charCount", "source", "createdAt"
        FROM "NoteVersion"
        WHERE "noteId" = ?1
        ORDER BY "createdAt" DESC, rowid DESC
        "#,
    )?;
    let versions = stmt
        .query_map(params![note_id], |row| {
            Ok(NoteVersionMetaDto {
                id: row.get(0)?,
                title: row.get(1)?,
                word_count: row.get(2)?,
                char_count: row.get(3)?,
                source: row.get(4)?,
                created_at: ms_to_iso(ts_col(row, 5)?),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(versions)
}

fn row_to_full_version(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteVersionFullDto> {
    Ok(NoteVersionFullDto {
        id: row.get(0)?,
        note_id: row.get(1)?,
        title: row.get(2)?,
        content: row.get(3)?,
        word_count: row.get(4)?,
        char_count: row.get(5)?,
        source: row.get(6)?,
        created_at: ms_to_iso(ts_col(row, 7)?),
    })
}

pub fn get_version_impl(
    pool: &DbPool,
    note_id: &str,
    version_id: &str,
) -> AppResult<Option<NoteVersionFullDto>> {
    let conn = pool.get()?;
    let version = conn
        .query_row(
            r#"
            SELECT "id", "noteId", "title", "content", "wordCount", "charCount", "source", "createdAt"
            FROM "NoteVersion"
            WHERE "id" = ?1 AND "noteId" = ?2
            "#,
            params![version_id, note_id],
            row_to_full_version,
        )
        .optional()?;
    Ok(version)
}

pub fn delete_version_impl(pool: &DbPool, note_id: &str, version_id: &str) -> AppResult<()> {
    let conn = pool.get()?;
    conn.execute(
        r#"DELETE FROM "NoteVersion" WHERE "id" = ?1 AND "noteId" = ?2"#,
        params![version_id, note_id],
    )?;
    Ok(())
}

/// Restore a snapshot. The note's current state is snapshotted first so the
/// restore is always reversible, then the snapshot content is applied — all
/// inside one transaction.
pub fn restore_version_impl(
    pool: &DbPool,
    note_id: &str,
    version_id: &str,
) -> AppResult<NoteDto> {
    let mut conn = pool.get()?;
    let tx = conn.transaction()?;
    let now = now_ms();

    let version = tx
        .query_row(
            r#"
            SELECT "id", "noteId", "title", "content", "wordCount", "charCount", "source", "createdAt"
            FROM "NoteVersion"
            WHERE "id" = ?1 AND "noteId" = ?2
            "#,
            params![version_id, note_id],
            row_to_full_version,
        )
        .optional()?
        .ok_or_else(|| AppError::msg("Version not found"))?;

    let previous = tx
        .query_row(
            r#"SELECT "title", "content" FROM "Note" WHERE "id" = ?1"#,
            params![note_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
        .ok_or_else(|| AppError::msg("Note not found"))?;

    // Always snapshot the current state before overwriting it.
    insert_snapshot(&tx, note_id, "auto", now)?;

    tx.execute(
        r#"
        UPDATE "Note"
        SET "title" = ?1, "content" = ?2, "wordCount" = ?3, "charCount" = ?4, "updatedAt" = ?5
        WHERE "id" = ?6
        "#,
        params![
            version.title,
            version.content,
            version.word_count,
            version.char_count,
            now,
            note_id
        ],
    )?;

    if previous.1 != version.content {
        let delta = count_words(&version.content) - count_words(&previous.1);
        if let Err(error) = record_activity(
            &tx,
            RecordActivityOptions {
                words_delta: delta,
                note_created: false,
            },
        ) {
            eprintln!("Error recording activity on version restore: {error}");
        }
    }

    let _ = previous.0;
    tx.commit()?;

    let note = load_note_by_id(&conn, note_id)?
        .ok_or_else(|| AppError::msg("Note not found"))?;
    Ok(note)
}

// ── Tauri commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn versions_list(
    state: State<'_, AppState>,
    note_id: String,
) -> Result<Vec<NoteVersionMetaDto>, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || list_versions(&pool, &note_id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn versions_create(
    state: State<'_, AppState>,
    note_id: String,
) -> Result<NoteVersionFullDto, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || create_version_impl(&pool, &note_id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn versions_get(
    state: State<'_, AppState>,
    note_id: String,
    version_id: String,
) -> Result<Option<NoteVersionFullDto>, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || get_version_impl(&pool, &note_id, &version_id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn versions_delete(
    state: State<'_, AppState>,
    note_id: String,
    version_id: String,
) -> Result<(), String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || delete_version_impl(&pool, &note_id, &version_id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn versions_restore(
    state: State<'_, AppState>,
    note_id: String,
    version_id: String,
) -> Result<NoteDto, String> {
    let pool = state.pool.clone();
    let note = tauri::async_runtime::spawn_blocking(move || {
        restore_version_impl(&pool, &note_id, &version_id)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    state.invalidate_graph();
    Ok(note)
}
