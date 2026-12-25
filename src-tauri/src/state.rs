use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};

use serde::{Deserialize, Serialize};

use crate::db::DbPool;
use crate::error::AppResult;
use crate::models::GraphDataResponse;

/// Every filesystem location the app touches. Everything lives under the
/// per-app `odo/` directories.
#[derive(Debug, Clone)]
pub struct Paths {
    /// `{app_data_dir}/odo` — database, media, exports, models.
    pub data_dir: PathBuf,
    /// `{app_data_dir}/odo/odo-notes.db`.
    pub db_path: PathBuf,
    /// `{app_data_dir}/odo/media`.
    pub media_dir: PathBuf,
    /// `{app_data_dir}/odo/exports`.
    pub exports_dir: PathBuf,
    /// `{app_data_dir}/odo/models`.
    pub models_dir: PathBuf,
    /// `{app_config_dir}/odo/config.json`.
    pub config_path: PathBuf,
    /// Tauri resource directory (for bundled whisper models).
    pub resource_dir: Option<PathBuf>,
}

impl Paths {
    pub fn new(app_data_dir: &Path, app_config_dir: &Path, resource_dir: Option<PathBuf>) -> Self {
        let data_dir = app_data_dir.join("odo");
        let media_dir = data_dir.join("media");
        let exports_dir = data_dir.join("exports");
        let models_dir = data_dir.join("models");
        let db_path = data_dir.join("odo-notes.db");
        let config_path = app_config_dir.join("odo").join("config.json");
        Self {
            data_dir,
            db_path,
            media_dir,
            exports_dir,
            models_dir,
            config_path,
            resource_dir,
        }
    }

    pub fn ensure_dirs(&self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        std::fs::create_dir_all(&self.media_dir)?;
        std::fs::create_dir_all(&self.exports_dir)?;
        std::fs::create_dir_all(&self.models_dir)?;
        if let Some(parent) = self.config_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct AppConfig {
    pub dictation: DictationConfig,
    pub search: SearchConfig,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            dictation: DictationConfig::default(),
            search: SearchConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct DictationConfig {
    /// `"whisper-local"` (default, offline whisper.cpp) or `"http"`.
    pub provider: String,
    /// Optional path to a whisper.cpp GGML model file.
    pub model_path: Option<String>,
    /// Endpoint for the HTTP provider (e.g. whisper.cpp server `/inference`).
    pub endpoint: Option<String>,
    /// Optional bearer/API key for the HTTP provider (stored in plaintext).
    pub api_key: Option<String>,
    /// Default dictation language: `"en"`, `"fr"`, or `"auto"`.
    pub language: String,
    /// Optional whisper `initial_prompt` — vocabulary/style hints that bias
    /// spelling and proper nouns (e.g. "Odo Notes, Marie-Dolores, Québec").
    pub prompt: Option<String>,
    /// Preload the whisper model into memory at app start so the first
    /// dictation is fast. Costs ~1 GB RAM once a model is loaded.
    pub preload: bool,
}

impl Default for DictationConfig {
    fn default() -> Self {
        Self {
            provider: "whisper-local".to_string(),
            model_path: None,
            endpoint: None,
            api_key: None,
            language: "auto".to_string(),
            prompt: None,
            preload: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchConfig {
    /// Note count at which the UI routes the search box through FTS5.
    pub fts_threshold: i64,
}

impl Default for SearchConfig {
    fn default() -> Self {
        Self { fts_threshold: 500 }
    }
}

/// Load `config.json`, writing the defaults on first launch. A corrupted file
/// falls back to defaults rather than preventing the app from starting.
pub fn load_or_create_config(path: &Path) -> AppResult<AppConfig> {
    if path.exists() {
        match std::fs::read_to_string(path) {
            Ok(raw) => match serde_json::from_str::<AppConfig>(&raw) {
                Ok(config) => return Ok(config),
                Err(error) => {
                    eprintln!(
                        "config.json could not be parsed ({error}); using defaults: {}",
                        path.display()
                    );
                    return Ok(AppConfig::default());
                }
            },
            Err(error) => {
                eprintln!("Could not read config.json ({error}); using defaults");
                return Ok(AppConfig::default());
            }
        }
    }

    let config = AppConfig::default();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(&config)?;
    std::fs::write(path, format!("{json}\n"))?;
    Ok(config)
}

pub struct AppState {
    pub pool: DbPool,
    pub config: RwLock<AppConfig>,
    pub paths: Paths,
    graph_cache: Mutex<Option<GraphDataResponse>>,
}

impl AppState {
    pub fn new(pool: DbPool, config: AppConfig, paths: Paths) -> Self {
        Self {
            pool,
            config: RwLock::new(config),
            paths,
            graph_cache: Mutex::new(None),
        }
    }

    pub fn config_snapshot(&self) -> AppConfig {
        self.config
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    pub fn cached_graph(&self) -> Option<GraphDataResponse> {
        self.graph_cache.lock().ok().and_then(|g| g.clone())
    }

    pub fn store_graph(&self, graph: GraphDataResponse) {
        if let Ok(mut guard) = self.graph_cache.lock() {
            *guard = Some(graph);
        }
    }

    /// Called after any mutation that can change titles/content/links so the
    /// memoized graph is rebuilt on next request.
    pub fn invalidate_graph(&self) {
        if let Ok(mut guard) = self.graph_cache.lock() {
            *guard = None;
        }
    }
}
