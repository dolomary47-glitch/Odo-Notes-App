use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager, State};

use crate::models::MarkdownFileDto;
use crate::state::{AppConfig, AppState};

pub const MAX_PRINT_EXPORTS_KEPT: usize = 20;

fn read_text_file(path: &Path) -> Option<MarkdownFileDto> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    let content = String::from_utf8_lossy(&bytes).into_owned();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Untitled".to_string());
    Some(MarkdownFileDto { name, content })
}

pub fn read_text_files_impl(paths: &[String]) -> Vec<MarkdownFileDto> {
    paths
        .iter()
        .filter_map(|path| read_text_file(Path::new(path)))
        .collect()
}

fn sanitize_export_name(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ' ' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('-').trim();
    if trimmed.is_empty() {
        "note".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

/// Add an auto-print script to the printable HTML so the browser's
/// print/PDF dialog opens as soon as the preview loads.
pub fn inject_auto_print(html: &str) -> String {
    const SCRIPT: &str = "<script>window.addEventListener('load',function(){setTimeout(function(){window.print();},250);});</script>";
    if let Some(idx) = html.rfind("</body>") {
        let mut out = String::with_capacity(html.len() + SCRIPT.len());
        out.push_str(&html[..idx]);
        out.push_str(SCRIPT);
        out.push_str(&html[idx..]);
        out
    } else if let Some(idx) = html.rfind("</BODY>") {
        let mut out = String::with_capacity(html.len() + SCRIPT.len());
        out.push_str(&html[..idx]);
        out.push_str(SCRIPT);
        out.push_str(&html[idx..]);
        out
    } else {
        format!("{html}{SCRIPT}")
    }
}

fn prune_old_exports(exports_dir: &Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(exports_dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("html") {
                let modified = entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(UNIX_EPOCH);
                Some((modified, path))
            } else {
                None
            }
        })
        .collect();
    if files.len() <= keep {
        return;
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in files.into_iter().skip(keep) {
        let _ = std::fs::remove_file(path);
    }
}

pub fn open_print_preview_impl(
    exports_dir: &Path,
    title: &str,
    html: &str,
) -> Result<PathBuf, String> {
    std::fs::create_dir_all(exports_dir).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let safe_title = sanitize_export_name(title);
    let path = exports_dir.join(format!("odo-export-{safe_title}-{stamp}.html"));
    let printable = inject_auto_print(html);
    std::fs::write(&path, printable).map_err(|e| e.to_string())?;
    tauri_plugin_opener::open_path(&path, None::<&str>).map_err(|e| e.to_string())?;
    prune_old_exports(exports_dir, MAX_PRINT_EXPORTS_KEPT);
    Ok(path)
}

// ── Tauri commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn config_get(state: State<'_, AppState>) -> Result<AppConfig, String> {
    Ok(state.config_snapshot())
}

#[tauri::command]
pub async fn files_read_text(paths: Vec<String>) -> Result<Vec<MarkdownFileDto>, String> {
    tauri::async_runtime::spawn_blocking(move || read_text_files_impl(&paths))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn files_write_text(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let target = PathBuf::from(&path);
        if let Some(parent) = target.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
        }
        std::fs::write(&target, contents).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn files_read_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || std::fs::read(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn files_open_print_preview(
    state: State<'_, AppState>,
    title: String,
    html: String,
) -> Result<(), String> {
    let exports_dir = state.paths.exports_dir.clone();
    tauri::async_runtime::spawn_blocking(move || open_print_preview_impl(&exports_dir, &title, &html))
        .await
        .map_err(|e| e.to_string())?
        .map(|_| ())
}

#[tauri::command]
pub async fn window_set_title(app: AppHandle, title: String) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window.set_title(&title).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn window_set_theme(app: AppHandle, theme: String) -> Result<(), String> {
    let parsed = match theme.as_str() {
        "dark" => tauri::Theme::Dark,
        "light" => tauri::Theme::Light,
        _ => return Ok(()),
    };
    if let Some(window) = app.get_webview_window("main") {
        window
            .set_theme(Some(parsed))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")) {
        return Err("Unsupported URL scheme".to_string());
    }
    tauri_plugin_opener::open_url(trimmed, None::<&str>).map_err(|e| e.to_string())
}
