use chrono::{Duration, Local, NaiveDate};
use rusqlite::{params, Connection};

use crate::error::AppResult;
use crate::ids::new_id;
use crate::models::{now_ms, ActivityDayDto, ActivityResponseDto};

/// Format a date as a `YYYY-MM-DD` key (mirrors `dateKey` in the web app,
/// which uses local timezone).
pub fn date_key(date: NaiveDate) -> String {
    date.format("%Y-%m-%d").to_string()
}

#[derive(Debug, Clone, Copy, Default)]
pub struct RecordActivityOptions {
    /// Net word-count delta for today (negative deltas are clamped to 0).
    pub words_delta: i64,
    /// Whether this action created a new note.
    pub note_created: bool,
}

/// Upsert today's DailyActivity row using the local date.
pub fn record_activity(conn: &Connection, opts: RecordActivityOptions) -> AppResult<()> {
    let date = date_key(Local::now().date_naive());
    record_activity_on(conn, &date, opts, now_ms())
}

/// Testable/injectable-clock variant of `record_activity`.
pub fn record_activity_on(
    conn: &Connection,
    date: &str,
    opts: RecordActivityOptions,
    now: i64,
) -> AppResult<()> {
    let words = opts.words_delta.max(0);
    let notes = if opts.note_created { 1 } else { 0 };
    conn.execute(
        r#"
        INSERT INTO "DailyActivity"
            ("id", "date", "wordsWritten", "notesCreated", "edits", "createdAt", "updatedAt")
        VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5)
        ON CONFLICT("date") DO UPDATE SET
            "wordsWritten" = "DailyActivity"."wordsWritten" + excluded."wordsWritten",
            "notesCreated" = "DailyActivity"."notesCreated" + excluded."notesCreated",
            "edits" = "DailyActivity"."edits" + 1,
            "updatedAt" = excluded."updatedAt"
        "#,
        params![new_id(), date, words, notes, now],
    )?;
    Ok(())
}

pub fn load_activity(conn: &Connection, today: NaiveDate) -> AppResult<ActivityResponseDto> {
    let start = today - Duration::days(364);
    let start_key = date_key(start);
    let mut stmt = conn.prepare(
        r#"
        SELECT "date", "wordsWritten", "notesCreated", "edits"
        FROM "DailyActivity"
        WHERE "date" >= ?1
        ORDER BY "date" ASC
        "#,
    )?;
    let rows = stmt
        .query_map(params![start_key], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(build_activity(today, &rows))
}

/// Pure aggregation used by `load_activity` (and unit tests): builds the
/// continuous 365-day window from `today - 364` through `today`, then derives
/// streaks and totals.
pub fn build_activity(
    today: NaiveDate,
    rows: &[(String, i64, i64, i64)],
) -> ActivityResponseDto {
    let start = today - Duration::days(364);
    let start_key = date_key(start);
    let today_key = date_key(today);

    let mut map = std::collections::HashMap::new();
    for (date, words, notes, edits) in rows {
        if date.as_str() >= start_key.as_str() && date.as_str() <= today_key.as_str() {
            map.insert(date.clone(), (*words, *notes, *edits));
        }
    }

    let mut days: Vec<ActivityDayDto> = Vec::with_capacity(365);
    let mut cursor = start;
    while cursor <= today {
        let key = date_key(cursor);
        let (words, notes, edits) = map.get(&key).copied().unwrap_or((0, 0, 0));
        days.push(ActivityDayDto {
            date: key,
            words,
            notes,
            edits,
        });
        match cursor.succ_opt() {
            Some(next) => cursor = next,
            None => break,
        }
    }

    let is_active = |d: &ActivityDayDto| d.words > 0 || d.notes > 0 || d.edits > 0;

    // Current streak — consecutive active days ending today (or yesterday if
    // today has no activity yet, so an unfinished day doesn't reset it).
    let mut current_streak: i64 = 0;
    if !days.is_empty() {
        let mut idx: Option<usize> = Some(days.len() - 1);
        if let Some(i) = idx {
            if !is_active(&days[i]) {
                idx = if i == 0 { None } else { Some(i - 1) };
            }
        }
        while let Some(i) = idx {
            if is_active(&days[i]) {
                current_streak += 1;
                idx = if i == 0 { None } else { Some(i - 1) };
            } else {
                break;
            }
        }
    }

    // Longest streak — scan the whole window.
    let mut longest_streak: i64 = 0;
    let mut running: i64 = 0;
    for d in &days {
        if is_active(d) {
            running += 1;
            if running > longest_streak {
                longest_streak = running;
            }
        } else {
            running = 0;
        }
    }
    if current_streak > longest_streak {
        longest_streak = current_streak;
    }

    let total_words: i64 = days.iter().map(|d| d.words).sum();
    let total_notes_created: i64 = days.iter().map(|d| d.notes).sum();
    let active_days: i64 = days.iter().filter(|d| is_active(d)).count() as i64;

    ActivityResponseDto {
        days,
        current_streak,
        longest_streak,
        total_words,
        total_notes_created,
        active_days,
    }
}
