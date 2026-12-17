use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;
use rusqlite::params;

use crate::db::DbPool;
use crate::error::{AppError, AppResult};
use crate::models::{
    ms_to_iso, ts_col, BacklinkDto, BacklinksResponse, GhostDto, GraphDataResponse, GraphEdgeDto,
    GraphFolderDto, GraphNodeDto,
};

fn wiki_link_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\[\[([^\[\]\n]+?)\]\]").expect("valid wikilink regex"))
}

/// Extract the trimmed targets of all `[[wiki links]]` in content.
pub fn extract_wikilinks(content: &str) -> Vec<String> {
    wiki_link_regex()
        .captures_iter(content)
        .filter_map(|cap| {
            let target = cap[1].trim();
            if target.is_empty() {
                None
            } else {
                Some(target.to_string())
            }
        })
        .collect()
}

fn excerpt_from_content(content: &str, lower_content: &str, idx: usize) -> String {
    let byte_len = content.len();
    let lower_len = lower_content.len();
    if idx > byte_len || idx > lower_len {
        return String::new();
    }
    let line_start = lower_content[..idx].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let line_end = lower_content[idx..]
        .find('\n')
        .map(|i| idx + i)
        .unwrap_or(lower_len);
    let (start, end) = if content.is_char_boundary(line_start)
        && content.is_char_boundary(line_end.min(byte_len))
    {
        (line_start, line_end.min(byte_len))
    } else {
        (0, byte_len)
    };
    let line = content[start..end].trim();
    if line.chars().count() > 140 {
        let truncated: String = line.chars().take(140).collect();
        format!("{truncated}…")
    } else {
        line.to_string()
    }
}

/// Backlinks: every non-trashed note (other than this one) whose content
/// contains `[[Title]]` case-insensitively (mirrors the REST backlinks route).
pub fn backlinks_impl(pool: &DbPool, note_id: &str) -> AppResult<BacklinksResponse> {
    let conn = pool.get()?;
    let head: Option<(String,)> = conn
        .query_row(
            r#"SELECT "title" FROM "Note" WHERE "id" = ?1"#,
            params![note_id],
            |row| Ok((row.get::<_, String>(0)?,)),
        )
        .ok();
    let title = head
        .map(|(t,)| t)
        .ok_or_else(|| AppError::msg("Note not found"))?;

    let raw_title = title.trim();
    if raw_title.is_empty() {
        return Ok(BacklinksResponse {
            backlinks: Vec::new(),
            title,
        });
    }

    let needle = format!("[[{raw_title}]]").to_lowercase();
    let mut stmt = conn.prepare(
        r#"
        SELECT "id", "title", "content", "accentColor", "updatedAt"
        FROM "Note"
        WHERE "isTrashed" = 0 AND "id" != ?1
        ORDER BY "updatedAt" DESC
        "#,
    )?;
    let candidates = stmt
        .query_map(params![note_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                ts_col(row, 4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut backlinks = Vec::new();
    for (id, c_title, content, accent_color, updated_at) in candidates {
        let lower_content = content.to_lowercase();
        if let Some(idx) = lower_content.find(&needle) {
            backlinks.push(BacklinkDto {
                id,
                title: c_title,
                excerpt: excerpt_from_content(&content, &lower_content, idx),
                accent_color,
                updated_at: ms_to_iso(updated_at),
            });
        }
    }

    Ok(BacklinksResponse { backlinks, title })
}

struct GraphNoteRow {
    id: String,
    title: String,
    content: String,
    accent_color: Option<String>,
    folder_id: Option<String>,
    word_count: i64,
    is_favorite: bool,
    updated_at: i64,
}

/// Knowledge graph: non-trashed notes as nodes, `[[wiki links]]` as edges,
/// unresolved links become ghost nodes (mirrors `/api/graph` exactly).
pub fn build_graph(pool: &DbPool) -> AppResult<GraphDataResponse> {
    let conn = pool.get()?;

    let notes = {
        let mut stmt = conn.prepare(
            r#"
            SELECT "id", "title", "content", "accentColor", "folderId",
                   "wordCount", "isFavorite", "updatedAt"
            FROM "Note"
            WHERE "isTrashed" = 0
            ORDER BY "updatedAt" DESC
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(GraphNoteRow {
                id: row.get(0)?,
                title: row.get(1)?,
                content: row.get(2)?,
                accent_color: row.get(3)?,
                folder_id: row.get(4)?,
                word_count: row.get(5)?,
                is_favorite: row.get::<_, i64>(6)? != 0,
                updated_at: ts_col(row, 7)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let folders = {
        let mut stmt = conn.prepare(
            r#"SELECT "id", "name", "color" FROM "Folder" ORDER BY "createdAt" ASC"#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(GraphFolderDto {
                id: row.get(0)?,
                name: row.get(1)?,
                color: row.get(2)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let mut title_to_id: HashMap<String, String> = HashMap::new();
    for n in &notes {
        let key = n.title.trim().to_lowercase();
        if !key.is_empty() && !title_to_id.contains_key(&key) {
            title_to_id.insert(key, n.id.clone());
        }
    }

    let mut edge_set: HashSet<String> = HashSet::new();
    let mut edges: Vec<GraphEdgeDto> = Vec::new();
    let mut degrees: HashMap<String, i64> = HashMap::new();

    // Preserve first-seen insertion order like the JS Map.
    let mut ghost_order: Vec<(String, String, i64)> = Vec::new(); // (key, rawTitle, degree)
    let mut ghost_index: HashMap<String, usize> = HashMap::new();

    for n in &notes {
        if n.title.trim().is_empty() || n.content.is_empty() {
            continue;
        }
        for raw_target in extract_wikilinks(&n.content) {
            let key = raw_target.to_lowercase();
            if key.is_empty() {
                continue;
            }
            if let Some(target_id) = title_to_id.get(&key) {
                // Ignore self-links.
                if target_id == &n.id {
                    continue;
                }
                let mut pair = [n.id.as_str(), target_id.as_str()];
                pair.sort();
                let pair_key = format!("{}→{}", pair[0], pair[1]);
                if edge_set.contains(&pair_key) {
                    continue;
                }
                edge_set.insert(pair_key);
                edges.push(GraphEdgeDto {
                    source: n.id.clone(),
                    target: target_id.clone(),
                });
                *degrees.entry(n.id.clone()).or_insert(0) += 1;
                *degrees.entry(target_id.clone()).or_insert(0) += 1;
            } else {
                // Unresolved target — ghost node. Degree counts every occurrence.
                match ghost_index.get(&key) {
                    Some(&i) => ghost_order[i].2 += 1,
                    None => {
                        ghost_index.insert(key.clone(), ghost_order.len());
                        ghost_order.push((key.clone(), raw_target.clone(), 1));
                    }
                }

                let ghost_id = format!("ghost:{key}");
                let mut pair = [n.id.as_str(), ghost_id.as_str()];
                pair.sort();
                let pair_key = format!("{}→{}", pair[0], pair[1]);
                if !edge_set.contains(&pair_key) {
                    edge_set.insert(pair_key);
                    edges.push(GraphEdgeDto {
                        source: n.id.clone(),
                        target: ghost_id,
                    });
                    *degrees.entry(n.id.clone()).or_insert(0) += 1;
                }
            }
        }
    }

    let ghosts: Vec<GhostDto> = ghost_order
        .into_iter()
        .map(|(key, title, degree)| GhostDto {
            id: format!("ghost:{key}"),
            title,
            degree,
        })
        .collect();

    let nodes: Vec<GraphNodeDto> = notes
        .iter()
        .map(|n| GraphNodeDto {
            id: n.id.clone(),
            title: n.title.clone(),
            folder_id: n.folder_id.clone(),
            accent_color: n.accent_color.clone(),
            is_favorite: n.is_favorite,
            word_count: n.word_count,
            updated_at: ms_to_iso(n.updated_at),
            degree: degrees.get(&n.id).copied().unwrap_or(0),
        })
        .collect();

    Ok(GraphDataResponse {
        nodes,
        edges,
        ghosts,
        folders,
    })
}
