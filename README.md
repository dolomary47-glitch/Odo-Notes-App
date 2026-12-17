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
    "apiKey": null
  },
  "search": { "ftsThreshold": 500 }
}
```

The Whisper model (`ggml-base.en-q5_1.bin`, ~57 MB) is **not bundled**. Place it in `{appDataDir}/odo/models/`,
bundle it under `resources/models/`, set `dictation.modelPath`, or set `WHISPER_MODEL_PATH`. Alternatively switch
`provider` to `"http"` and set `endpoint` (+ optional `apiKey`, stored plaintext in config).

See `PARITY-REPORT.md` for the complete list of owner placeholders (signing keys, updater, ASR choice, manual
QA matrix) and platform caveats.
