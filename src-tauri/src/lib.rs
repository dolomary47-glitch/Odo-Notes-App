mod activity;
mod commands;
mod db;
mod error;
mod ids;
mod links;
mod models;
mod schema;
mod search;
mod state;
#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};

use tauri::Manager;

use crate::commands::{
    dictation, files, folders, graph, media, model_install, notes, stats, tags, versions,
};
use crate::state::{load_or_create_config, AppState, Paths};

/// On first launch, copy a legacy `custom.db` shipped beside the executable
/// (or pointed to by `ODO_LEGACY_DB`) into the canonical data path. The
/// migration step then backs it up before applying additive migrations.
fn import_legacy_if_needed(db_path: &Path) {
    if db_path.exists() {
        return;
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_path) = std::env::var("ODO_LEGACY_DB") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("custom.db"));
            candidates.push(dir.join("db").join("custom.db"));
            candidates.push(dir.join("resources").join("custom.db"));
        }
    }
    for candidate in candidates {
        if candidate.is_file() {
            if let Some(parent) = db_path.parent() {
                if let Err(error) = std::fs::create_dir_all(parent) {
                    eprintln!("Could not create database directory: {error}");
                    return;
                }
            }
            match std::fs::copy(&candidate, db_path) {
                Ok(_) => {
                    eprintln!(
                        "Imported legacy database {} -> {}",
                        candidate.display(),
                        db_path.display()
                    );
                }
                Err(error) => {
                    eprintln!(
                        "Failed to import legacy database {}: {error}",
                        candidate.display()
                    );
                }
            }
            break;
        }
    }
}

/// Platform-aware PDF print preview helper is exposed through `files_open_print_preview`
/// (HTML written to `{data_dir}/odo/exports` and opened in the system browser).

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    builder
        // WebKitGTK (Linux) denies getUserMedia unless the app answers the
        // permission-request signal; grant microphone access for dictation.
        .on_permission_request(|_webview, kind| {
            use tauri::webview::{PermissionKind, PermissionResponse};
            match kind {
                PermissionKind::Microphone => PermissionResponse::Allow,
                _ => PermissionResponse::Default,
            }
        })
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_log::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .register_uri_scheme_protocol("odo-media", |ctx, request| {
            let state = ctx.app_handle().state::<AppState>();
            media::protocol_response(&state.pool, &state.paths.media_dir, &request)
        })
        .setup(|app| {
            let data_base = app.path().data_dir()?;
            let config_base = app.path().config_dir()?;
            let resource_dir = app.path().resource_dir().ok();
            let paths = Paths::new(&data_base, &config_base, resource_dir);
            paths.ensure_dirs()?;

            import_legacy_if_needed(&paths.db_path);

            let config = load_or_create_config(&paths.config_path).map_err(|e| e.to_string())?;
            let report = db::initialize(
                &paths.db_path,
                &paths.media_dir,
                db::InitOptions {
                    seed_welcome: true,
                    now_ms: None,
                },
            )
            .map_err(|e| e.to_string())?;
            if let Some(backup) = &report.backup_path {
                eprintln!("Database backup written to {}", backup.display());
            }
            if !report.applied.is_empty() {
                eprintln!("Applied migrations: {}", report.applied.join(", "));
            }
            let pool = db::open_pool(&paths.db_path).map_err(|e| e.to_string())?;
            // Preload the whisper model(s) in the background so the first
            // dictation doesn't block on a multi-hundred-MB model load.
            let warmup_paths = paths.clone();
            let warmup_config = config.clone();
            std::thread::spawn(move || {
                commands::dictation::warmup_dictation_models(&warmup_paths, &warmup_config);
            });
            app.manage(AppState::new(pool, config, paths));

            // WebKitGTK ships with `enable-media-stream` off, so getUserMedia
            // never even reaches the permission handler without this.
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.with_webview(|webview| {
                    use webkit2gtk::{SettingsExt, WebViewExt};
                    if let Some(settings) = webview.inner().settings() {
                        settings.set_enable_media_stream(true);
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            files::config_get,
            notes::notes_list,
            notes::notes_create,
            notes::notes_get,
            notes::notes_update,
            notes::notes_delete,
            notes::notes_restore,
            notes::notes_bulk_delete,
            notes::notes_reorder,
            notes::note_tags_list,
            notes::note_tags_add,
            notes::note_tags_remove,
            notes::search_notes,
            folders::folders_list,
            folders::folders_create,
            folders::folders_update,
            folders::folders_delete,
            tags::tags_list,
            tags::tags_create,
            tags::tags_update,
            tags::tags_delete,
            graph::graph_data,
            graph::backlinks_list,
            stats::stats_activity,
            versions::versions_list,
            versions::versions_create,
            versions::versions_get,
            versions::versions_delete,
            versions::versions_restore,
            media::media_upload,
            media::media_info,
            media::media_read,
            dictation::dictation_transcribe,
            model_install::dictation_model_status,
            model_install::dictation_model_install,
            files::files_read_text,
            files::files_write_text,
            files::files_read_bytes,
            files::files_open_print_preview,
            files::window_set_title,
            files::window_set_theme,
            files::open_external_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
