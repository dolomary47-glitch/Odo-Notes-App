use std::io::ErrorKind;
use std::path::{Path, PathBuf};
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
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

use crate::models::{count_words, DictationResponseDto};
use crate::state::{AppConfig, AppState, Paths};

pub const MAX_AUDIO_BYTES: usize = 25 * 1024 * 1024; // 25 MB ≈ ~20 min of compressed speech
const TARGET_SAMPLE_RATE: u32 = 16_000;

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
pub fn resolve_model_path(paths: &Paths, config: &AppConfig) -> Result<PathBuf, String> {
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

    let names = [
        "ggml-base.en-q5_1.bin",
        "ggml-base.en.bin",
        "ggml-base.bin",
        "ggml-small.en-q5_1.bin",
        "ggml-small.bin",
    ];

    for name in names {
        candidates.push(paths.models_dir.join(name));
    }
    if let Some(resource) = &paths.resource_dir {
        for name in names {
            candidates.push(resource.join("models").join(name));
            candidates.push(resource.join(name));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in names {
                candidates.push(dir.join("models").join(name));
                candidates.push(dir.join(name));
            }
        }
    }

    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }

    Err(format!(
        "Local Whisper model not found. Place ggml-base.en-q5_1.bin in {} or set \"dictation.modelPath\" in config.json.",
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

pub fn transcribe_samples(model_path: &Path, samples_16k: &[f32]) -> Result<String, String> {
    let model_string = model_path
        .to_str()
        .ok_or_else(|| "Whisper model path is not valid UTF-8".to_string())?;
    let context =
        WhisperContext::new_with_params(model_string, WhisperContextParameters::default())
            .map_err(|error| format!("Failed to load Whisper model: {error}"))?;
    let mut state = context
        .create_state()
        .map_err(|error| format!("Failed to initialise Whisper: {error}"))?;
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    params.set_translate(false);

    state
        .full(params, samples_16k)
        .map_err(|error| format!("Transcription failed: {error}"))?;

    let mut text = String::new();
    for segment in state.as_iter() {
        text.push_str(&segment.to_string());
    }
    Ok(text.trim().to_string())
}

fn transcribe_local(
    paths: &Paths,
    config: &AppConfig,
    bytes: &[u8],
    ext_hint: Option<&str>,
) -> Result<String, String> {
    let model_path = resolve_model_path(paths, config)?;
    let samples = decode_to_16k_mono(bytes, ext_hint)?;
    transcribe_samples(&model_path, &samples)
}

async fn transcribe_http(
    config: &AppConfig,
    bytes: Vec<u8>,
    filename: &str,
    mime: &str,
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
    let form = reqwest::multipart::Form::new().part("audio", part);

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

    let config = state.config_snapshot();
    let provider = {
        let configured = config.dictation.provider.trim().to_string();
        if configured.is_empty() {
            "whisper-local".to_string()
        } else {
            configured
        }
    };

    let text = match provider.to_ascii_lowercase().as_str() {
        "whisper-local" => {
            let paths = state.paths.clone();
            let config_for_task = config.clone();
            let ext_hint = extension_hint(&filename);
            tauri::async_runtime::spawn_blocking(move || {
                transcribe_local(&paths, &config_for_task, &bytes, ext_hint.as_deref())
            })
            .await
            .map_err(|error| error.to_string())?
        }
        "http" | "whisper-http" | "zai-asr" => {
            transcribe_http(&config, bytes, &filename, &mime).await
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
    })
}
