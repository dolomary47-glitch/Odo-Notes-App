# Dictation Model Download on First Launch — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop committing the 57 MB Whisper model to git; instead download `ggml-base-q5_1.bin` into the app-data models dir on first launch, showing progress in the existing boot overlay, and re-verify/re-install on every launch.

**Architecture:** Two new Tauri commands (`dictation_model_status`, `dictation_model_install`) in a new `commands/model_install.rs`, using the already-present `reqwest` crate to stream the model from HuggingFace into `{app_data_dir}/odo/models/` via a `.part` temp file + rename. Progress is reported to the frontend through a `tauri::ipc::Channel`. The frontend gates `odo:app-ready` on a new `odo:model-ready` window event and renders the animate-ui `Progress` bar + status text inside `AppBootOverlay`.

**Tech Stack:** Rust (tauri 2.13, reqwest 0.13), React 19 + TypeScript, `@animate-ui/react` progress-bar primitive (requires adding peer dep `react-aria-components`), vitest, cargo test.

**Spec:** Approved design from session conversation (2026-12-24): download-on-first-launch with progress bar in boot overlay; verify-then-install each launch; provider `http` and user-supplied/existing models skip the download; failure shows error + Retry / Continue without dictation.

## Global Constraints

- Model file: `ggml-base-q5_1.bin`, URL `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin` — covers `auto`/`en`/`fr` (it is in `MULTILINGUAL_MODEL_NAMES`).
- Download target: `paths.models_dir` (`{app_data_dir}/odo/models/`) — already first in `resolve_model_path` order; no resolver changes needed.
- Must be fully cross-platform (Windows/macOS/Linux): pure `reqwest` + `std::fs` + Tauri path APIs — **no shell commands, no platform-specific paths**.
- All frontend IPC goes through `src/lib/tauri-api.ts` (project rule: no direct `invoke` elsewhere).
- Boot overlay must not fade while install is running; `odo:app-ready` must wait for `odo:model-ready`.
- Provider values `"http"`, `"whisper-http"`, `"zai-asr"` (case-insensitive, trimmed) mean "no local model needed" — same set `dictation_transcribe`/`warmup_dictation_models` treat as remote.
- Keep the user's local `src-tauri/resources/models/ggml-base-q5_1.bin` on disk (dev fallback via `dev_resources` path in `resolve_model_path`); only untrack it from git.

## Review Focus

- **Interrupted/partial download** — `.part` file must never be renamed into place; a corrupt/partial `ggml-base-q5_1.bin` in `models_dir` must not count as installed. Test: status after writing a truncated file → `installed: false` is NOT covered by `is_file()` alone… see Task 1 note: `resolve_model_path` only checks `is_file()`, so a truncated download would falsely count. Mitigation: install writes `.part` and only renames on verified completion; a stale `.part` is ignored by the resolver (different filename). A *manually* truncated final file is out of scope (same exposure as today).
- **Content-Length missing** (chunked response) — progress must degrade to indeterminate, not divide-by-zero or fake 100%.
- **Double invocation** — frontend StrictMode double-effects / retry spam must not run two downloads; guard with an atomic flag.
- **Offline/failed download** — error state must offer Retry and Continue-without-dictation; app must still open.
- **Non-Tauri env (vitest/browser)** — check must no-op and mark ready immediately so `odo:app-ready` is never blocked.

---

### Task 1: Rust — `model_install` module + commands

**Files:**
- Create: `src-tauri/src/commands/model_install.rs`
- Modify: `src-tauri/src/commands/mod.rs` (add `pub mod model_install;`)
- Modify: `src-tauri/src/lib.rs` (register `model_install::dictation_model_status`, `model_install::dictation_model_install` in `generate_handler!`)
- Modify: `src-tauri/Cargo.toml` (add `"stream"` to reqwest features **only if** `Response::chunk()` turns out feature-gated; prefer `chunk()` to avoid new deps — verify against reqwest 0.13.5 API during implementation)
- Test: `src-tauri/src/tests.rs` (append tests)

**Interfaces:**
- Consumes: `Paths`, `AppConfig`, `AppState` from `crate::state`; `resolve_model_path`, `normalize_language`, `warmup_dictation_models` from `crate::commands::dictation`.
- Produces (used by Task 3 via `tauri-api.ts`):
  - `dictation_model_status(state) -> ModelStatus { needed: bool, installed: bool, path: Option<String> }` (serde camelCase → `needed`, `installed`, `path`)
  - `dictation_model_install(state, on_progress: tauri::ipc::Channel<ModelProgress>) -> Result<ModelStatus, String>`
  - `ModelProgress { phase: String, received_bytes: u64, total_bytes: u64 }` (camelCase on the wire → `phase`, `receivedBytes`, `totalBytes`); `phase` ∈ `"downloading" | "verifying" | "done"`.
- Pure helper for tests: `pub fn model_status_impl(paths: &Paths, config: &AppConfig) -> ModelStatus` (no Tauri `State`, mirrors existing `*_impl` convention in this codebase).

- [ ] **Step 1: Write failing tests in `src-tauri/src/tests.rs`**

```rust
#[test]
fn model_status_reports_missing_model() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::new(&dir.path().join("data"), &dir.path().join("config"), None);
    let config = AppConfig::default();
    let status = model_status_impl(&paths, &config);
    assert!(status.needed);
    assert!(!status.installed);
    assert!(status.path.is_none());
}

#[test]
fn model_status_not_needed_for_http_provider() {
    // same paths; config.dictation.provider = "http" → needed == false
}

#[test]
fn model_status_detects_model_in_models_dir() {
    // create empty file at paths.models_dir.join("ggml-base-q5_1.bin")
    // → installed == true, path ends_with the file name
}

#[test]
fn model_status_fr_ignores_english_only_model() {
    // models_dir contains ggml-base.en.bin; config.dictation.language = "fr"
    // → installed == false (multilingual required)
}
```

- [ ] **Step 2: Run tests to verify they fail** — `cargo test --manifest-path src-tauri/Cargo.toml model_status` → FAIL (module/fn missing).

- [ ] **Step 3: Implement `src-tauri/src/commands/model_install.rs`**

Constants: `DEFAULT_MODEL_FILE: &str = "ggml-base-q5_1.bin"`, `MODEL_URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin"`.

`model_status_impl`: `needed` = provider (trimmed, lowercased) NOT in `{"http","whisper-http","zai-asr"}` (empty → local, matching `dictation_transcribe`); `installed`/`path` from `resolve_model_path(paths, config, normalize_language(&config.dictation.language).unwrap_or("auto"))`.

`dictation_model_install` (async command):
1. `static INSTALLING: AtomicBool` — `compare_exchange(false,true)`; on contention return `Err("Model installation already in progress")`.
2. Re-run `model_status_impl`; if `installed` → reset flag, return status immediately.
3. `reqwest::Client::builder().connect_timeout(30s).user_agent("odo-notes").build()`; `client.get(MODEL_URL).send().await` → `error_for_status()`; `total = content_length().unwrap_or(0)`.
4. `tmp = models_dir.join(format!("{DEFAULT_MODEL_FILE}.part"))`; create file; loop `response.chunk().await` → `write_all`, `received += len`; throttle `on_progress.send(ModelProgress{phase:"downloading",..})` to ~200 ms intervals (send immediately on first chunk and when stream ends). Any error → remove `tmp`, reset flag, `Err(format!(...))`.
5. `file.sync_all()`; verify `total == 0 || received == total` else error; `fs::rename(&tmp, &dest)`.
6. Send `{phase:"verifying"}` before rename-check and `{phase:"done"}` after; on success `std::thread::spawn` `warmup_dictation_models(&paths,&config)` (clones from `state`) so first dictation stays fast.
7. Reset `INSTALLING`, return `model_status_impl`.

- [ ] **Step 4: `cargo test` + `cargo fmt` + `cargo check`** — all pass, no warnings on new code.

- [ ] **Step 5: Commit** — `feat(dictation): add model status/install commands with streamed download`

---

### Task 2: Frontend bridge + progress component

**Files:**
- Create: `src/components/animate-ui/progress.tsx`
- Modify: `src/lib/tauri-api.ts` (append Dictation section functions)
- Modify: `package.json`/`package-lock.json` via `npm install`

**Interfaces:**
- Consumes: `Channel` from `@tauri-apps/api/core`; commands from Task 1.
- Produces (used by Task 3):
  - `dictationModelStatus(): Promise<{ needed: boolean; installed: boolean; path: string | null }>`
  - `ensureDictationModel(onProgress: (p: { phase: string; receivedBytes: number; totalBytes: number }) => void): Promise<same status>`
  - `Progress`, `ProgressLabel`, `ProgressValue` React components (animate-ui, adapted).

- [ ] **Step 1: `npm install react-aria-components@^1.23.0`** (peer of `@animate-ui/react`; 1.23.0 published 2026-12-02, satisfies `^1.21.1`). Verify `npm ls react-aria-components` resolves.

- [ ] **Step 2: Create `src/components/animate-ui/progress.tsx`** — the user-provided component verbatim except: `cn` imported from `@/lib/utils`; drop the `ProgressDemo` example export; keep `Progress`, `ProgressTrack`, `ProgressIndicator`, `ProgressLabel`, `ProgressValue` exports.

- [ ] **Step 3: Append to `src/lib/tauri-api.ts`**

```ts
export interface DictationModelStatus { needed: boolean; installed: boolean; path: string | null; }
export interface DictationModelProgress { phase: string; receivedBytes: number; totalBytes: number; }

export async function dictationModelStatus(): Promise<DictationModelStatus> {
  return invoke<DictationModelStatus>('dictation_model_status');
}

export async function ensureDictationModel(
  onProgress: (p: DictationModelProgress) => void
): Promise<DictationModelStatus> {
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<DictationModelProgress>();
  channel.onmessage = onProgress;
  return invoke<DictationModelStatus>('dictation_model_install', { onProgress: channel });
}
```

- [ ] **Step 4: `npm run typecheck`** — passes.

- [ ] **Step 5: Commit** — `feat(ui): add animate-ui progress component and model install bridge`

---

### Task 3: Boot orchestration + overlay UI

**Files:**
- Create: `src/lib/model-install.ts`
- Modify: `src/components/app-boot-overlay.tsx`
- Modify: `src/App.tsx`

**Interfaces:**
- Consumes: `dictationModelStatus`, `ensureDictationModel`, `isTauriEnv` (tauri-api); `Progress` (animate-ui).
- Produces:
  - `MODEL_STATUS_EVENT = 'odo:model-status'`, `MODEL_READY_EVENT = 'odo:model-ready'` window CustomEvents.
  - `bootModelInstall(): void` — idempotent orchestrator called once from `App`.
  - `window.__odoModelReady?: boolean` (declare global, same pattern as `__odoAppReady`).
  - `waitForModelReady(): Promise<void>` — resolves immediately if flag set, else on `odo:model-ready`.

- [ ] **Step 1: Implement `src/lib/model-install.ts`**

State machine driven entirely by CustomEvents (matches existing `odo:app-ready` convention — no new store):
- `markModelReady()` sets `window.__odoModelReady = true`, dispatches `odo:model-ready`.
- `dispatchStatus(detail: { phase: 'checking'|'installing'|'finishing'|'error'|'not-needed'; percent: number | null; label: string; error?: string })`.
- `bootModelInstall()`: guard `started` flag; if `!isTauriEnv()` → `markModelReady()`; else `dictationModelStatus()` → if `!needed || installed` → dispatch `not-needed` + `markModelReady()`; else run `ensureDictationModel` with progress → percent = `totalBytes>0 ? receivedBytes/totalBytes*100 : null`, label per phase (`"Downloading speech model…"`, `"Verifying download…"`, `"Finishing up…"`) → on resolve dispatch `finishing` then `markModelReady()`; on reject dispatch `error` with message (do NOT mark ready — overlay offers Retry/Continue).
- `retryModelInstall()` — re-runs the install half (exported for the overlay's Retry button; resets `started` guard appropriately).
- `continueWithoutModel()` — `markModelReady()` (overlay's Continue button).
- `waitForModelReady()` as above.

- [ ] **Step 2: Update `AppBootOverlay`**

- Subscribe to `odo:model-status` → local state `{ installing, percent, label, error }`.
- While `installing`: render under the tagline — status `label` text (small, `text-muted-foreground`) above `<Progress value={percent ?? undefined} aria-label="Speech model installation" className="w-72" />` and percent text when known.
- While `error`: show `error` text + two small buttons — **Retry** (`retryModelInstall()`) and **Continue without dictation** (`continueWithoutModel()`).
- Safety cap: replace single `MAX_BOOT_MS` timeout logic — on each status event reset the cap: `installing`/`checking` → `MAX_INSTALL_MS = 15 * 60 * 1000`; `error` → `ERROR_DISMISS_MS = 60 * 1000`; otherwise `MAX_BOOT_MS = 8000`. Keep existing MIN_SHOW/FADE logic untouched.
- Non-installing launches behave exactly as before (status `not-needed`/`idle` → 8s cap, fades on `odo:app-ready`).

- [ ] **Step 3: Update `App.tsx`**

- In `App` (or `AppPage` effect): call `bootModelInstall()` once on mount.
- In `AppPage`'s ready effect: add `waitForModelReady()` to the `Promise.allSettled([...])` list so `odo:app-ready` can't fire before `odo:model-ready`.

- [ ] **Step 4: `npm run typecheck` + `npm test` + `npm run build`** — all pass; vite resolves `react-aria-components`.

- [ ] **Step 5: Commit** — `feat(boot): gate app-ready on dictation model install with progress UI`

---

### Task 4: Untrack model + config cleanup + final verification

**Files:**
- Modify: `.gitignore` (add `src-tauri/resources/models/*.bin`)
- Modify: `src-tauri/tauri.conf.json` (remove `"resources": { "resources/models/": "models/" }` from `bundle`)
- Modify: `src-tauri/src/commands/dictation.rs` (update stale comment "bundled as a Tauri resource" → downloaded to app-data models dir)
- Git: `git rm --cached src-tauri/resources/models/ggml-base-q5_1.bin` (file stays on disk)

- [ ] **Step 1:** `git rm --cached` the `.bin`; verify `git status` shows it deleted-from-index but file still on disk; append gitignore rule.
- [ ] **Step 2:** Remove `resources` entry from `tauri.conf.json`; fix the comment in `dictation.rs` line ~39.
- [ ] **Step 3: Full verification** — `cargo test --manifest-path src-tauri/Cargo.toml`, `cargo fmt --check`, `npm run typecheck`, `npm test`, `npm run build`. Then confirm `git status` no longer lists the `.bin` as tracked and `git check-ignore src-tauri/resources/models/ggml-base-q5_1.bin` exits 0.
- [ ] **Step 4: Commit** — `chore: stop tracking whisper model binary, download on first launch`
- [ ] **Step 5: `git push -u origin main`** — pack is now ~1 MB; should succeed even on the flaky connection.
