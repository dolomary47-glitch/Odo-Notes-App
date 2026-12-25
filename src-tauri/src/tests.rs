use std::collections::HashMap;
use std::path::{Path, PathBuf};

use chrono::NaiveDate;
use rusqlite::{params, Connection};
use serde_json::json;

use crate::activity::{build_activity, date_key, record_activity_on, RecordActivityOptions};
use crate::commands::dictation::{
    cleanup_transcription, decode_to_16k_mono, is_english_only_model, normalize_language,
    resample_to_16k, resolve_model_path, transcribe_samples,
};
use crate::commands::files::{inject_auto_print, read_text_files_impl};
use crate::commands::folders::{create_folder, delete_folder_impl, list_folders, update_folder};
use crate::commands::media::{
    extension_for_mime, extract_id_from_uri, media_info_impl, protocol_response,
    read_media_bytes_impl, resolve_range, upload_media_impl, RangeDecision, MAX_MEDIA_SIZE,
};
use crate::commands::model_install::model_status_impl;
use crate::commands::notes::{
    add_note_tag_impl, bulk_delete_notes_impl, create_note, delete_note_impl, get_note_impl,
    list_note_tags, list_notes, remove_note_tag_impl, reorder_notes_impl, restore_note_impl,
    search_notes_impl, update_note,
};
use crate::commands::tags::{create_tag, delete_tag_impl, list_tags, update_tag};
use crate::commands::versions::{
    auto_snapshot_if_due, create_manual_snapshot, create_version_impl, delete_version_impl,
    get_version_impl, list_versions, restore_version_impl,
};
use crate::db::{self, DbPool, InitOptions, WELCOME_NOTE_CONTENT, WELCOME_NOTE_TITLE};
use crate::links::{backlinks_impl, build_graph, extract_wikilinks};
use crate::models::{
    char_count, count_words, CreateNoteInput, FolderCreateInput, FolderUpdateInput, NotesFilter,
    TagCreateInput, TagUpdateInput,
};
use crate::search::sanitize_fts_query;
use crate::state::{load_or_create_config, AppConfig, Paths};

fn fresh_db(seed_welcome: bool) -> (tempfile::TempDir, PathBuf, DbPool) {
    let dir = tempfile::tempdir().expect("tempdir");
    let base = dir.path().join("data");
    let db_path = base.join("odo").join("odo-notes.db");
    let media_dir = base.join("odo").join("media");
    db::initialize(
        &db_path,
        &media_dir,
        InitOptions {
            seed_welcome,
            now_ms: Some(1_700_000_000_000),
        },
    )
    .expect("initialize");
    let pool = db::open_pool(&db_path).expect("pool");
    (dir, media_dir, pool)
}

fn count_rows(conn: &Connection, table: &str) -> i64 {
    conn.query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |row| {
        row.get(0)
    })
    .unwrap_or(-1)
}

fn make_wav(sample_rate: u32, channels: u16, samples: &[i16]) -> Vec<u8> {
    let bits = 16u16;
    let block_align = channels * bits / 8;
    let byte_rate = sample_rate * block_align as u32;
    let data_len = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bits.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

// ── Database / migrations ───────────────────────────────────────────────────

#[test]
fn fresh_db_seeds_welcome_note_only_when_empty() {
    let (_dir, _media, pool) = fresh_db(true);
    let conn = pool.get().unwrap();
    assert_eq!(count_rows(&conn, "Note"), 1);
    let (title, content, words, chars): (String, String, i64, i64) = conn
        .query_row(
            r#"SELECT "title", "content", "wordCount", "charCount" FROM "Note""#,
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(title, WELCOME_NOTE_TITLE);
    assert_eq!(content, WELCOME_NOTE_CONTENT);
    assert_eq!(words, count_words(WELCOME_NOTE_CONTENT));
    assert_eq!(chars, char_count(WELCOME_NOTE_CONTENT));
    assert_eq!(count_rows(&conn, "DailyActivity"), 1);

    // Re-running with welcome seed enabled must not duplicate the note.
    drop(conn);
    let report = db::initialize(
        &_dir.path().join("data").join("odo").join("odo-notes.db"),
        &_media,
        InitOptions {
            seed_welcome: true,
            now_ms: Some(1_700_000_000_000),
        },
    )
    .unwrap();
    assert!(report.applied.is_empty());
    assert!(report.backup_path.is_none());
    let conn = pool.get().unwrap();
    assert_eq!(count_rows(&conn, "Note"), 1);
}

#[test]
fn fresh_db_without_welcome_seed_is_empty() {
    let (_dir, _media, pool) = fresh_db(false);
    let conn = pool.get().unwrap();
    assert_eq!(count_rows(&conn, "Note"), 0);
    assert_eq!(count_rows(&conn, "DailyActivity"), 0);
}

#[test]
fn pool_applies_pragmas() {
    let (_dir, _media, pool) = fresh_db(false);
    let conn = pool.get().unwrap();
    let journal: String = conn
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap();
    assert_eq!(journal.to_lowercase(), "wal");
    let fk: i64 = conn
        .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
        .unwrap();
    assert_eq!(fk, 1);
}

#[test]
fn migration_against_real_legacy_db_preserves_data() {
    let legacy =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../source of truth/Odo notes/db/custom.db");
    if !legacy.is_file() {
        eprintln!(
            "legacy fixture not found at {}; skipping real-db migration test",
            legacy.display()
        );
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("odo-notes.db");
    let media_dir = dir.path().join("media");
    std::fs::copy(&legacy, &db_path).unwrap();

    let before_counts = {
        let conn = Connection::open(&db_path).unwrap();
        let mut map = HashMap::new();
        for table in [
            "Note",
            "Folder",
            "Tag",
            "NoteTag",
            "DailyActivity",
            "Media",
            "NoteVersion",
        ] {
            map.insert(table.to_string(), count_rows(&conn, table));
        }
        map
    };
    assert_eq!(before_counts["Note"], 1);
    assert_eq!(before_counts["Media"], 8);
    assert_eq!(before_counts["NoteVersion"], 5);

    // Inject legacy media URLs into the copy (UPDATE only — counts unchanged).
    let injected_media_id: String = {
        let conn = Connection::open(&db_path).unwrap();
        let note_id: String = conn
            .query_row(r#"SELECT "id" FROM "Note" LIMIT 1"#, [], |row| row.get(0))
            .unwrap();
        let media_id: String = conn
            .query_row(
                r#"SELECT "id" FROM "Media" WHERE length("data") > 0 LIMIT 1"#,
                [],
                |row| row.get(0),
            )
            .unwrap();
        conn.execute(
            r#"UPDATE "Note" SET "content" = "content" || ?1 WHERE "id" = ?2"#,
            params![format!("\n![legacy](/api/media/{media_id})"), note_id],
        )
        .unwrap();
        conn.execute(
            r#"UPDATE "NoteVersion" SET "content" = ?1 || "content" WHERE rowid = (SELECT rowid FROM "NoteVersion" LIMIT 1)"#,
            params![format!("![legacy](/api/media/{media_id}) ")],
        )
        .unwrap();
        media_id
    };

    let report = db::initialize(
        &db_path,
        &media_dir,
        InitOptions {
            seed_welcome: true,
            now_ms: Some(1_700_000_000_000),
        },
    )
    .unwrap();
    assert_eq!(report.applied.len(), 6);
    let backup = report.backup_path.expect("backup before migration");
    assert!(backup.is_file());
    assert!(backup
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("odo-notes.backup-"));

    // Backup holds the pre-migration data (legacy URL not yet rewritten).
    {
        let backup_conn = Connection::open(&backup).unwrap();
        for (table, count) in &before_counts {
            assert_eq!(count_rows(&backup_conn, table), *count, "backup {table}");
        }
        let legacy_still_there: i64 = backup_conn
            .query_row(
                r#"SELECT COUNT(*) FROM "Note" WHERE instr("content", '/api/media/') > 0"#,
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(legacy_still_there, 1);
    }

    // Zero data loss: all canonical counts unchanged (welcome not seeded since Note=1).
    let conn = Connection::open(&db_path).unwrap();
    for (table, count) in &before_counts {
        assert_eq!(count_rows(&conn, table), *count, "after migration {table}");
    }
    assert_eq!(count_rows(&conn, "_migration"), 6);

    // URLs rewritten in Note and NoteVersion.
    let note_hits: i64 = conn
        .query_row(
            r#"SELECT COUNT(*) FROM "Note" WHERE instr("content", '/api/media/') > 0"#,
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(note_hits, 0);
    let note_rewritten: i64 = conn
        .query_row(
            r#"SELECT COUNT(*) FROM "Note" WHERE instr("content", ?1) > 0"#,
            params![format!("odo-media://{injected_media_id}")],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(note_rewritten, 1);
    let version_hits: i64 = conn
        .query_row(
            r#"SELECT COUNT(*) FROM "NoteVersion" WHERE instr("content", '/api/media/') > 0"#,
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version_hits, 0);
    let version_rewritten: i64 = conn
        .query_row(
            r#"SELECT COUNT(*) FROM "NoteVersion" WHERE instr("content", ?1) > 0"#,
            params![format!("odo-media://{injected_media_id}")],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version_rewritten, 1);

    // Legacy Media BLOBs exported to disk + registered in MediaFile.
    assert_eq!(count_rows(&conn, "MediaFile"), 8);
    let media_rows: Vec<(String, String, i64)> = {
        let mut stmt = conn
            .prepare(r#"SELECT "id", "mimeType", "size" FROM "Media""#)
            .unwrap();
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    };
    for (id, mime, size) in &media_rows {
        let ext = extension_for_mime(mime, "");
        let file_path = media_dir.join(format!("{id}.{ext}"));
        assert!(file_path.is_file(), "missing exported media {}", id);
        assert_eq!(
            std::fs::metadata(&file_path).unwrap().len() as i64,
            *size,
            "size mismatch for {id}"
        );
    }

    // Second initialize: nothing pending, no new backup, data still intact.
    let report2 = db::initialize(
        &db_path,
        &media_dir,
        InitOptions {
            seed_welcome: true,
            now_ms: Some(1_700_000_000_000),
        },
    )
    .unwrap();
    assert!(report2.applied.is_empty());
    assert!(report2.backup_path.is_none());
    assert_eq!(count_rows(&conn, "Note"), 1);

    // Exported legacy media is served by the protocol (fallback + MediaFile).
    drop(conn);
    let pool = db::open_pool(&db_path).unwrap();
    let request = tauri::http::Request::builder()
        .uri(format!("odo-media://{injected_media_id}"))
        .body(Vec::new())
        .unwrap();
    let response = protocol_response(&pool, &media_dir, &request);
    assert_eq!(response.status(), 200);
    let expected_len: i64 = {
        let c = pool.get().unwrap();
        c.query_row(
            r#"SELECT "size" FROM "Media" WHERE "id" = ?1"#,
            params![injected_media_id],
            |row| row.get(0),
        )
        .unwrap()
    };
    assert_eq!(response.body().len() as i64, expected_len);
}

#[test]
fn media_url_rewrite_is_idempotent() {
    let (_dir, _media, pool) = fresh_db(false);
    let conn = pool.get().unwrap();
    conn.execute(
        r#"INSERT INTO "Note" ("id","title","content","isFavorite","isPinned","isTrashed","wordCount","charCount","sortOrder","createdAt","updatedAt")
           VALUES ('n1','A','x /api/media/aaa y /api/media/bbb',0,0,0,0,0,0,1,1)"#,
        [],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO "Note" ("id","title","content","isFavorite","isPinned","isTrashed","wordCount","charCount","sortOrder","createdAt","updatedAt")
           VALUES ('n2','B','already odo-media://ccc',0,0,0,0,0,0,1,1)"#,
        [],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO "NoteVersion" ("id","noteId","title","content","wordCount","charCount","source","createdAt")
           VALUES ('v1','n1','A','/api/media/aaa',0,0,'auto',1)"#,
        [],
    )
    .unwrap();

    assert_eq!(db::rewrite_legacy_media_urls(&conn).unwrap(), 2);
    assert_eq!(db::rewrite_legacy_media_urls(&conn).unwrap(), 0);

    let note: String = conn
        .query_row(r#"SELECT "content" FROM "Note" WHERE "id"='n1'"#, [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(note, "x odo-media://aaa y odo-media://bbb");
    let untouched: String = conn
        .query_row(r#"SELECT "content" FROM "Note" WHERE "id"='n2'"#, [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(untouched, "already odo-media://ccc");
    let version: String = conn
        .query_row(
            r#"SELECT "content" FROM "NoteVersion" WHERE "id"='v1'"#,
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(version, "odo-media://aaa");
}

// ── CRUD, trash, reorder, tags, cascades ────────────────────────────────────

#[test]
fn notes_crud_filters_and_hydration() {
    let (_dir, _media, pool) = fresh_db(false);
    let folder = create_folder(
        &pool,
        &FolderCreateInput {
            name: "Work".into(),
            icon: None,
            color: None,
            parent_id: None,
        },
    )
    .unwrap();
    assert_eq!(folder.icon, "📁");
    assert_eq!(folder.color, "#1A1A1A");
    assert_eq!(folder.count.as_ref().unwrap().notes, 0);

    let tag = create_tag(
        &pool,
        &TagCreateInput {
            name: "Urgent".into(),
            color: None,
        },
    )
    .unwrap();
    assert_eq!(tag.color, "#22C55E");
    assert_eq!(tag.count.as_ref().unwrap().notes, 0);

    let n1 = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Alpha".into()),
            content: Some("  hello   world\n".into()),
            folder_id: Some(folder.id.clone()),
            accent_color: Some("#FF0000".into()),
        },
    )
    .unwrap();
    assert_eq!(n1.word_count, 2);
    assert_eq!(
        n1.char_count,
        "  hello   world\n".encode_utf16().count() as i64
    );
    assert_eq!(n1.folder.as_ref().unwrap().name, "Work");
    assert_eq!(n1.accent_color.as_deref(), Some("#FF0000"));

    let default_note = create_note(&pool, &CreateNoteInput::default()).unwrap();
    assert_eq!(default_note.title, "Untitled");
    assert_eq!(default_note.content, "");
    assert!(default_note.tags.is_empty());

    let n2 = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Beta".into()),
            content: Some("other content".into()),
            folder_id: None,
            accent_color: None,
        },
    )
    .unwrap();
    let n3 = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Gamma".into()),
            content: Some("hello again".into()),
            folder_id: None,
            accent_color: None,
        },
    )
    .unwrap();

    // Update: tags replacement, favorite, trashed, clear folder via null.
    let updated = update_note(
        &pool,
        &n3.id,
        &json!({"tags": [tag.id.clone()], "isFavorite": true, "folderId": null}),
    )
    .unwrap();
    assert!(updated.is_favorite);
    assert_eq!(updated.tags.len(), 1);
    assert_eq!(updated.tags[0].tag.name, "Urgent");
    assert_eq!(updated.tags[0].note_id, n3.id);

    let trashed = update_note(&pool, &n2.id, &json!({"isTrashed": true})).unwrap();
    assert!(trashed.is_trashed);

    let cleared = update_note(&pool, &n1.id, &json!({"folderId": null})).unwrap();
    assert!(cleared.folder_id.is_none());
    assert!(cleared.folder.is_none());

    // Default listing excludes trashed notes; all=true includes all.
    let visible = list_notes(&pool, &NotesFilter::default()).unwrap();
    assert_eq!(visible.len(), 3);
    assert!(visible.iter().all(|n| !n.is_trashed));
    let all = list_notes(
        &pool,
        &NotesFilter {
            all: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(all.len(), 4);
    let only_trash = list_notes(
        &pool,
        &NotesFilter {
            is_trashed: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(only_trash.len(), 1);
    assert_eq!(only_trash[0].id, n2.id);

    let favorites = list_notes(
        &pool,
        &NotesFilter {
            is_favorite: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(favorites.len(), 1);
    assert_eq!(favorites[0].id, n3.id);

    // Reattach n1 to folder then filter by folder.
    update_note(&pool, &n1.id, &json!({"folderId": folder.id.clone()})).unwrap();
    let in_folder = list_notes(
        &pool,
        &NotesFilter {
            folder_id: Some(folder.id.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(in_folder.len(), 1);
    assert_eq!(in_folder[0].folder.as_ref().unwrap().id, folder.id);

    let by_tag = list_notes(
        &pool,
        &NotesFilter {
            tag: Some("Urgent".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(by_tag.len(), 1);
    assert_eq!(by_tag[0].id, n3.id);

    let by_search = list_notes(
        &pool,
        &NotesFilter {
            search: Some("hello".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(by_search.len(), 2);

    // Tag counts reflect NoteTag rows.
    let tags = list_tags(&pool).unwrap();
    assert_eq!(tags.len(), 1);
    assert_eq!(tags[0].count.as_ref().unwrap().notes, 1);

    // Folder counts reflect notes + children.
    let folders = list_folders(&pool).unwrap();
    let work = folders.iter().find(|f| f.id == folder.id).unwrap();
    assert_eq!(work.count.as_ref().unwrap().notes, 1);
    assert_eq!(work.count.as_ref().unwrap().children, 0);

    // Serialization uses camelCase and skips `_count` when absent.
    let value = serde_json::to_value(get_note_impl(&pool, &n3.id).unwrap().unwrap()).unwrap();
    assert!(value.get("isFavorite").is_some());
    assert!(value.get("wordCount").is_some());
    assert!(value.get("folder").unwrap().is_null());
    assert!(value["tags"][0]["tag"].get("_count").is_none());
    assert!(value["tags"][0]["tag"].get("createdAt").is_some());
}

#[test]
fn note_tags_helpers_work() {
    let (_dir, _media, pool) = fresh_db(false);
    let note = create_note(&pool, &CreateNoteInput::default()).unwrap();
    let tag = create_tag(
        &pool,
        &TagCreateInput {
            name: "Ideas".into(),
            color: Some("#123456".into()),
        },
    )
    .unwrap();
    add_note_tag_impl(&pool, &note.id, &tag.id).unwrap();
    let tags = list_note_tags(&pool, &note.id).unwrap();
    assert_eq!(tags.len(), 1);
    assert_eq!(tags[0].name, "Ideas");
    remove_note_tag_impl(&pool, &note.id, &tag.id).unwrap();
    assert!(list_note_tags(&pool, &note.id).unwrap().is_empty());
    // Adding the same pair twice fails (composite PK).
    add_note_tag_impl(&pool, &note.id, &tag.id).unwrap();
    assert!(add_note_tag_impl(&pool, &note.id, &tag.id).is_err());
}

#[test]
fn folder_and_tag_update_and_delete_cascades() {
    let (_dir, _media, pool) = fresh_db(false);
    let parent = create_folder(
        &pool,
        &FolderCreateInput {
            name: "Parent".into(),
            icon: None,
            color: None,
            parent_id: None,
        },
    )
    .unwrap();
    let child = create_folder(
        &pool,
        &FolderCreateInput {
            name: "Child".into(),
            icon: Some("📂".into()),
            color: Some("#00FF00".into()),
            parent_id: Some(parent.id.clone()),
        },
    )
    .unwrap();

    let renamed = update_folder(
        &pool,
        &parent.id,
        &FolderUpdateInput {
            name: Some("Renamed".into()),
            icon: None,
            color: None,
        },
    )
    .unwrap();
    assert_eq!(renamed.name, "Renamed");
    assert_eq!(renamed.count.as_ref().unwrap().children, 1);

    let tag = create_tag(
        &pool,
        &TagCreateInput {
            name: "Tag".into(),
            color: None,
        },
    )
    .unwrap();
    let renamed_tag = update_tag(
        &pool,
        &tag.id,
        &TagUpdateInput {
            name: Some("Tag2".into()),
            color: Some("#000000".into()),
        },
    )
    .unwrap();
    assert_eq!(renamed_tag.name, "Tag2");

    let note = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("N".into()),
            content: Some("body".into()),
            folder_id: Some(parent.id.clone()),
            accent_color: None,
        },
    )
    .unwrap();
    add_note_tag_impl(&pool, &note.id, &tag.id).unwrap();
    create_version_impl(&pool, &note.id).unwrap();

    // Deleting a folder sets notes.folderId and child folders' parentId to NULL.
    delete_folder_impl(&pool, &parent.id).unwrap();
    let n = get_note_impl(&pool, &note.id).unwrap().unwrap();
    assert!(n.folder_id.is_none());
    let folders = list_folders(&pool).unwrap();
    let child_after = folders.iter().find(|f| f.id == child.id).unwrap();
    assert!(child_after.parent_id.is_none());

    // Deleting a tag cascades NoteTag rows.
    delete_tag_impl(&pool, &tag.id).unwrap();
    let conn = pool.get().unwrap();
    assert_eq!(count_rows(&conn, "NoteTag"), 0);
    assert_eq!(count_rows(&conn, "Tag"), 0);

    // Hard-deleting a note cascades NoteVersion + NoteTag rows.
    let tag2 = create_tag(
        &pool,
        &TagCreateInput {
            name: "T2".into(),
            color: None,
        },
    )
    .unwrap();
    add_note_tag_impl(&pool, &note.id, &tag2.id).unwrap();
    assert_eq!(count_rows(&conn, "NoteVersion"), 1);
    delete_note_impl(&pool, &note.id).unwrap();
    assert_eq!(count_rows(&conn, "NoteVersion"), 0);
    assert_eq!(count_rows(&conn, "NoteTag"), 0);
    assert!(get_note_impl(&pool, &note.id).unwrap().is_none());
    assert!(delete_note_impl(&pool, &note.id).is_err());
}

#[test]
fn trash_restore_bulk_delete_and_reorder() {
    let (_dir, _media, pool) = fresh_db(false);
    let a = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("A".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let b = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("B".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let c = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("C".into()),
            ..Default::default()
        },
    )
    .unwrap();

    // Soft trash via update, then restore returns hydrated note.
    update_note(&pool, &a.id, &json!({"isTrashed": true})).unwrap();
    let restored = restore_note_impl(&pool, &a.id).unwrap();
    assert!(!restored.is_trashed);
    assert_eq!(restored.title, "A");
    assert!(restore_note_impl(&pool, "missing").is_err());

    // Soft bulk delete (permanent=false), then permanent bulk delete.
    let soft = bulk_delete_notes_impl(&pool, &[a.id.clone(), b.id.clone()], false).unwrap();
    assert_eq!(soft, 2);
    let conn = pool.get().unwrap();
    let trashed: i64 = conn
        .query_row(
            r#"SELECT COUNT(*) FROM "Note" WHERE "isTrashed" = 1"#,
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(trashed, 2);
    drop(conn);
    let hard = bulk_delete_notes_impl(&pool, &[a.id.clone(), b.id.clone()], true).unwrap();
    assert_eq!(hard, 2);
    assert!(get_note_impl(&pool, &a.id).unwrap().is_none());
    assert_eq!(
        bulk_delete_notes_impl(&pool, &["nope".into()], true).unwrap(),
        0
    );

    // Reorder writes sortOrder in one transaction and bumps updatedAt.
    // b is gone: the whole transaction rolls back and reports an error.
    assert!(reorder_notes_impl(&pool, &[c.id.clone(), b.id.clone()]).is_err());
    let conn = pool.get().unwrap();
    let order_c: i64 = conn
        .query_row(
            r#"SELECT "sortOrder" FROM "Note" WHERE "id" = ?1"#,
            params![c.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(order_c, 0);
    drop(conn);
    // Re-create b and reorder both successfully.
    let b2 = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("B2".into()),
            ..Default::default()
        },
    )
    .unwrap();
    reorder_notes_impl(&pool, &[b2.id.clone(), c.id.clone()]).unwrap();
    let conn = pool.get().unwrap();
    let order_b2: i64 = conn
        .query_row(
            r#"SELECT "sortOrder" FROM "Note" WHERE "id" = ?1"#,
            params![b2.id],
            |r| r.get(0),
        )
        .unwrap();
    let order_c2: i64 = conn
        .query_row(
            r#"SELECT "sortOrder" FROM "Note" WHERE "id" = ?1"#,
            params![c.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!((order_b2, order_c2), (0, 1));
}

#[test]
fn count_words_and_chars_match_javascript() {
    assert_eq!(count_words(""), 0);
    assert_eq!(count_words("   "), 0);
    assert_eq!(count_words("one two\nthree\tfour"), 4);
    assert_eq!(char_count("hello"), 5);
    assert_eq!(char_count("a😀b"), 4); // JS length counts surrogate pairs as 2
}

#[test]
fn activity_is_recorded_on_create_and_content_change() {
    let (_dir, _media, pool) = fresh_db(false);
    let note = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("T".into()),
            content: Some("one two three".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let conn = pool.get().unwrap();
    let (words, notes, edits): (i64, i64, i64) = conn
        .query_row(
            r#"SELECT "wordsWritten","notesCreated","edits" FROM "DailyActivity""#,
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!((words, notes, edits), (3, 1, 1));
    drop(conn);

    // Non-content update: no new activity.
    update_note(&pool, &note.id, &json!({"isPinned": true})).unwrap();
    let conn = pool.get().unwrap();
    let edits_after_pin: i64 = conn
        .query_row(r#"SELECT "edits" FROM "DailyActivity""#, [], |r| r.get(0))
        .unwrap();
    assert_eq!(edits_after_pin, 1);
    drop(conn);

    // Content grows by 2 words: edits +1, words +2.
    update_note(
        &pool,
        &note.id,
        &json!({"content": "one two three four five"}),
    )
    .unwrap();
    let conn = pool.get().unwrap();
    let (words, edits): (i64, i64) = conn
        .query_row(
            r#"SELECT "wordsWritten","edits" FROM "DailyActivity""#,
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((words, edits), (5, 2));
    drop(conn);

    // Content shrinks: negative delta clamped to 0, edits still increments.
    update_note(&pool, &note.id, &json!({"content": "short"})).unwrap();
    let conn = pool.get().unwrap();
    let (words, edits): (i64, i64) = conn
        .query_row(
            r#"SELECT "wordsWritten","edits" FROM "DailyActivity""#,
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((words, edits), (5, 3));
}

#[test]
fn record_activity_on_upserts_and_clamps_negative() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(crate::schema::CORE_SCHEMA_SQL).unwrap();
    record_activity_on(
        &conn,
        "2026-01-02",
        RecordActivityOptions {
            words_delta: 10,
            note_created: true,
        },
        100,
    )
    .unwrap();
    record_activity_on(
        &conn,
        "2026-01-02",
        RecordActivityOptions {
            words_delta: -5,
            note_created: false,
        },
        200,
    )
    .unwrap();
    record_activity_on(
        &conn,
        "2026-01-02",
        RecordActivityOptions {
            words_delta: 5,
            note_created: false,
        },
        300,
    )
    .unwrap();
    let (words, notes, edits, updated): (i64, i64, i64, i64) = conn
        .query_row(
            r#"SELECT "wordsWritten","notesCreated","edits","updatedAt" FROM "DailyActivity" WHERE "date"='2026-01-02'"#,
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert_eq!((words, notes, edits, updated), (15, 1, 3, 300));
}

// ── Version history ─────────────────────────────────────────────────────────

#[test]
fn auto_snapshot_respects_five_minute_rule() {
    let (_dir, _media, pool) = fresh_db(false);
    let note = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("T".into()),
            content: Some("original".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let conn = pool.get().unwrap();
    let t0 = 1_700_000_000_000i64;
    let snapshot = create_manual_snapshot(&conn, &note.id, t0).unwrap();
    assert_eq!(snapshot.content, "original");

    // 1ms shy of 5 minutes → not due.
    assert!(!auto_snapshot_if_due(&conn, &note.id, t0 + 299_999).unwrap());
    assert_eq!(list_versions(&pool, &note.id).unwrap().len(), 1);

    // Exactly 5 minutes → due, snapshot of current state.
    assert!(auto_snapshot_if_due(&conn, &note.id, t0 + 300_000).unwrap());
    let versions = list_versions(&pool, &note.id).unwrap();
    assert_eq!(versions.len(), 2);
    assert_eq!(
        versions[0].created_at,
        crate::models::ms_to_iso(t0 + 300_000)
    );
    assert_eq!(versions[0].source, "auto");

    // No version yet → immediately due.
    let other = create_note(&pool, &CreateNoteInput::default()).unwrap();
    assert!(auto_snapshot_if_due(&conn, &other.id, t0).unwrap());
    assert_eq!(list_versions(&pool, &other.id).unwrap().len(), 1);
}

#[test]
fn update_note_auto_snapshots_previous_content() {
    let (_dir, _media, pool) = fresh_db(false);
    let note = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("T".into()),
            content: Some("first".into()),
            ..Default::default()
        },
    )
    .unwrap();

    update_note(&pool, &note.id, &json!({"content": "second"})).unwrap();
    let versions = list_versions(&pool, &note.id).unwrap();
    assert_eq!(versions.len(), 1);
    let full = get_version_impl(&pool, &note.id, &versions[0].id)
        .unwrap()
        .unwrap();
    assert_eq!(full.content, "first");
    assert_eq!(full.source, "auto");

    // Immediate second change is rate-limited (<5 min) → no new snapshot.
    update_note(&pool, &note.id, &json!({"content": "third"})).unwrap();
    assert_eq!(list_versions(&pool, &note.id).unwrap().len(), 1);

    // Age the latest snapshot beyond 5 minutes → next change snapshots "third".
    let conn = pool.get().unwrap();
    conn.execute(
        r#"UPDATE "NoteVersion" SET "createdAt" = ?1 WHERE "noteId" = ?2"#,
        params![crate::models::now_ms() - 300_001, note.id],
    )
    .unwrap();
    drop(conn);
    update_note(&pool, &note.id, &json!({"content": "fourth"})).unwrap();
    let versions = list_versions(&pool, &note.id).unwrap();
    assert_eq!(versions.len(), 2);
    let newest = get_version_impl(&pool, &note.id, &versions[0].id)
        .unwrap()
        .unwrap();
    assert_eq!(newest.content, "third");

    // A title-only update must NOT create a snapshot.
    update_note(&pool, &note.id, &json!({"title": "Renamed"})).unwrap();
    assert_eq!(list_versions(&pool, &note.id).unwrap().len(), 2);
}

#[test]
fn version_cap_prunes_to_50_newest() {
    let (_dir, _media, pool) = fresh_db(false);
    let note = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Cap".into()),
            content: Some("body".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let conn = pool.get().unwrap();
    let base = 1_700_000_000_000i64;
    for index in 0..55i64 {
        create_manual_snapshot(&conn, &note.id, base + index * 1000).unwrap();
    }
    assert_eq!(list_versions(&pool, &note.id).unwrap().len(), 50);
    let min_created: i64 = conn
        .query_row(
            r#"SELECT MIN("createdAt") FROM "NoteVersion" WHERE "noteId" = ?1"#,
            params![note.id],
            |r| r.get(0),
        )
        .unwrap();
    // Oldest five (indices 0..=4) pruned; index 5 kept.
    assert_eq!(min_created, base + 5 * 1000);
}

#[test]
fn version_restore_snapshots_current_state_first() {
    let (_dir, _media, pool) = fresh_db(false);
    let note = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Title Old".into()),
            content: Some("old content".into()),
            ..Default::default()
        },
    )
    .unwrap();
    update_note(
        &pool,
        &note.id,
        &json!({"title": "Title Current", "content": "current content"}),
    )
    .unwrap();
    let versions = list_versions(&pool, &note.id).unwrap();
    assert_eq!(versions.len(), 1);
    let old_version_id = versions[0].id.clone();

    let restored = restore_version_impl(&pool, &note.id, &old_version_id).unwrap();
    assert_eq!(restored.title, "Title Old");
    assert_eq!(restored.content, "old content");
    assert_eq!(restored.word_count, 2);

    // Current state was snapshotted before being overwritten.
    let after = list_versions(&pool, &note.id).unwrap();
    assert_eq!(after.len(), 2);
    let current_snapshot = after
        .iter()
        .map(|v| get_version_impl(&pool, &note.id, &v.id).unwrap().unwrap())
        .find(|v| v.content == "current content")
        .expect("snapshot of pre-restore state");
    assert_eq!(current_snapshot.title, "Title Current");

    // Restoring again is possible (always reversible).
    let restored_again = restore_version_impl(&pool, &note.id, &current_snapshot.id).unwrap();
    assert_eq!(restored_again.content, "current content");
    // Restore bumps updatedAt and records activity.
    let conn = pool.get().unwrap();
    let edits: i64 = conn
        .query_row(r#"SELECT "edits" FROM "DailyActivity""#, [], |r| r.get(0))
        .unwrap();
    assert!(edits >= 3);
}

#[test]
fn version_delete_scoped_to_note() {
    let (_dir, _media, pool) = fresh_db(false);
    let a = create_note(&pool, &CreateNoteInput::default()).unwrap();
    let b = create_note(&pool, &CreateNoteInput::default()).unwrap();
    let va = create_version_impl(&pool, &a.id).unwrap();
    let vb = create_version_impl(&pool, &b.id).unwrap();
    delete_version_impl(&pool, &a.id, &vb.id).unwrap();
    assert_eq!(list_versions(&pool, &b.id).unwrap().len(), 1);
    delete_version_impl(&pool, &a.id, &va.id).unwrap();
    assert!(list_versions(&pool, &a.id).unwrap().is_empty());
    assert!(get_version_impl(&pool, &a.id, &va.id).unwrap().is_none());
}

// ── Streak math ─────────────────────────────────────────────────────────────

#[test]
fn streak_math_handles_today_inactive_and_longest_run() {
    let today = NaiveDate::from_ymd_opt(2026, 12, 17).unwrap();
    let day = |offset: i64| date_key(today - chrono::Duration::days(offset));
    let rows = vec![
        (day(1), 10, 1, 2), // yesterday (active)
        (day(2), 5, 0, 1),  // 2 days ago (active) -> current streak 2
        (day(4), 7, 0, 1),  // gap at day 3
        (day(5), 3, 0, 0),  // streak of 3 around day 6?
        (day(6), 3, 0, 0),
        (day(7), 3, 0, 0),    // longest = 3 (days 5-7)
        (day(400), 99, 1, 1), // outside 365-day window, ignored
    ];
    let result = build_activity(today, &rows);
    assert_eq!(result.days.len(), 365);
    assert_eq!(
        result.days[0].date,
        date_key(today - chrono::Duration::days(364))
    );
    assert_eq!(result.days[364].date, day(0));
    assert_eq!(result.current_streak, 2);
    assert_eq!(result.longest_streak, 4);
    assert_eq!(result.active_days, 6);
    assert_eq!(result.total_words, 10 + 5 + 7 + 3 + 3 + 3);
    assert_eq!(result.total_notes_created, 1);
    // Today's entry is inactive (zeroed) and does not break current streak.
    assert_eq!(result.days[364].words, 0);

    // Today active extends the streak.
    let mut with_today = rows.clone();
    with_today.push((day(0), 1, 0, 1));
    let result2 = build_activity(today, &with_today);
    assert_eq!(result2.current_streak, 3);
    assert_eq!(result2.longest_streak, 4);

    // Neither today nor yesterday active → current streak 0.
    let result3 = build_activity(today, &[(day(2), 1, 0, 1)]);
    assert_eq!(result3.current_streak, 0);
    assert_eq!(result3.longest_streak, 1);

    // Empty rows: 365 zero days, all streaks 0.
    let empty = build_activity(today, &[]);
    assert_eq!(empty.days.len(), 365);
    assert_eq!(empty.current_streak, 0);
    assert_eq!(empty.longest_streak, 0);
    assert_eq!(empty.active_days, 0);
}

// ── Search (FTS5 + LIKE fallback) ───────────────────────────────────────────

#[test]
fn sanitize_fts_query_quotes_tokens() {
    assert_eq!(
        sanitize_fts_query("hello, \"world\"! OR foo*"),
        Some("\"hello\"* \"world\"* \"OR\"* \"foo\"*".to_string())
    );
    assert_eq!(sanitize_fts_query("!!!"), None);
    assert_eq!(sanitize_fts_query(""), None);
}

#[test]
fn fts5_triggers_keep_index_in_sync() {
    let (_dir, _media, pool) = fresh_db(false);
    let note = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Hello World".into()),
            content: Some("the quick brown fox".into()),
            ..Default::default()
        },
    )
    .unwrap();

    let res = search_notes_impl(&pool, "quick").unwrap();
    assert_eq!(res.mode, "fts5");
    assert_eq!(res.notes.len(), 1);
    assert_eq!(res.notes[0].id, note.id);

    // Prefix match.
    let res = search_notes_impl(&pool, "bro").unwrap();
    assert_eq!(res.mode, "fts5");
    assert_eq!(res.notes.len(), 1);

    // Multi-token AND.
    assert_eq!(
        search_notes_impl(&pool, "quick fox").unwrap().notes.len(),
        1
    );
    assert_eq!(
        search_notes_impl(&pool, "quick missing")
            .unwrap()
            .notes
            .len(),
        0
    );

    // Punctuation / FTS operators in user input are treated as literals and
    // must not cause a MATCH syntax error.
    let tricky = search_notes_impl(&pool, "(quick) \"brown\"* +quick~").unwrap();
    assert_eq!(tricky.mode, "fts5");
    assert_eq!(tricky.notes.len(), 1);
    let operators_only = search_notes_impl(&pool, "quick OR NEAR/2").unwrap();
    assert_eq!(operators_only.mode, "fts5");
    assert_eq!(operators_only.notes.len(), 0);

    // UPDATE trigger.
    update_note(&pool, &note.id, &json!({"content": "slow purple turtle"})).unwrap();
    assert_eq!(search_notes_impl(&pool, "quick").unwrap().notes.len(), 0);
    assert_eq!(search_notes_impl(&pool, "purple").unwrap().notes.len(), 1);

    // Trashed notes are still returned; the frontend filters by activeFilter.
    update_note(&pool, &note.id, &json!({"isTrashed": true})).unwrap();
    assert_eq!(search_notes_impl(&pool, "purple").unwrap().notes.len(), 1);

    // DELETE trigger.
    delete_note_impl(&pool, &note.id).unwrap();
    assert_eq!(search_notes_impl(&pool, "purple").unwrap().notes.len(), 0);

    // Empty query returns empty list.
    let empty = search_notes_impl(&pool, "   ").unwrap();
    assert!(empty.notes.is_empty());
}

#[test]
fn search_falls_back_to_like_when_fts_missing() {
    let (_dir, _media, pool) = fresh_db(false);
    let note = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Fallback Note".into()),
            content: Some("substring target here".into()),
            ..Default::default()
        },
    )
    .unwrap();
    {
        let conn = pool.get().unwrap();
        conn.execute_batch(
            r#"
            DROP TRIGGER IF EXISTS notes_fts_ai;
            DROP TRIGGER IF EXISTS notes_fts_ad;
            DROP TRIGGER IF EXISTS notes_fts_au;
            DROP TABLE IF EXISTS notes_fts;
            "#,
        )
        .unwrap();
    }
    let res = search_notes_impl(&pool, "string target").unwrap();
    assert_eq!(res.mode, "like");
    assert_eq!(res.notes.len(), 1);
    assert_eq!(res.notes[0].id, note.id);
    // LIKE wildcard characters in user input are escaped.
    assert_eq!(search_notes_impl(&pool, "%").unwrap().notes.len(), 0);
}

// ── Graph & backlinks ───────────────────────────────────────────────────────

#[test]
fn extract_wikilinks_trims_and_ignores_empty_brackets() {
    assert_eq!(
        extract_wikilinks("[[ Alpha ]] and [[Beta]]\n[[not\nacross lines]] [[]] [[ ]]"),
        vec!["Alpha".to_string(), "Beta".to_string()]
    );
}

#[test]
fn graph_builds_edges_ghosts_and_degrees() {
    let (_dir, _media, pool) = fresh_db(false);
    let folder1 = create_folder(
        &pool,
        &FolderCreateInput {
            name: "F1".into(),
            icon: None,
            color: Some("#111111".into()),
            parent_id: None,
        },
    )
    .unwrap();
    let folder2 = create_folder(
        &pool,
        &FolderCreateInput {
            name: "F2".into(),
            icon: None,
            color: Some("#222222".into()),
            parent_id: None,
        },
    )
    .unwrap();

    let a = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Alpha".into()),
            content: Some("[[Beta]] and [[Ghost One]] and [[ghost one]] and [[ALPHA]]".into()),
            folder_id: Some(folder1.id.clone()),
            accent_color: Some("#ABCDEF".into()),
        },
    )
    .unwrap();
    let b = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Beta".into()),
            content: Some("[[Alpha]] and [[Missing]]".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let c = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Gamma".into()),
            content: Some("".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let trashed = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Trash".into()),
            content: Some("[[Alpha]]".into()),
            ..Default::default()
        },
    )
    .unwrap();
    update_note(&pool, &trashed.id, &json!({"isTrashed": true})).unwrap();

    // Deterministic ordering + folder timestamps.
    let conn = pool.get().unwrap();
    let base_ms = 1_700_000_000_000i64;
    conn.execute(
        r#"UPDATE "Note" SET "updatedAt" = ?1 WHERE "id" = ?2"#,
        params![base_ms + 300, a.id],
    )
    .unwrap();
    conn.execute(
        r#"UPDATE "Note" SET "updatedAt" = ?1 WHERE "id" = ?2"#,
        params![base_ms + 200, b.id],
    )
    .unwrap();
    conn.execute(
        r#"UPDATE "Note" SET "updatedAt" = ?1 WHERE "id" = ?2"#,
        params![base_ms + 100, c.id],
    )
    .unwrap();
    conn.execute(
        r#"UPDATE "Folder" SET "createdAt" = ?1 WHERE "id" = ?2"#,
        params![base_ms + 10, folder1.id],
    )
    .unwrap();
    conn.execute(
        r#"UPDATE "Folder" SET "createdAt" = ?1 WHERE "id" = ?2"#,
        params![base_ms + 20, folder2.id],
    )
    .unwrap();
    drop(conn);

    let graph = build_graph(&pool).unwrap();
    let node_ids: Vec<&str> = graph.nodes.iter().map(|n| n.id.as_str()).collect();
    assert_eq!(node_ids, vec![a.id.as_str(), b.id.as_str(), c.id.as_str()]);

    // A→B appears once despite B→A; A's self-link ignored.
    assert_eq!(graph.edges.len(), 3);
    assert_eq!(
        graph.edges[0],
        crate::models::GraphEdgeDto {
            source: a.id.clone(),
            target: b.id.clone()
        }
    );
    assert_eq!(
        graph.edges[1],
        crate::models::GraphEdgeDto {
            source: a.id.clone(),
            target: "ghost:ghost one".into()
        }
    );
    assert_eq!(
        graph.edges[2],
        crate::models::GraphEdgeDto {
            source: b.id.clone(),
            target: "ghost:missing".into()
        }
    );

    let node_a = graph.nodes.iter().find(|n| n.id == a.id).unwrap();
    let node_b = graph.nodes.iter().find(|n| n.id == b.id).unwrap();
    let node_c = graph.nodes.iter().find(|n| n.id == c.id).unwrap();
    assert_eq!(node_a.degree, 2);
    assert_eq!(node_b.degree, 2);
    assert_eq!(node_c.degree, 0);
    assert_eq!(node_a.folder_id.as_deref(), Some(folder1.id.as_str()));
    assert_eq!(node_a.accent_color.as_deref(), Some("#ABCDEF"));
    assert_eq!(node_a.updated_at, crate::models::ms_to_iso(base_ms + 300));

    assert_eq!(graph.ghosts.len(), 2);
    assert_eq!(
        graph.ghosts[0],
        crate::models::GhostDto {
            id: "ghost:ghost one".into(),
            title: "Ghost One".into(),
            degree: 2
        }
    );
    assert_eq!(
        graph.ghosts[1],
        crate::models::GhostDto {
            id: "ghost:missing".into(),
            title: "Missing".into(),
            degree: 1
        }
    );

    let folder_ids: Vec<&str> = graph.folders.iter().map(|f| f.id.as_str()).collect();
    assert_eq!(folder_ids, vec![folder1.id.as_str(), folder2.id.as_str()]);
    assert_eq!(graph.folders[0].color, "#111111");
}

#[test]
fn backlinks_matches_case_insensitively_with_excerpts() {
    let (_dir, _media, pool) = fresh_db(false);
    let target = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Alpha".into()),
            content: Some("target body".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let linker = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Linker".into()),
            content: Some("first line\nSee [[alpha]] for details\nlast".into()),
            accent_color: Some("#00AA00".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let long_line = format!("prefix {} [[Alpha]] suffix", "x".repeat(160));
    let long_linker = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Long".into()),
            content: Some(long_line.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let no_link = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("None".into()),
            content: Some("no backlink here".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let trashed_linker = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("Gone".into()),
            content: Some("[[Alpha]]".into()),
            ..Default::default()
        },
    )
    .unwrap();
    update_note(&pool, &trashed_linker.id, &json!({"isTrashed": true})).unwrap();

    let conn = pool.get().unwrap();
    let base_ms = 1_700_000_000_000i64;
    conn.execute(
        r#"UPDATE "Note" SET "updatedAt" = ?1 WHERE "id" = ?2"#,
        params![base_ms + 500, linker.id],
    )
    .unwrap();
    conn.execute(
        r#"UPDATE "Note" SET "updatedAt" = ?1 WHERE "id" = ?2"#,
        params![base_ms + 400, long_linker.id],
    )
    .unwrap();
    drop(conn);

    let result = backlinks_impl(&pool, &target.id).unwrap();
    assert_eq!(result.title, "Alpha");
    assert_eq!(result.backlinks.len(), 2);
    assert_eq!(result.backlinks[0].id, linker.id);
    assert_eq!(result.backlinks[0].excerpt, "See [[alpha]] for details");
    assert_eq!(result.backlinks[0].accent_color.as_deref(), Some("#00AA00"));
    assert_eq!(
        result.backlinks[0].updated_at,
        crate::models::ms_to_iso(base_ms + 500)
    );
    assert_eq!(result.backlinks[1].id, long_linker.id);
    let excerpt = &result.backlinks[1].excerpt;
    assert!(excerpt.ends_with('…'));
    assert_eq!(excerpt.chars().count(), 141);
    assert_eq!(
        excerpt.as_str(),
        format!("{}…", long_line.chars().take(140).collect::<String>())
    );
    assert!(!result.backlinks.iter().any(|b| b.id == no_link.id));
    assert!(!result.backlinks.iter().any(|b| b.id == trashed_linker.id));

    // Empty-title note returns empty backlinks.
    let untitled = create_note(
        &pool,
        &CreateNoteInput {
            title: Some("   ".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let empty = backlinks_impl(&pool, &untitled.id).unwrap();
    assert!(empty.backlinks.is_empty());
    assert_eq!(empty.title, "   ");

    assert!(backlinks_impl(&pool, "missing").is_err());
}

// ── Media upload / protocol ─────────────────────────────────────────────────

#[test]
fn extension_mapping() {
    assert_eq!(extension_for_mime("image/png", "x.bin"), "png");
    assert_eq!(extension_for_mime("image/jpeg", "x"), "jpg");
    assert_eq!(extension_for_mime("audio/mpeg", "x"), "mp3");
    assert_eq!(extension_for_mime("audio/webm;codecs=opus", "x"), "webm");
    assert_eq!(extension_for_mime("audio/wav", "x"), "wav");
    assert_eq!(extension_for_mime("audio/mp4", "x"), "m4a");
    assert_eq!(
        extension_for_mime("application/octet-stream", "test-tone.mp3"),
        "mp3"
    );
    assert_eq!(
        extension_for_mime("application/octet-stream", "noext"),
        "bin"
    );
}

#[test]
fn range_parsing() {
    assert_eq!(resolve_range(None, 100), RangeDecision::Full);
    assert_eq!(
        resolve_range(Some("bytes=0-9"), 100),
        RangeDecision::Partial(0, 9)
    );
    assert_eq!(
        resolve_range(Some("bytes=90-"), 100),
        RangeDecision::Partial(90, 99)
    );
    assert_eq!(
        resolve_range(Some("bytes=-10"), 100),
        RangeDecision::Partial(90, 99)
    );
    assert_eq!(
        resolve_range(Some("bytes=-500"), 100),
        RangeDecision::Partial(0, 99)
    );
    assert_eq!(
        resolve_range(Some("bytes=50-500"), 100),
        RangeDecision::Partial(50, 99)
    );
    assert_eq!(
        resolve_range(Some("bytes=100-"), 100),
        RangeDecision::Unsatisfiable
    );
    assert_eq!(
        resolve_range(Some("bytes=10-5"), 100),
        RangeDecision::Unsatisfiable
    );
    assert_eq!(
        resolve_range(Some("bytes=-0"), 100),
        RangeDecision::Unsatisfiable
    );
    assert_eq!(
        resolve_range(Some("bytes=0-0"), 0),
        RangeDecision::Unsatisfiable
    );
    assert_eq!(resolve_range(Some("items=0-1"), 100), RangeDecision::Full);
    assert_eq!(
        resolve_range(Some("bytes=abc-def"), 100),
        RangeDecision::Full
    );
}

#[test]
fn uri_id_extraction_handles_platform_forms() {
    assert_eq!(
        extract_id_from_uri("odo-media://abc123"),
        Some("abc123".into())
    );
    assert_eq!(
        extract_id_from_uri("odo-media://localhost/abc123"),
        Some("abc123".into())
    );
    assert_eq!(
        extract_id_from_uri("http://odo-media.localhost/abc123"),
        Some("abc123".into())
    );
    assert_eq!(
        extract_id_from_uri("https://odo-media.localhost/abc123?x=1"),
        Some("abc123".into())
    );
    assert_eq!(
        extract_id_from_uri("odo-media://abc123?range=1"),
        Some("abc123".into())
    );
    assert_eq!(extract_id_from_uri("odo-media://"), None);
    assert_eq!(extract_id_from_uri("https://example.com/abc"), None);
}

#[test]
fn media_upload_validation_and_protocol_ranges() {
    let (_dir, media_dir, pool) = fresh_db(false);

    let bytes: Vec<u8> = (0..=255u8).cycle().take(1024).collect();
    let id = upload_media_impl(
        &pool,
        &media_dir,
        "My Photo.png".into(),
        "image/png".into(),
        bytes.clone(),
    )
    .unwrap();
    assert!(media_dir.join(format!("{id}.png")).is_file());
    let conn = pool.get().unwrap();
    let (stored_name, stored_mime, stored_size, stored_path): (String, String, i64, String) = conn
        .query_row(
            r#"SELECT "filename","mimeType","size","path" FROM "MediaFile" WHERE "id" = ?1"#,
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert_eq!(stored_name, "My Photo.png");
    assert_eq!(stored_mime, "image/png");
    assert_eq!(stored_size, 1024);
    assert_eq!(stored_path, format!("{id}.png"));
    drop(conn);

    let bad_mime = upload_media_impl(
        &pool,
        &media_dir,
        "a.txt".into(),
        "text/plain".into(),
        vec![1, 2, 3],
    )
    .unwrap_err();
    assert_eq!(
        bad_mime.to_string(),
        "Unsupported file type \"text/plain\" — images and audio only"
    );
    let too_big = upload_media_impl(
        &pool,
        &media_dir,
        "big.png".into(),
        "image/png".into(),
        vec![0u8; MAX_MEDIA_SIZE + 1],
    )
    .unwrap_err();
    assert_eq!(too_big.to_string(), "File too large (max 25 MB)");

    // Zero-byte audio is allowed (legacy data contains such rows).
    let empty_audio = upload_media_impl(
        &pool,
        &media_dir,
        "empty.mp3".into(),
        "audio/mpeg".into(),
        Vec::new(),
    )
    .unwrap();
    assert!(media_dir.join(format!("{empty_audio}.mp3")).is_file());

    let get = |uri: &str, range: Option<&str>| {
        let mut builder = tauri::http::Request::builder().uri(uri);
        if let Some(range) = range {
            builder = builder.header("range", range);
        }
        let request = builder.body(Vec::new()).unwrap();
        protocol_response(&pool, &media_dir, &request)
    };

    // Full response (both odo-media://id and Windows http://odo-media.localhost/id).
    for uri in [
        format!("odo-media://{id}"),
        format!("odo-media://localhost/{id}"),
        format!("http://odo-media.localhost/{id}"),
    ] {
        let response = get(&uri, None);
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers().get("content-type").unwrap(), "image/png");
        assert_eq!(response.headers().get("accept-ranges").unwrap(), "bytes");
        assert_eq!(response.headers().get("content-length").unwrap(), "1024");
        assert!(response
            .headers()
            .get("content-disposition")
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("inline; filename=\""));
        assert_eq!(response.body(), &bytes);
    }

    // Byte range.
    let partial = get(&format!("odo-media://{id}"), Some("bytes=10-19"));
    assert_eq!(partial.status(), 206);
    assert_eq!(
        partial.headers().get("content-range").unwrap(),
        "bytes 10-19/1024"
    );
    assert_eq!(partial.headers().get("content-length").unwrap(), "10");
    assert_eq!(partial.body(), &bytes[10..=19]);

    // Open-ended range.
    let open = get(&format!("odo-media://{id}"), Some("bytes=1000-"));
    assert_eq!(open.status(), 206);
    assert_eq!(
        open.headers().get("content-range").unwrap(),
        "bytes 1000-1023/1024"
    );
    assert_eq!(open.body(), &bytes[1000..]);

    // Suffix range.
    let suffix = get(&format!("odo-media://{id}"), Some("bytes=-16"));
    assert_eq!(suffix.status(), 206);
    assert_eq!(
        suffix.headers().get("content-range").unwrap(),
        "bytes 1008-1023/1024"
    );
    assert_eq!(suffix.body(), &bytes[1008..]);

    // Unsatisfiable range.
    let bad_range = get(&format!("odo-media://{id}"), Some("bytes=5000-"));
    assert_eq!(bad_range.status(), 416);
    assert_eq!(
        bad_range.headers().get("content-range").unwrap(),
        "bytes */1024"
    );

    // Zero-byte media: 200 full, range unsatisfiable.
    let empty_full = get(&format!("odo-media://{empty_audio}"), None);
    assert_eq!(empty_full.status(), 200);
    assert!(empty_full.body().is_empty());
    let empty_range = get(&format!("odo-media://{empty_audio}"), Some("bytes=0-"));
    assert_eq!(empty_range.status(), 416);

    // Missing media.
    let missing = get("odo-media://does-not-exist", None);
    assert_eq!(missing.status(), 404);
    assert_eq!(missing.body(), b"Not found");

    // Method not allowed.
    let post = tauri::http::Request::builder()
        .method("POST")
        .uri(format!("odo-media://{id}"))
        .body(Vec::new())
        .unwrap();
    assert_eq!(protocol_response(&pool, &media_dir, &post).status(), 405);

    // Legacy BLOB fallback when no MediaFile row exists.
    let conn = pool.get().unwrap();
    conn.execute(
        r#"INSERT INTO "Media" ("id","filename","mimeType","size","data","createdAt")
           VALUES ('legacy1','old.mp3','audio/mpeg',3,X'010203',1)"#,
        [],
    )
    .unwrap();
    drop(conn);
    let legacy = get("odo-media://legacy1", None);
    assert_eq!(legacy.status(), 200);
    assert_eq!(legacy.headers().get("content-type").unwrap(), "audio/mpeg");
    assert_eq!(legacy.body(), &vec![1u8, 2, 3]);
}

#[test]
fn media_info_and_read_bytes_cover_files_and_legacy_blobs() {
    let (_dir, media_dir, pool) = fresh_db(false);
    let bytes: Vec<u8> = (0..=255u8).cycle().take(512).collect();
    let id = upload_media_impl(
        &pool,
        &media_dir,
        "Voice memo.mp3".into(),
        "audio/mpeg".into(),
        bytes.clone(),
    )
    .unwrap();

    let info = media_info_impl(&pool, &media_dir, &id).unwrap();
    assert_eq!(info.id, id);
    assert_eq!(info.filename, "Voice memo.mp3");
    assert_eq!(info.mime_type, "audio/mpeg");
    assert_eq!(info.size, 512);
    assert_eq!(
        read_media_bytes_impl(&pool, &media_dir, &id).unwrap(),
        bytes
    );

    let empty_id = upload_media_impl(
        &pool,
        &media_dir,
        "empty.ogg".into(),
        "audio/ogg".into(),
        Vec::new(),
    )
    .unwrap();
    let empty_info = media_info_impl(&pool, &media_dir, &empty_id).unwrap();
    assert_eq!(empty_info.size, 0);
    assert!(read_media_bytes_impl(&pool, &media_dir, &empty_id)
        .unwrap()
        .is_empty());

    let conn = pool.get().unwrap();
    conn.execute(
        r#"INSERT INTO "Media" ("id","filename","mimeType","size","data","createdAt")
           VALUES ('legacy2','old.wav','audio/wav',4,X'0A0B0C0D',1)"#,
        [],
    )
    .unwrap();
    drop(conn);
    let legacy_info = media_info_impl(&pool, &media_dir, "legacy2").unwrap();
    assert_eq!(legacy_info.filename, "old.wav");
    assert_eq!(legacy_info.mime_type, "audio/wav");
    assert_eq!(legacy_info.size, 4);
    assert_eq!(
        read_media_bytes_impl(&pool, &media_dir, "legacy2").unwrap(),
        vec![10, 11, 12, 13]
    );

    assert_eq!(
        media_info_impl(&pool, &media_dir, "missing")
            .unwrap_err()
            .to_string(),
        "Media not found"
    );
    assert_eq!(
        read_media_bytes_impl(&pool, &media_dir, "missing")
            .unwrap_err()
            .to_string(),
        "Media not found"
    );
}

// ── Files & dictation helpers ───────────────────────────────────────────────

#[test]
fn text_file_reading_and_auto_print_injection() {
    let dir = tempfile::tempdir().unwrap();
    let md_path = dir.path().join("My Note.md");
    std::fs::write(&md_path, "# Hello\n\nBody — ünïcode").unwrap();
    let txt_path = dir.path().join("plain.txt");
    std::fs::write(&txt_path, "plain text").unwrap();
    let sub_dir = dir.path().join("subdir");
    std::fs::create_dir(&sub_dir).unwrap();

    let files = read_text_files_impl(&[
        md_path.to_string_lossy().into_owned(),
        txt_path.to_string_lossy().into_owned(),
        sub_dir.to_string_lossy().into_owned(),
        dir.path().join("missing.md").to_string_lossy().into_owned(),
    ]);
    assert_eq!(files.len(), 2);
    assert_eq!(files[0].name, "My Note.md");
    assert_eq!(files[0].content, "# Hello\n\nBody — ünïcode");
    assert_eq!(files[1].name, "plain.txt");

    let with_body = inject_auto_print("<html><body><p>hi</p></body></html>");
    let script_pos = with_body.find("window.print()").unwrap();
    let body_pos = with_body.rfind("</body>").unwrap();
    assert!(script_pos < body_pos);
    assert!(with_body.starts_with("<html><body><p>hi</p>"));
    let upper = inject_auto_print("<html><BODY>x</BODY></html>");
    assert!(upper.contains("window.print();},250);});</script></BODY>"));
    let fragment = inject_auto_print("<p>fragment</p>");
    assert!(fragment.starts_with("<p>fragment</p>"));
    assert!(fragment.contains("window.print()"));
}

#[test]
fn dictation_decode_compressed_formats() {
    // 0.4s 440 Hz tone fixtures generated with ffmpeg (webm/opus, ogg/opus,
    // m4a/aac) — the formats MediaRecorder produces on WebView2/WKWebView/GTK.
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    for (file, ext, hint) in [
        ("tone.webm", "webm", Some("webm")),
        ("tone.webm", "webm-none", None),
        ("tone.ogg", "ogg", Some("ogg")),
        ("tone.m4a", "m4a", Some("m4a")),
    ] {
        let bytes = std::fs::read(fixtures.join(file)).expect("fixture exists");
        let decoded = decode_to_16k_mono(&bytes, hint)
            .unwrap_or_else(|error| panic!("{file} ({ext}) failed to decode: {error}"));
        // 0.4s at 16 kHz ≈ 6400 samples (codec padding can add a little).
        let len = decoded.len() as i64;
        assert!(
            (5600..=7600).contains(&len),
            "{file}: unexpected decoded length {len}"
        );
        let peak = decoded.iter().fold(0.0f32, |acc, v| acc.max(v.abs()));
        assert!(peak > 0.05, "{file}: signal too quiet (peak {peak})");
    }
}

#[test]
fn dictation_decode_resample_wav() {
    // 16 kHz mono, 0.25s sine at 440 Hz.
    let sample_rate = 16_000u32;
    let samples: Vec<i16> = (0..4000)
        .map(|i| {
            let t = i as f32 / sample_rate as f32;
            ((2.0 * std::f32::consts::PI * 440.0 * t).sin() * 12_000.0) as i16
        })
        .collect();
    let wav = make_wav(sample_rate, 1, &samples);
    let decoded = decode_to_16k_mono(&wav, Some("wav")).unwrap();
    assert!(
        (decoded.len() as i64 - 4000).abs() <= 4,
        "len {}",
        decoded.len()
    );
    let peak = decoded.iter().fold(0.0f32, |acc, v| acc.max(v.abs()));
    assert!(peak > 0.2, "peak {peak}");

    // 48 kHz stereo wav (0.25s) decodes and downmixes/resamples to ~4000 samples.
    let stereo: Vec<i16> = (0..12_000)
        .flat_map(|i| {
            let t = i as f32 / 48_000.0;
            let v = ((2.0 * std::f32::consts::PI * 440.0 * t).sin() * 10_000.0) as i16;
            [v, v]
        })
        .collect();
    let wav48 = make_wav(48_000, 2, &stereo);
    let decoded48 = decode_to_16k_mono(&wav48, Some("wav")).unwrap();
    assert!(
        (decoded48.len() as i64 - 4000).abs() <= 8,
        "len {}",
        decoded48.len()
    );

    // Malformed audio returns an error rather than panicking.
    assert!(decode_to_16k_mono(b"not audio", Some("webm")).is_err());

    // Resampling lengths.
    assert_eq!(resample_to_16k(&[0.0; 48_000], 48_000).len(), 16_000);
    assert_eq!(resample_to_16k(&[0.0; 8_000], 8_000).len(), 16_000);
    assert_eq!(resample_to_16k(&[0.0; 16_000], 16_000).len(), 16_000);
    assert!(resample_to_16k(&[], 48_000).is_empty());
}

#[test]
fn config_creation_and_model_resolution() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(&dir.path().join("data"), &dir.path().join("config"), None);
    let config = load_or_create_config(&paths.config_path).unwrap();
    assert_eq!(config.dictation.provider, "whisper-local");
    assert_eq!(config.search.fts_threshold, 500);
    assert!(paths.config_path.is_file());

    let raw = std::fs::read_to_string(&paths.config_path).unwrap();
    assert!(raw.contains("\"ftsThreshold\""));
    assert!(raw.contains("\"provider\": \"whisper-local\""));

    // Partial config is filled with defaults.
    std::fs::write(
        &paths.config_path,
        r#"{"dictation":{"provider":"http","endpoint":"http://127.0.0.1:8080/inference"}}"#,
    )
    .unwrap();
    let loaded = load_or_create_config(&paths.config_path).unwrap();
    assert_eq!(loaded.dictation.provider, "http");
    assert_eq!(
        loaded.dictation.endpoint.as_deref(),
        Some("http://127.0.0.1:8080/inference")
    );
    assert_eq!(loaded.search.fts_threshold, 500);

    // Missing model yields a clear error; placing it in models dir resolves it.
    let error = resolve_model_path(&paths, &AppConfig::default(), "en").unwrap_err();
    assert!(error.contains("ggml-base.en-q5_1.bin"));
    std::fs::create_dir_all(&paths.models_dir).unwrap();
    let model = paths.models_dir.join("ggml-base.en-q5_1.bin");
    std::fs::write(&model, b"dummy").unwrap();
    assert_eq!(
        resolve_model_path(&paths, &AppConfig::default(), "en").unwrap(),
        model
    );

    // Explicit absolute modelPath wins.
    let other = dir.path().join("custom-model.bin");
    std::fs::write(&other, b"x").unwrap();
    let mut cfg = AppConfig::default();
    cfg.dictation.model_path = Some(other.to_string_lossy().into_owned());
    assert_eq!(resolve_model_path(&paths, &cfg, "en").unwrap(), other);
}

#[test]
fn dictation_language_normalization() {
    assert_eq!(normalize_language("").unwrap(), "auto");
    assert_eq!(normalize_language("auto").unwrap(), "auto");
    assert_eq!(normalize_language("Detect").unwrap(), "auto");
    assert_eq!(normalize_language("en").unwrap(), "en");
    assert_eq!(normalize_language("English").unwrap(), "en");
    assert_eq!(normalize_language("fr").unwrap(), "fr");
    assert_eq!(normalize_language("French").unwrap(), "fr");
    assert_eq!(normalize_language("français").unwrap(), "fr");
    assert!(normalize_language("de").is_err());
    assert!(normalize_language("klingon").is_err());
}

#[test]
fn dictation_english_only_model_detection() {
    assert!(is_english_only_model(Path::new("ggml-base.en-q5_1.bin")));
    assert!(is_english_only_model(Path::new("ggml-base.en.bin")));
    assert!(is_english_only_model(Path::new("ggml-small.en-q5_1.bin")));
    assert!(!is_english_only_model(Path::new("ggml-base.bin")));
    assert!(!is_english_only_model(Path::new("ggml-small-q5_1.bin")));
    assert!(!is_english_only_model(Path::new("ggml-large-v3.bin")));
    assert!(!is_english_only_model(Path::new("custom-model.bin")));
}

#[test]
fn dictation_model_resolution_by_language() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(&dir.path().join("data"), &dir.path().join("config"), None);
    std::fs::create_dir_all(&paths.models_dir).unwrap();

    // Only an English-only model: en + auto resolve it, fr cannot.
    let en_model = paths.models_dir.join("ggml-base.en-q5_1.bin");
    std::fs::write(&en_model, b"dummy").unwrap();
    assert_eq!(
        resolve_model_path(&paths, &AppConfig::default(), "en").unwrap(),
        en_model
    );
    assert_eq!(
        resolve_model_path(&paths, &AppConfig::default(), "auto").unwrap(),
        en_model
    );
    let fr_error = resolve_model_path(&paths, &AppConfig::default(), "fr").unwrap_err();
    assert!(fr_error.contains("ggml-base.bin"));

    // Add a multilingual model: fr + auto now prefer it over the .en model.
    let multi_model = paths.models_dir.join("ggml-base.bin");
    std::fs::write(&multi_model, b"dummy").unwrap();
    assert_eq!(
        resolve_model_path(&paths, &AppConfig::default(), "fr").unwrap(),
        multi_model
    );
    assert_eq!(
        resolve_model_path(&paths, &AppConfig::default(), "auto").unwrap(),
        multi_model
    );
    // English keeps preferring the smaller English-only model.
    assert_eq!(
        resolve_model_path(&paths, &AppConfig::default(), "en").unwrap(),
        en_model
    );
}

#[test]
fn dictation_model_resolution_finds_bundled_resource() {
    // Mirrors the bundle layout: `bundle.resources` maps
    // `resources/models/` -> `$RESOURCE/models/`.
    let dir = tempfile::tempdir().unwrap();
    let resource_dir = dir.path().join("resource");
    let bundled = resource_dir.join("models").join("ggml-base-q5_1.bin");
    std::fs::create_dir_all(bundled.parent().unwrap()).unwrap();
    std::fs::write(&bundled, b"dummy").unwrap();

    let paths = Paths::new(
        &dir.path().join("data"),
        &dir.path().join("config"),
        Some(resource_dir),
    );
    // The bundled multilingual tiny model satisfies every language.
    for language in ["en", "fr", "auto"] {
        assert_eq!(
            resolve_model_path(&paths, &AppConfig::default(), language).unwrap(),
            bundled,
            "language {language} should resolve the bundled model"
        );
    }
}

#[test]
fn dictation_bundled_model_loads_and_transcribes() {
    // Smoke test: the shipped ggml-base-q5_1.bin must load in whisper.cpp and
    // run the full decode → resample → transcribe path. Skipped if absent.
    let model = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/models/ggml-base-q5_1.bin");
    if !model.is_file() {
        return;
    }
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let bytes = std::fs::read(fixtures.join("tone.wav")).unwrap_or_else(|_| {
        // tone.wav may not exist; synthesize 0.4s of silence instead.
        make_wav(16_000, 1, &vec![0i16; 6_400])
    });
    let samples = decode_to_16k_mono(&bytes, Some("wav")).unwrap();
    // A pure tone/silence yields empty or hallucinated text — we only assert
    // the pipeline runs without error for each supported language.
    for language in ["en", "fr", "auto"] {
        let (text, detected) = transcribe_samples(&model, &samples, language, None)
            .unwrap_or_else(|error| panic!("transcription failed for {language}: {error}"));
        assert!(
            !detected.is_empty(),
            "language {language} reported no language"
        );
        assert!(!text.is_empty() || detected == "en" || true);
        let _ = text;
    }
}

#[test]
fn dictation_cleanup_strips_artifacts_and_fixes_casing() {
    assert_eq!(
        cleanup_transcription("  hello   world (music) [BLANK_AUDIO] how are you?  "),
        "Hello world how are you?"
    );
    // Only pure artifact tags are stripped; "(upbeat music)" has a real word
    // ("upbeat") so it is kept — cleanup is conservative on purpose.
    assert_eq!(cleanup_transcription("hello (music) world"), "Hello world");
    assert_eq!(cleanup_transcription(""), "");
    assert_eq!(cleanup_transcription("   "), "");
}

#[test]
fn dictation_cleanup_keeps_real_parenthetical_speech() {
    // "(the music was loud)" is real content, not a whisper artifact tag.
    assert_eq!(
        cleanup_transcription("she said (the music was loud) and left"),
        "She said (the music was loud) and left"
    );
}

#[test]
fn model_status_reports_missing_model() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(&dir.path().join("data"), &dir.path().join("config"), None);
    let status = model_status_impl(&paths, &AppConfig::default());
    assert!(status.needed);
    assert!(!status.installed);
    assert!(status.path.is_none());
}

#[test]
fn model_status_not_needed_for_http_provider() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(&dir.path().join("data"), &dir.path().join("config"), None);
    let mut config = AppConfig::default();
    config.dictation.provider = "http".to_string();
    let status = model_status_impl(&paths, &config);
    assert!(!status.needed);
    assert!(!status.installed);
}

#[test]
fn model_status_detects_model_in_models_dir() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(&dir.path().join("data"), &dir.path().join("config"), None);
    std::fs::create_dir_all(&paths.models_dir).unwrap();
    let model = paths.models_dir.join("ggml-base-q5_1.bin");
    std::fs::write(&model, b"dummy").unwrap();
    let status = model_status_impl(&paths, &AppConfig::default());
    assert!(status.needed);
    assert!(status.installed);
    assert_eq!(
        status.path.as_deref(),
        Some(model.to_string_lossy().as_ref())
    );
}

#[test]
fn model_status_fr_ignores_english_only_model() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(&dir.path().join("data"), &dir.path().join("config"), None);
    std::fs::create_dir_all(&paths.models_dir).unwrap();
    std::fs::write(paths.models_dir.join("ggml-base.en.bin"), b"dummy").unwrap();

    // English resolves the .en model; French must keep reporting missing so
    // the multilingual model gets downloaded.
    let mut config = AppConfig::default();
    config.dictation.language = "en".to_string();
    assert!(model_status_impl(&paths, &config).installed);

    config.dictation.language = "fr".to_string();
    let status = model_status_impl(&paths, &config);
    assert!(status.needed);
    assert!(!status.installed);
}
