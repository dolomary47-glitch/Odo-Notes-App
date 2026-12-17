//! Database bootstrap: WAL pool, automatic backups, additive migrations.
//!
//! The canonical tables (`"Note"`, `"Folder"`, …) are shared with the existing
//! Prisma database. Every migration is additive and idempotent; a full copy
//! of the database is made beside it before any pending migration runs.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use chrono::Utc;
use r2d2_sqlite::SqliteConnectionManager;
use rusqlite::{params, Connection};

use crate::activity::{date_key, record_activity_on, RecordActivityOptions};
use crate::error::{AppError, AppResult};
use crate::ids::new_id;
use crate::models::{char_count, count_words};
use crate::schema::{CORE_SCHEMA_SQL, FTS5_SQL, MEDIA_FILE_TABLE_SQL};

pub type DbPool = r2d2::Pool<SqliteConnectionManager>;

pub const PRAGMAS: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
"#;

pub const POOL_SIZE: u32 = 8;

pub const WELCOME_NOTE_TITLE: &str = "Welcome to Odo Notes";
pub const WELCOME_NOTE_CONTENT: &str = r#"A quiet space for thoughts to connect.

Odo keeps your meeting notes, daily reflections, project ideas, and useful references together — so you can return to what matters without getting in your way.

## 01 — Start with a note

Write down an idea, capture a thought, or create a note for something you're working on.

## 02 — Find your structure

Use folders for broad areas of your life and tags to connect notes across different topics.

## 03 — Keep useful things close

Favorite important notes and use search to find everything else.

## 04 — See the connections

Explore Knowledge Graph to discover how your notes relate to one another.

## 05 — Make it yours

Start with a template and adapt it to your own way of thinking.

---

> ## Just write.
>
> Your ideas don't need a system before they can begin.
"#;

struct Migration {
    name: &'static str,
    sql: Option<&'static str>,
}

const MIGRATIONS: &[Migration] = &[
    Migration {
        name: "0001_core_schema",
        sql: Some(CORE_SCHEMA_SQL),
    },
    Migration {
        name: "0002_media_file_table",
        sql: Some(MEDIA_FILE_TABLE_SQL),
    },
    Migration {
        name: "0003_fts5",
        sql: Some(FTS5_SQL),
    },
    Migration {
        name: "0004_legacy_media_export",
        sql: None,
    },
    Migration {
        name: "0005_media_url_rewrite",
        sql: None,
    },
    Migration {
        name: "0006_welcome_seed",
        sql: None,
    },
];

#[derive(Debug, Clone, Default)]
pub struct InitOptions {
    /// Seed the welcome note when the Note table is empty.
    pub seed_welcome: bool,
    /// Injectable clock for deterministic tests.
    pub now_ms: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct InitReport {
    pub applied: Vec<String>,
    pub backup_path: Option<PathBuf>,
}

/// Open a connection pool with the required pragmas applied per connection.
pub fn open_pool(db_path: &Path) -> AppResult<DbPool> {
    let manager = SqliteConnectionManager::file(db_path).with_init(|conn| {
        conn.execute_batch(PRAGMAS)?;
        Ok(())
    });
    let pool = r2d2::Pool::builder()
        .max_size(POOL_SIZE)
        .build(manager)
        .map_err(|error| AppError::msg(format!("Failed to open database pool: {error}")))?;
    Ok(pool)
}

fn has_table(conn: &Connection, name: &str) -> AppResult<bool> {
    let count: i64 = conn.query_row(
        r#"SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1"#,
        params![name],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

fn applied_migrations(conn: &Connection) -> AppResult<HashSet<String>> {
    if !has_table(conn, "_migration")? {
        return Ok(HashSet::new());
    }
    let mut stmt = conn.prepare(r#"SELECT "name" FROM "_migration""#)?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut applied = HashSet::new();
    for row in rows {
        applied.insert(row?);
    }
    Ok(applied)
}

fn pending_migrations(conn: &Connection) -> AppResult<Vec<&'static str>> {
    let applied = applied_migrations(conn)?;
    Ok(MIGRATIONS
        .iter()
        .filter(|m| !applied.contains(m.name))
        .map(|m| m.name)
        .collect())
}

/// Copy the (closed/checkpointed) database file beside itself with a
/// timestamped `odo-notes.backup-{timestamp}.db` name.
fn create_backup(db_path: &Path) -> AppResult<PathBuf> {
    let parent = db_path.parent().unwrap_or_else(|| Path::new("."));
    let stamp = Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let mut backup = parent.join(format!("odo-notes.backup-{stamp}.db"));
    let mut suffix = 1;
    while backup.exists() {
        backup = parent.join(format!("odo-notes.backup-{stamp}-{suffix}.db"));
        suffix += 1;
    }
    std::fs::copy(db_path, &backup).map_err(|error| {
        AppError::msg(format!(
            "Failed to back up database {} before migration: {error}",
            db_path.display()
        ))
    })?;
    Ok(backup)
}

/// Export legacy `Media` BLOB rows to files under `media_dir` and register
/// them in `MediaFile`. Idempotent: existing rows/files are left alone.
fn export_legacy_media(conn: &Connection, media_dir: &Path) -> AppResult<usize> {
    std::fs::create_dir_all(media_dir)?;
    let mut stmt = conn.prepare(
        r#"SELECT "id", "filename", "mimeType", "size", "data", "createdAt" FROM "Media""#,
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Vec<u8>>(4)?,
                crate::models::ts_col(row, 5)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut exported = 0usize;
    for (id, filename, mime_type, size, data, created_at) in rows {
        let ext = crate::commands::media::extension_for_mime(&mime_type, &filename);
        let rel_path = format!("{id}.{ext}");
        let full_path = media_dir.join(&rel_path);

        let already: Option<String> = conn
            .query_row(
                r#"SELECT "path" FROM "MediaFile" WHERE "id" = ?1"#,
                params![id],
                |row| row.get(0),
            )
            .ok();
        if already.is_none() {
            if !full_path.exists() {
                std::fs::write(&full_path, &data)?;
            }
            let actual_size = std::fs::metadata(&full_path)
                .map(|m| m.len() as i64)
                .unwrap_or(size);
            conn.execute(
                r#"
                INSERT OR IGNORE INTO "MediaFile"
                    ("id", "filename", "mimeType", "size", "path", "createdAt")
                VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                "#,
                params![id, filename, mime_type, actual_size, rel_path, created_at],
            )?;
            exported += 1;
        } else if !full_path.exists() {
            // Row exists but the file was removed: restore it from the legacy BLOB.
            std::fs::write(&full_path, &data)?;
        }
    }
    Ok(exported)
}

/// Rewrite legacy `/api/media/` references in notes and versions to the
/// `odo-media://` custom protocol. Idempotent once the needle is gone.
pub fn rewrite_legacy_media_urls(conn: &Connection) -> AppResult<usize> {
    let mut changed = 0usize;
    changed += conn.execute(
        r#"UPDATE "Note" SET "content" = replace("content", '/api/media/', 'odo-media://') WHERE instr("content", '/api/media/') > 0"#,
        [],
    )?;
    if has_table(conn, "NoteVersion")? {
        changed += conn.execute(
            r#"UPDATE "NoteVersion" SET "content" = replace("content", '/api/media/', 'odo-media://') WHERE instr("content", '/api/media/') > 0"#,
            [],
        )?;
    }
    Ok(changed)
}

/// Seed the welcome note only when the collection is empty.
pub fn seed_welcome_if_empty(conn: &Connection, now: i64) -> AppResult<bool> {
    let count: i64 = conn.query_row(r#"SELECT COUNT(*) FROM "Note""#, [], |row| row.get(0))?;
    if count > 0 {
        return Ok(false);
    }
    let id = new_id();
    let word_count = count_words(WELCOME_NOTE_CONTENT);
    let char_count = char_count(WELCOME_NOTE_CONTENT);
    conn.execute(
        r#"
        INSERT INTO "Note"
            ("id", "title", "content", "folderId", "isFavorite", "isPinned", "isTrashed",
             "wordCount", "charCount", "accentColor", "sortOrder", "createdAt", "updatedAt")
        VALUES (?1, ?2, ?3, NULL, 0, 0, 0, ?4, ?5, NULL, 0, ?6, ?6)
        "#,
        params![
            id,
            WELCOME_NOTE_TITLE,
            WELCOME_NOTE_CONTENT,
            word_count,
            char_count,
            now
        ],
    )?;

    // Match the web app, where the welcome note is created through the notes
    // endpoint and therefore contributes to DailyActivity.
    let today = date_key(chrono::Local::now().date_naive());
    let _ = record_activity_on(
        conn,
        &today,
        RecordActivityOptions {
            words_delta: word_count,
            note_created: true,
        },
        now,
    );
    Ok(true)
}

fn apply_migration(
    conn: &Connection,
    migration: &Migration,
    media_dir: &Path,
    seed_welcome: bool,
    now: i64,
) -> AppResult<()> {
    match migration.name {
        "0003_fts5" => {
            conn.execute_batch(FTS5_SQL)?;
            // External-content index starts empty; rebuild from canonical Note rows.
            conn.execute_batch(r#"INSERT INTO notes_fts(notes_fts) VALUES('rebuild');"#)?;
        }
        "0004_legacy_media_export" => {
            export_legacy_media(conn, media_dir)?;
        }
        "0005_media_url_rewrite" => {
            rewrite_legacy_media_urls(conn)?;
        }
        "0006_welcome_seed" => {
            if seed_welcome {
                seed_welcome_if_empty(conn, now)?;
            }
        }
        _ => {
            if let Some(sql) = migration.sql {
                conn.execute_batch(sql)?;
            }
        }
    }
    conn.execute(
        r#"INSERT INTO "_migration" ("id", "name", "appliedAt") VALUES (?1, ?2, ?3)"#,
        params![new_id(), migration.name, now],
    )?;
    Ok(())
}

/// Open (or create) the canonical database, back it up if migrations are
/// pending, and apply every pending additive migration.
pub fn initialize(db_path: &Path, media_dir: &Path, opts: InitOptions) -> AppResult<InitReport> {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::create_dir_all(media_dir)?;

    let existed_nonempty = db_path
        .metadata()
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);

    let mut pending: Vec<&'static str> = Vec::new();
    let mut backup_path: Option<PathBuf> = None;

    if existed_nonempty {
        // Merge any WAL frames into the main file before deciding whether a
        // backup is needed and copying it.
        {
            let conn = Connection::open(db_path)?;
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            pending = pending_migrations(&conn)?;
        }
        if !pending.is_empty() {
            backup_path = Some(create_backup(db_path)?);
        }
    }

    let pool = open_pool(db_path)?;
    let now = opts.now_ms.unwrap_or_else(crate::models::now_ms);

    if pending.is_empty() && !existed_nonempty {
        // Fresh database: all migrations are pending.
        pending = MIGRATIONS.iter().map(|m| m.name).collect();
    }

    let mut applied = Vec::new();
    for name in pending {
        let migration = MIGRATIONS
            .iter()
            .find(|m| m.name == name)
            .ok_or_else(|| AppError::msg(format!("Unknown migration {name}")))?;
        let mut conn = pool.get()?;
        let tx = conn.transaction()?;
        apply_migration(&tx, migration, media_dir, opts.seed_welcome, now)?;
        tx.commit()?;
        applied.push(name.to_string());
    }

    Ok(InitReport {
        applied,
        backup_path,
    })
}
