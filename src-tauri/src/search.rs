use rusqlite::{params, Connection};

use crate::commands::notes::{escape_like, hydrate_notes, row_to_note_core, NOTE_COLS};
use crate::db::DbPool;
use crate::error::AppResult;
use crate::models::{NoteDto, SearchResponseDto};

/// Turn free-form user input into a safe FTS5 MATCH expression: each
/// alphanumeric token is double-quoted (so FTS operators/punctuation in user
/// input are inert) and marked as a prefix match. Tokens are implicitly ANDed.
pub fn sanitize_fts_query(raw: &str) -> Option<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in raw.chars() {
        if ch.is_alphanumeric() {
            current.push(ch);
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    if tokens.is_empty() {
        return None;
    }
    let expr = tokens
        .iter()
        .map(|token| format!("\"{}\"*", token.replace('"', "")))
        .collect::<Vec<_>>()
        .join(" ");
    Some(expr)
}

pub fn fts_available(conn: &Connection) -> bool {
    conn.query_row(
        r#"SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'"#,
        [],
        |row| row.get::<_, i64>(0),
    )
    .map(|count| count > 0)
    .unwrap_or(false)
}

fn search_like(conn: &Connection, query: &str) -> AppResult<Vec<NoteDto>> {
    let pattern = format!("%{}%", escape_like(query));
    let mut stmt = conn.prepare(&format!(
        r#"
        SELECT {NOTE_COLS} FROM "Note"
        WHERE ("title" LIKE ?1 ESCAPE '\' OR "content" LIKE ?1 ESCAPE '\')
        ORDER BY "updatedAt" DESC
        "#
    ))?;
    let mut notes = stmt
        .query_map(params![pattern], row_to_note_core)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    hydrate_notes(conn, &mut notes)?;
    Ok(notes)
}

/// `NOTE_COLS` qualified with the `"Note".` table prefix so a join against
/// `notes_fts` (which also has `title`/`content` columns) is unambiguous.
fn qualified_note_cols() -> String {
    NOTE_COLS
        .split(',')
        .map(|column| format!("\"Note\".{}", column.trim()))
        .collect::<Vec<_>>()
        .join(", ")
}

fn search_fts(conn: &Connection, fts_expr: &str) -> AppResult<Vec<NoteDto>> {
    let cols = qualified_note_cols();
    let mut stmt = conn.prepare(&format!(
        r#"
        SELECT {cols} FROM "Note"
        JOIN notes_fts ON notes_fts.rowid = "Note".rowid
        WHERE notes_fts MATCH ?1
        ORDER BY bm25(notes_fts)
        "#
    ))?;
    let mut notes = stmt
        .query_map(params![fts_expr], row_to_note_core)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    hydrate_notes(conn, &mut notes)?;
    Ok(notes)
}

/// Search notes by title/content. Uses FTS5 when compiled in and available,
/// falling back to a substring LIKE scan with identical result shape.
pub fn search_notes_impl(pool: &DbPool, query: &str) -> AppResult<SearchResponseDto> {
    let conn = pool.get()?;
    let query = query.trim();
    let available = fts_available(&conn);
    let fallback_mode = if available { "fts5" } else { "like" };

    if query.is_empty() {
        return Ok(SearchResponseDto {
            notes: Vec::new(),
            mode: fallback_mode.to_string(),
        });
    }

    if available {
        if let Some(expr) = sanitize_fts_query(query) {
            match search_fts(&conn, &expr) {
                Ok(notes) => {
                    return Ok(SearchResponseDto {
                        notes,
                        mode: "fts5".to_string(),
                    })
                }
                Err(error) => {
                    eprintln!("FTS5 search failed, falling back to LIKE: {error}");
                }
            }
        }
    }

    let notes = search_like(&conn, query)?;
    Ok(SearchResponseDto {
        notes,
        mode: "like".to_string(),
    })
}
