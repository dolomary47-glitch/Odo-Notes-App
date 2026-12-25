use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;

use crate::commands::dictation::{normalize_language, resolve_model_path, warmup_dictation_models};
use crate::state::{AppConfig, AppState, Paths};

/// Whisper model fetched on first launch when no local model resolves.
/// `ggml-base-q5_1.bin` (~57 MB) covers auto/en/fr dictation and matches what
/// used to be bundled as a Tauri resource.
pub const DEFAULT_MODEL_FILE: &str = "ggml-base-q5_1.bin";
const MODEL_URL: &str =
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin";

/// Providers that transcribe remotely never need a local model file.
fn provider_needs_local_model(provider: &str) -> bool {
    !matches!(
        provider.trim().to_ascii_lowercase().as_str(),
        "http" | "whisper-http" | "zai-asr"
    )
}

static INSTALLING: AtomicBool = AtomicBool::new(false);

/// Resets the in-progress guard however `install_model` returns.
struct InstallGuard;
impl Drop for InstallGuard {
    fn drop(&mut self) {
        INSTALLING.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    /// Local whisper provider is configured, so a model file is required.
    pub needed: bool,
    /// `resolve_model_path` found a usable model (config, env, models dir,
    /// resources, or beside the executable).
    pub installed: bool,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProgress {
    /// `"downloading" | "verifying" | "done"`.
    pub phase: String,
    pub received_bytes: u64,
    pub total_bytes: u64,
}

/// Pure status check — no Tauri `State`, so tests can drive it with tempdirs.
pub fn model_status_impl(paths: &Paths, config: &AppConfig) -> ModelStatus {
    let needed = provider_needs_local_model(&config.dictation.provider);
    let language = normalize_language(&config.dictation.language).unwrap_or("auto");
    match resolve_model_path(paths, config, language) {
        Ok(path) => ModelStatus {
            needed,
            installed: true,
            path: Some(path.to_string_lossy().into_owned()),
        },
        Err(_) => ModelStatus {
            needed,
            installed: false,
            path: None,
        },
    }
}

#[tauri::command]
pub fn dictation_model_status(state: State<'_, AppState>) -> ModelStatus {
    model_status_impl(&state.paths, &state.config_snapshot())
}

fn report(
    on_progress: &tauri::ipc::Channel<ModelProgress>,
    phase: &str,
    received: u64,
    total: u64,
) {
    // A closed channel (webview gone) must not fail the download.
    let _ = on_progress.send(ModelProgress {
        phase: phase.to_string(),
        received_bytes: received,
        total_bytes: total,
    });
}

async fn download_model(
    response: &mut reqwest::Response,
    tmp: &Path,
    total: u64,
    on_progress: &tauri::ipc::Channel<ModelProgress>,
) -> Result<u64, String> {
    let mut file = std::fs::File::create(tmp)
        .map_err(|error| format!("Could not create model file: {error}"))?;
    let mut received: u64 = 0;
    let mut last_report = Instant::now() - Duration::from_millis(250);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("Download interrupted: {error}"))?
    {
        file.write_all(&chunk)
            .map_err(|error| format!("Could not write model file: {error}"))?;
        received += chunk.len() as u64;
        if last_report.elapsed() >= Duration::from_millis(200) {
            last_report = Instant::now();
            report(on_progress, "downloading", received, total);
        }
    }
    file.sync_all()
        .map_err(|error| format!("Could not flush model file: {error}"))?;
    Ok(received)
}

async fn install_model(
    state: &AppState,
    on_progress: &tauri::ipc::Channel<ModelProgress>,
) -> Result<ModelStatus, String> {
    let paths = state.paths.clone();
    let config = state.config_snapshot();

    // The status check may be stale — another path could have installed it.
    let status = model_status_impl(&paths, &config);
    if status.installed {
        return Ok(status);
    }

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .user_agent("odo-notes")
        .build()
        .map_err(|error| format!("Could not create HTTP client: {error}"))?;

    report(on_progress, "downloading", 0, 0);
    let mut response = client
        .get(MODEL_URL)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|error| format!("Could not download speech model: {error}"))?;
    let total = response.content_length().unwrap_or(0);

    std::fs::create_dir_all(&paths.models_dir)
        .map_err(|error| format!("Could not create models directory: {error}"))?;
    let dest = paths.models_dir.join(DEFAULT_MODEL_FILE);
    let tmp = paths.models_dir.join(format!("{DEFAULT_MODEL_FILE}.part"));

    let received = match download_model(&mut response, &tmp, total, on_progress).await {
        Ok(received) => received,
        Err(error) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(error);
        }
    };

    report(on_progress, "verifying", received, total);
    if total > 0 && received != total {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!(
            "Download incomplete: received {received} of {total} bytes"
        ));
    }
    // A concurrent install may have landed the file while we downloaded.
    if dest.is_file() {
        let _ = std::fs::remove_file(&tmp);
        return Ok(model_status_impl(&paths, &config));
    }
    if let Err(error) = std::fs::rename(&tmp, &dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Could not install model file: {error}"));
    }

    report(on_progress, "done", received, total);
    // Warm the whisper state in the background so first dictation stays fast.
    let warmup_paths = paths.clone();
    let warmup_config = config.clone();
    std::thread::spawn(move || {
        warmup_dictation_models(&warmup_paths, &warmup_config);
    });
    Ok(model_status_impl(&paths, &config))
}

#[tauri::command]
pub async fn dictation_model_install(
    state: State<'_, AppState>,
    on_progress: tauri::ipc::Channel<ModelProgress>,
) -> Result<ModelStatus, String> {
    if INSTALLING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("Model installation already in progress".to_string());
    }
    let _guard = InstallGuard;
    install_model(state.inner(), &on_progress).await
}
