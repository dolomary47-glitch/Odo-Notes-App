use std::collections::HashMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use percent_encoding::percent_decode_str;
use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::codecs::registry::CodecRegistry;
use symphonia::core::common::Tier;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia_opus::OpusDecoder;
use tauri::State;
use whisper_rs::{
    get_lang_str, FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters,
    WhisperState,
};

use crate::models::{count_words, DictationResponseDto};
use crate::state::{AppConfig, AppState, Paths};

pub const MAX_AUDIO_BYTES: usize = 25 * 1024 * 1024; // 25 MB ≈ ~20 min of compressed speech
const TARGET_SAMPLE_RATE: u32 = 16_000;

/// English-only Whisper models (`ggml-*.en*.bin`) can only transcribe English.
const ENGLISH_MODEL_NAMES: &[&str] = &[
    "ggml-base.en-q5_1.bin",
    "ggml-base.en.bin",
    "ggml-small.en-q5_1.bin",
    "ggml-small.en.bin",
    "ggml-tiny.en-q5_1.bin",
    "ggml-tiny.en.bin",
];
/// Multilingual Whisper models — required for French and preferred for auto-detect.
/// `ggml-base-q5_1.bin` (~57 MB) is downloaded to the app-data models dir on
/// first launch (`dictation_model_install`) rather than bundled.
const MULTILINGUAL_MODEL_NAMES: &[&str] = &[
    // large-v3-turbo: near-large-v3 accuracy at ~8x realtime on CPU.
    "ggml-large-v3-turbo-q5_0.bin",
    "ggml-large-v3-turbo-q8_0.bin",
    "ggml-large-v3-turbo.bin",
    "ggml-base-q5_1.bin",
    "ggml-base.bin",
    "ggml-small-q5_1.bin",
    "ggml-small.bin",
    "ggml-medium.bin",
    "ggml-large-v3.bin",
    "ggml-tiny-q5_1.bin",
    "ggml-tiny.bin",
];

/// Normalize the `x-language` header / config value to `"en"`, `"fr"`, or `"auto"`.
pub fn normalize_language(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "auto" | "detect" => Ok("auto"),
        "en" | "eng" | "english" => Ok("en"),
        "fr" | "fra" | "fre" | "french" | "français" => Ok("fr"),
        other => Err(format!(
            "Unknown dictation language \"{other}\" (expected en, fr, or auto)"
        )),
    }
}

/// True for English-only GGML model filenames such as `ggml-base.en-q5_1.bin`.
pub fn is_english_only_model(path: &Path) -> bool {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    name.contains(".en-") || name.contains(".en.")
}

fn request_header(request: &tauri::ipc::Request<'_>, name: &str) -> String {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string()
}

fn extension_hint(filename: &str) -> Option<String> {
    filename
        .rsplit_once('.')
        .map(|(_, ext)| ext.trim().to_ascii_lowercase())
        .filter(|ext| {
            !ext.is_empty() && ext.len() <= 8 && ext.chars().all(|c| c.is_ascii_alphanumeric())
        })
}

/// Locate the whisper.cpp model file. Order: explicit config path, env var,
/// app-data models folder, bundled resources, beside the executable.
/// `language` shapes auto-discovery: `"fr"` only considers multilingual
/// models, `"auto"` prefers multilingual, `"en"` keeps the English-first order.
pub fn resolve_model_path(
    paths: &Paths,
    config: &AppConfig,
    language: &str,
) -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let config_dir = paths.config_path.parent().map(|p| p.to_path_buf());

    if let Some(model_path) = config
        .dictation
        .model_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let raw = PathBuf::from(model_path);
        if raw.is_absolute() {
            candidates.push(raw);
        } else {
            if let Some(dir) = &config_dir {
                candidates.push(dir.join(&raw));
            }
            candidates.push(paths.data_dir.join(&raw));
            candidates.push(paths.models_dir.join(&raw));
            if let Some(resource) = &paths.resource_dir {
                candidates.push(resource.join(&raw));
            }
            candidates.push(raw);
        }
    }

    if let Ok(env_path) = std::env::var("WHISPER_MODEL_PATH") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }

    let names: Vec<&str> = match language {
        // French requires a multilingual model — English-only models cannot
        // transcribe it, so they are not even considered.
        "fr" => MULTILINGUAL_MODEL_NAMES.to_vec(),
        // Auto-detect needs a multilingual model to work; prefer one but keep
        // English-only models as a fallback (they still transcribe English).
        "auto" => MULTILINGUAL_MODEL_NAMES
            .iter()
            .chain(ENGLISH_MODEL_NAMES.iter())
            .copied()
            .collect(),
        _ => ENGLISH_MODEL_NAMES
            .iter()
            .chain(MULTILINGUAL_MODEL_NAMES.iter())
            .copied()
            .collect(),
    };

    for name in &names {
        candidates.push(paths.models_dir.join(name));
    }
    if let Some(resource) = &paths.resource_dir {
        for name in &names {
            candidates.push(resource.join("models").join(name));
            candidates.push(resource.join(name));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in &names {
                candidates.push(dir.join("models").join(name));
                candidates.push(dir.join(name));
            }
            // Dev builds: `src-tauri/resources` sits two levels above
            // `target/{debug,release}` where the executable lives.
            let dev_resources = dir.join("../..").join("resources");
            for name in &names {
                candidates.push(dev_resources.join("models").join(name));
                candidates.push(dev_resources.join(name));
            }
        }
    }

    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }

    Err(format!(
        "Local Whisper model not found for language \"{language}\". Place a model in {} or set \"dictation.modelPath\" in config.json (English: ggml-base.en-q5_1.bin; French/auto: ggml-base.bin or ggml-small.bin).",
        paths.models_dir.display()
    ))
}

/// Decode any Symphonia-supported container (wav, mp3, m4a/aac, ogg/opus,
/// webm/opus, flac) into 16 kHz mono f32 samples for whisper.cpp.
pub fn decode_to_16k_mono(bytes: &[u8], ext_hint: Option<&str>) -> Result<Vec<f32>, String> {
    let cursor = std::io::Cursor::new(bytes.to_vec());
    let mss = MediaSourceStream::new(Box::new(cursor), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = ext_hint {
        hint.with_extension(ext);
    }

    let mut format = symphonia::default::get_probe()
        .probe(
            &hint,
            mss,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|error| format!("Could not decode audio: {error}"))?;

    let (track_id, codec_params) = {
        let track = format
            .default_track(TrackType::Audio)
            .ok_or_else(|| "Could not decode audio: no audio track found".to_string())?;
        let params = track
            .codec_params
            .as_ref()
            .and_then(|params| params.audio())
            .cloned()
            .ok_or_else(|| "Could not decode audio: track has no audio parameters".to_string())?;
        (track.id, params)
    };

    let mut codecs = CodecRegistry::new();
    symphonia::default::register_enabled_codecs(&mut codecs);
    codecs.register_audio_decoder_at_tier::<OpusDecoder>(Tier::Fallback);

    let mut decoder = codecs
        .make_audio_decoder(&codec_params, &AudioDecoderOptions::default())
        .map_err(|error| format!("Could not decode audio: {error}"))?;

    let mut sample_rate = codec_params.sample_rate.unwrap_or(0);
    let mut mono: Vec<f32> = Vec::new();
    let mut interleaved: Vec<f32> = Vec::new();

    loop {
        match format.next_packet() {
            Ok(Some(packet)) => {
                if packet.track_id != track_id {
                    continue;
                }
                match decoder.decode(&packet) {
                    Ok(buffer) => {
                        let spec = buffer.spec();
                        let rate = spec.rate();
                        let channels = spec.channels().count().max(1);
                        if rate > 0 {
                            sample_rate = rate;
                        }
                        let total = buffer.samples_interleaved();
                        if total == 0 {
                            continue;
                        }
                        interleaved.resize(total, 0.0);
                        buffer.copy_to_slice_interleaved(&mut interleaved);
                        for frame in interleaved.chunks_exact(channels) {
                            let sum: f32 = frame.iter().copied().sum();
                            mono.push(sum / channels as f32);
                        }
                    }
                    Err(SymphoniaError::DecodeError(_)) => continue,
                    Err(SymphoniaError::IoError(ref error))
                        if error.kind() == ErrorKind::UnexpectedEof =>
                    {
                        break;
                    }
                    Err(SymphoniaError::ResetRequired) => continue,
                    Err(error) => return Err(format!("Could not decode audio: {error}")),
                }
            }
            Ok(None) => break,
            Err(SymphoniaError::IoError(ref error)) if error.kind() == ErrorKind::UnexpectedEof => {
                break;
            }
            Err(SymphoniaError::ResetRequired) => continue,
            Err(error) => return Err(format!("Could not decode audio: {error}")),
        }
    }

    if mono.is_empty() {
        return Err("Could not decode audio: no samples decoded".to_string());
    }
    if sample_rate == 0 {
        sample_rate = TARGET_SAMPLE_RATE;
    }
    Ok(resample_to_16k(&mono, sample_rate))
}

/// Resample mono f32 audio to 16 kHz. Downsampling box-averages the covered
/// input window (cheap anti-aliasing); upsampling uses linear interpolation.
pub fn resample_to_16k(input: &[f32], from_rate: u32) -> Vec<f32> {
    if input.is_empty() || from_rate == 0 || from_rate == TARGET_SAMPLE_RATE {
        return input.to_vec();
    }

    let ratio = from_rate as f64 / TARGET_SAMPLE_RATE as f64;
    if from_rate > TARGET_SAMPLE_RATE {
        let out_len = (input.len() as f64 / ratio).floor() as usize;
        let mut out = Vec::with_capacity(out_len);
        for index in 0..out_len {
            let start = (index as f64 * ratio).floor() as usize;
            let end = (((index + 1) as f64 * ratio).floor() as usize)
                .max(start + 1)
                .min(input.len());
            if start >= input.len() {
                break;
            }
            let slice = &input[start..end];
            let sum: f32 = slice.iter().copied().sum();
            out.push(sum / slice.len() as f32);
        }
        out
    } else {
        let out_len = ((input.len() as f64) * (TARGET_SAMPLE_RATE as f64 / from_rate as f64))
            .floor() as usize;
        let mut out = Vec::with_capacity(out_len);
        let step = from_rate as f64 / TARGET_SAMPLE_RATE as f64;
        for index in 0..out_len {
            let src = index as f64 * step;
            let idx = src.floor() as usize;
            let frac = (src - idx as f64) as f32;
            let a = input.get(idx).copied().unwrap_or(0.0);
            let b = input.get(idx + 1).copied().unwrap_or(a);
            out.push(a + (b - a) * frac);
        }
        out
    }
}

/// Transcribe 16 kHz mono samples. Returns `(text, language)` where `language`
/// is the effective language code — for `"auto"` this is whatever whisper.cpp
/// detected, otherwise the requested code.
///
/// Note: `FullParams::set_detect_language(true)` is *detect-only* in
/// whisper.cpp — it returns before decoding any segments. Auto-detect that
/// still transcribes is `set_language(None)` (or `Some("auto")`).
/// Loaded whisper states keyed by canonical model path. Loading a 574 MB model
/// and allocating its compute buffers costs seconds — dictation reuses one
/// state per model for the app's lifetime (`whisper_full` resets results).
fn whisper_state_cache() -> &'static Mutex<HashMap<PathBuf, WhisperState>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, WhisperState>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Load `model_path` into the shared state cache if it isn't already there.
/// This is the expensive part (disk read + buffer allocation) — callers that
/// only need the model resident (warmup) can use it directly.
pub fn ensure_whisper_state(model_path: &Path) -> Result<(), String> {
    let key = model_path
        .canonicalize()
        .unwrap_or_else(|_| model_path.to_path_buf());
    let mut cache = whisper_state_cache()
        .lock()
        .map_err(|_| "Whisper state cache poisoned".to_string())?;
    if cache.contains_key(&key) {
        return Ok(());
    }
    let model_string = key
        .to_str()
        .ok_or_else(|| "Whisper model path is not valid UTF-8".to_string())?;
    let context =
        WhisperContext::new_with_params(model_string, WhisperContextParameters::default())
            .map_err(|error| format!("Failed to load Whisper model: {error}"))?;
    let state = context
        .create_state()
        .map_err(|error| format!("Failed to initialise Whisper: {error}"))?;
    cache.insert(key, state);
    Ok(())
}

/// Preload whisper models for every supported language at app start so the
/// first dictation doesn't pay the model-load cost. Best-effort: a missing
/// model is ignored (dictation will surface the proper error later).
pub fn warmup_dictation_models(paths: &Paths, config: &AppConfig) {
    if !config.dictation.preload {
        return;
    }
    if config
        .dictation
        .provider
        .trim()
        .eq_ignore_ascii_case("http")
        || config
            .dictation
            .provider
            .trim()
            .eq_ignore_ascii_case("whisper-http")
        || config
            .dictation
            .provider
            .trim()
            .eq_ignore_ascii_case("zai-asr")
    {
        return;
    }
    for language in ["auto", "en", "fr"] {
        match resolve_model_path(paths, config, language) {
            Ok(model) => {
                if let Err(error) = ensure_whisper_state(&model) {
                    eprintln!("dictation warmup ({language}): {error}");
                }
            }
            Err(_) => {} // no model installed — nothing to warm
        }
    }
}

pub fn transcribe_samples(
    model_path: &Path,
    samples_16k: &[f32],
    language: &str,
    initial_prompt: Option<&str>,
) -> Result<(String, String), String> {
    ensure_whisper_state(model_path)?;
    let key = model_path
        .canonicalize()
        .unwrap_or_else(|_| model_path.to_path_buf());
    let mut cache = whisper_state_cache()
        .lock()
        .map_err(|_| "Whisper state cache poisoned".to_string())?;
    let state = cache
        .get_mut(&key)
        .ok_or_else(|| "Whisper state cache inconsistent".to_string())?;
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    // whisper.cpp defaults to min(4, cores). Cap at 6 so transcription doesn't
    // saturate every logical core and freeze the UI on small machines.
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().min(6) as i32)
        .unwrap_or(4);
    params.set_n_threads(threads);
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    params.set_translate(false);
    match language {
        "en" | "fr" => params.set_language(Some(language)),
        // nullptr/"auto" → whisper.cpp detects the language, then decodes.
        _ => params.set_language(None),
    }
    if let Some(prompt) = initial_prompt.map(str::trim).filter(|p| !p.is_empty()) {
        params.set_initial_prompt(prompt);
    }

    state
        .full(params, samples_16k)
        .map_err(|error| format!("Transcription failed: {error}"))?;

    // For explicit languages report the request; for "auto" report whatever
    // whisper.cpp detected (state->lang_id is only meaningful after full()).
    let detected = if language == "auto" {
        get_lang_str(state.full_lang_id_from_state())
            .unwrap_or("auto")
            .to_string()
    } else {
        language.to_string()
    };

    let mut text = String::new();
    for segment in state.as_iter() {
        text.push_str(&segment.to_string());
    }
    Ok((text.trim().to_string(), detected))
}

/// Words whisper.cpp emits as non-speech annotations (`(music)`,
/// `[BLANK_AUDIO]`, `(laughter)` …). Stripped from dictated text.
const NON_SPEECH_TAGS: &[&str] = &[
    "music",
    "singing",
    "applause",
    "laughter",
    "laughs",
    "noise",
    "silence",
    "inaudible",
    "blank audio",
    "blank_audio",
    "foreign",
    "beep",
    "static",
];

/// Remove parenthesized/bracketed whisper artifacts, collapse whitespace, and
/// make sure the first letter is capitalized. Conservative on purpose —
/// anything that looks like real speech is left alone.
pub fn cleanup_transcription(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '(' || ch == '[' {
            let close = if ch == '(' { ')' } else { ']' };
            let mut inner = String::new();
            let mut closed = false;
            for next in chars.by_ref() {
                if next == close {
                    closed = true;
                    break;
                }
                inner.push(next);
            }
            if closed {
                let normalized: String = inner
                    .chars()
                    .map(|c| if c == '_' { ' ' } else { c })
                    .filter(|c| c.is_alphanumeric() || c.is_whitespace())
                    .collect::<String>()
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .to_lowercase();
                let is_artifact = NON_SPEECH_TAGS.contains(&normalized.as_str())
                    || (!normalized.is_empty()
                        && normalized
                            .split(' ')
                            .all(|word| NON_SPEECH_TAGS.contains(&word)));
                if !is_artifact {
                    out.push(ch);
                    out.push_str(&inner);
                    out.push(close);
                }
            } else {
                // Unterminated — keep the opening char and what we consumed.
                out.push(ch);
                out.push_str(&inner);
            }
            continue;
        }
        out.push(ch);
    }

    let cleaned = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = cleaned.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

/// Returns `(text, effective_language)`. Local whisper reports the language it
/// actually used (detected for "auto"); the HTTP provider keeps the request.
fn transcribe_local(
    paths: &Paths,
    config: &AppConfig,
    bytes: &[u8],
    ext_hint: Option<&str>,
    language: &str,
) -> Result<(String, String), String> {
    let model_path = resolve_model_path(paths, config, language)?;
    if language == "fr" && is_english_only_model(&model_path) {
        return Err(format!(
            "French dictation requires a multilingual Whisper model (e.g. ggml-base.bin or ggml-small.bin). Place one in {} or set \"dictation.modelPath\" in config.json, or switch dictation.provider to \"http\".",
            paths.models_dir.display()
        ));
    }
    let started = std::time::Instant::now();
    let samples = decode_to_16k_mono(bytes, ext_hint)?;
    let decode_ms = started.elapsed().as_millis();
    let result = transcribe_samples(
        &model_path,
        &samples,
        language,
        config.dictation.prompt.as_deref(),
    )
    .map(|(text, detected)| (cleanup_transcription(&text), detected));
    eprintln!(
        "dictation: {} samples ({:.1}s audio), decode {}ms, total {}ms",
        samples.len(),
        samples.len() as f64 / 16_000.0,
        decode_ms,
        started.elapsed().as_millis()
    );
    result
}

async fn transcribe_http(
    config: &AppConfig,
    bytes: Vec<u8>,
    filename: &str,
    mime: &str,
    language: &str,
) -> Result<String, String> {
    let endpoint = config
        .dictation
        .endpoint
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            "HTTP dictation is not configured. Set \"dictation.endpoint\" in config.json (e.g. http://127.0.0.1:8080/inference for whisper.cpp server).".to_string()
        })?;

    let mime_type = if mime.trim().is_empty() {
        "audio/webm"
    } else {
        mime
    };
    let part = reqwest::multipart::Part::bytes(bytes)
        .file_name(filename.to_string())
        .mime_str(mime_type)
        .map_err(|error| format!("Invalid audio MIME type: {error}"))?;
    let mut form = reqwest::multipart::Form::new().part("audio", part);
    // whisper.cpp server accepts a `language` form field; "auto" is its default.
    if language != "auto" {
        form = form.text("language", language.to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|error| error.to_string())?;
    let mut request = client.post(endpoint).multipart(form);
    if let Some(key) = config
        .dictation
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        request = request.bearer_auth(key);
    }

    let response = request
        .send()
        .await
        .map_err(|error| format!("Could not reach dictation endpoint: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("Whisper endpoint returned {status}"));
    }
    let payload: serde_json::Value = response
        .json()
        .await
        .map_err(|error| format!("Whisper endpoint returned invalid JSON: {error}"))?;
    let text = payload
        .get("text")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return Err("Whisper endpoint returned no text".to_string());
    }
    Ok(text)
}

#[tauri::command]
pub async fn dictation_transcribe(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<DictationResponseDto, String> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("No audio file provided".to_string()),
    };
    if bytes.is_empty() {
        return Err("Audio file is empty".to_string());
    }
    if bytes.len() > MAX_AUDIO_BYTES {
        return Err("Recording too long — keep dictation under ~20 minutes".to_string());
    }

    let raw_filename = request_header(&request, "x-filename");
    let filename = percent_decode_str(&raw_filename)
        .decode_utf8_lossy()
        .to_string();
    let filename = if filename.trim().is_empty() {
        "audio.webm".to_string()
    } else {
        filename
    };
    let mime = request_header(&request, "x-mime-type");
    let language = normalize_language(&request_header(&request, "x-language"))?;

    let config = state.config_snapshot();
    let provider = {
        let configured = config.dictation.provider.trim().to_string();
        if configured.is_empty() {
            "whisper-local".to_string()
        } else {
            configured
        }
    };

    // `(text, effective_language)` — the local provider reports the language
    // whisper actually used; the HTTP provider keeps the requested one.
    let (text, effective_language) = match provider.to_ascii_lowercase().as_str() {
        "whisper-local" => {
            let paths = state.paths.clone();
            let config_for_task = config.clone();
            let ext_hint = extension_hint(&filename);
            tauri::async_runtime::spawn_blocking(move || {
                transcribe_local(
                    &paths,
                    &config_for_task,
                    &bytes,
                    ext_hint.as_deref(),
                    language,
                )
            })
            .await
            .map_err(|error| error.to_string())?
        }
        "http" | "whisper-http" | "zai-asr" => {
            let text = transcribe_http(&config, bytes, &filename, &mime, language).await?;
            Ok((cleanup_transcription(&text), language.to_string()))
        }
        other => {
            return Err(format!("Unknown dictation provider \"{other}\""));
        }
    }?;

    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("Transcription returned empty text".to_string());
    }
    Ok(DictationResponseDto {
        words: count_words(&text),
        text,
        provider,
        language: effective_language,
    })
}
