# Odo Notes — Desktop

**odo** — *"A quiet space for thoughts to connect."*

Tauri 2 desktop port of the Odo Notes Next.js app. React 19 + TypeScript + Vite frontend, Rust backend
(rusqlite + r2d2 + WAL + FTS5, `odo-media://` streaming protocol, whisper.cpp local dictation), same UI and
feature set as the web app.

Version `1.0.0-beta` · bundle identifier `app.odo.notes`.

## Layout

- `src/` — ported frontend (components, store, lib). All backend calls go through `src/lib/tauri-api.ts`.
- `src-tauri/` — Rust core: `db.rs` (additive migrations + automatic backups), `activity.rs`, `links.rs`,
  `search.rs`, `commands/{notes,folders,tags,graph,stats,versions,media,files,dictation}.rs`, `tests.rs`.
- `src-tauri/tauri.conf.json` — window, CSP, bundle targets (`nsis`, `msi`, `dmg`, `appimage`, `deb`).
- `src-tauri/capabilities/default.json` — least-privilege permission set (no shell, no arbitrary fs, no http).
- `PARITY-REPORT.md` — feature-parity table, deviations, verification results and owner placeholders.
- `source of truth/Odo notes/` — read-only reference app and migration brief (git-ignored).

## Develop

```bash
npm install
npm run dev              # Vite dev server on :5173
npm run tauri dev        # Tauri desktop dev build
```

## Test & build

```bash
npm test                 # vitest DTO/bridge contract tests (34)
npm run build            # Vite production bundle -> dist/
cd src-tauri && cargo test --lib   # Rust tests (32), incl. migration against a copy of the real DB
npm run tauri build      # production binary + platform installers
```

`npm run typecheck` (`tsc --noEmit`) reports 12 pre-existing strict-mode errors carried over from the
transplanted source components (`knowledge-graph.tsx`, `notes-stats-panel.tsx`, `ui/toast.tsx`); the Vite
build succeeds. See `PARITY-REPORT.md`.

## Runtime data

- Database: `{appDataDir}/odo/odo-notes.db` (backup written before migrations: `odo-notes.backup-{timestamp}.db`)
- Media: `{appDataDir}/odo/media/` (served over `odo-media://` with range requests)
- Exports: `{appDataDir}/odo/exports/` (auto-print HTML, last 20 kept)
- Models: `{appDataDir}/odo/models/`
- Config: `{appConfigDir}/odo/config.json`

Legacy `db/custom.db` import: on first launch, place `custom.db` beside the executable / `db/` / `resources/`
or set `ODO_LEGACY_DB=/path/to/custom.db`.

## Dictation configuration

`config.json` is created with defaults on first launch:

```json
{
  "dictation": {
    "provider": "whisper-local",
    "modelPath": null,
    "endpoint": null,
    "apiKey": null,
    "language": "auto",
    "prompt": null,
    "preload": true
  },
  "search": { "ftsThreshold": 500 }
}
```

`dictation.language` is the default language (`"en"`, `"fr"`, or `"auto"`); the in-app
selector next to the mic button overrides it per session and is remembered. French
dictation requires a **multilingual** model — English-only `ggml-*.en*.bin` models
cannot transcribe French and will produce a clear error. Use `ggml-base.bin` /
`ggml-small.bin` (or set `provider` to `"http"` with a multilingual endpoint).
`"auto"` prefers a multilingual model when one is installed. In `"auto"` mode
whisper.cpp detects the spoken language and the response reports which one was
used (shown as `· EN`/`· FR` in the dictation toast).

`dictation.prompt` is an optional whisper `initial_prompt` — free text that
biases spelling and proper nouns (e.g. `"Odo Notes, Marie-Dolores, Québec"`).
It helps most with names and uncommon vocabulary; it is a hint, not a guarantee.

`dictation.preload` (default `true`) loads the whisper model into memory at app
start on a background thread, so even the first dictation skips the multi-hundred-MB
model load. Set it to `false` if you never use dictation and want to save the
~1 GB of resident RAM.

Transcribed text is cleaned before insertion: non-speech annotations whisper
sometimes emits (`(music)`, `[BLANK_AUDIO]`, `(laughter)` …) are stripped and
whitespace/casing is normalized. For deeper spelling correction you would need
a second pass (e.g. an LLM cleanup endpoint) — not implemented.

A multilingual Whisper model (`ggml-base-q5_1.bin`, ~47 MB, covers English +
French) is **bundled** as a Tauri resource (`src-tauri/resources/models/` →
`$RESOURCE/models/`). For much better accuracy, drop a larger model into
`{appDataDir}/odo/models/` — `ggml-large-v3-turbo-q5_0.bin` (~574 MB) is the
recommended upgrade: near-`large-v3` accuracy at roughly 8x realtime on CPU,
and it is preferred automatically over the bundled base model. Other options:
`ggml-small-q5_1.bin`, `ggml-medium.bin`, bundle under `resources/models/`, set
`dictation.modelPath`, or set `WHISPER_MODEL_PATH` — resolution prefers larger
multilingual models and still honors English-only `ggml-*.en*.bin` for
`language: "en"`. Alternatively switch `provider` to `"http"` and set `endpoint`
(+ optional `apiKey`, stored plaintext in config).

Dictation runs on CPU with the ggml **OpenBLAS** backend (`whisper-rs` feature
`openblas`). Building from source requires `openblas-devel` (Fedora:
`sudo dnf install -y openblas-devel`); `.cargo/config.toml` supplies the
`BLAS_INCLUDE_DIRS` and bindgen flags automatically. The Vulkan backend is
deliberately disabled — on integrated GPUs it saturates shared memory bandwidth
and freezes the desktop during transcription.

See `PARITY-REPORT.md` for the complete list of owner placeholders (signing keys, updater, ASR choice, manual
QA matrix) and platform caveats.
