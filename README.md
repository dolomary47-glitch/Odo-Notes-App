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
- `src-tauri/tauri.conf.json` — window, CSP, bundle targets (`nsis`, `msi`, `dmg`, `appimage`, `deb`, `rpm`).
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

`npm run typecheck` (`tsc --noEmit`) is clean — the 12 strict-mode errors carried over from the
transplanted source components were fixed with type-only changes (see `PARITY-REPORT.md` §4).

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

A multilingual Whisper model (`ggml-base-q5_1.bin`, ~57 MB, covers English +
French) is **not bundled** — it is downloaded from HuggingFace to
`{appDataDir}/odo/models/` on first launch (`dictation_model_install`) so
installers stay small. For much better accuracy, drop a larger model into
`{appDataDir}/odo/models/` — `ggml-large-v3-turbo-q5_0.bin` (~574 MB) is the
recommended upgrade: near-`large-v3` accuracy at roughly 8x realtime on CPU,
and it is preferred automatically over the bundled base model. Other options:
`ggml-small-q5_1.bin`, `ggml-medium.bin`, place under a `resources/models/`
dir searched at runtime, set
`dictation.modelPath`, or set `WHISPER_MODEL_PATH` — resolution prefers larger
multilingual models and still honors English-only `ggml-*.en*.bin` for
`language: "en"`. Alternatively switch `provider` to `"http"` and set `endpoint`
(+ optional `apiKey`, stored plaintext in config).

Dictation runs on CPU via the ggml backends in `whisper-rs`. The BLAS backend
is **Linux-only**: building from source on Fedora requires `openblas-devel`
(`sudo dnf install -y openblas-devel`); `.cargo/config.toml` supplies the
`BLAS_INCLUDE_DIRS` and bindgen flags automatically (CI sets the equivalent
paths for Ubuntu). On **macOS** whisper-rs-sys links the Accelerate framework
automatically; on **Windows** whisper.cpp uses its plain CPU backend (no
OpenBLAS). The Vulkan backend is deliberately disabled — on integrated GPUs it
saturates shared memory bandwidth and freezes the desktop during transcription.

See `PARITY-REPORT.md` for the complete list of owner placeholders (signing keys, updater, ASR choice, manual
QA matrix) and platform caveats.

## Build and Release

### Local development requirements

- Node.js 20.19+ / 22.12+ (developed on Node 24) and npm — `npm ci` respects `.npmrc`
  (`legacy-peer-deps=true`). Do **not** switch to pnpm/yarn/Bun.
- Rust stable (`rustup`), CMake, a C/C++ toolchain, and `libclang`/`clang` (bindgen).
- Linux only: WebKitGTK 4.1 + GTK/appindicator/rsvg/patchelf dev packages, and
  `openblas-devel` (Fedora) / `libopenblas-dev` (Debian/Ubuntu) for dictation.
- Windows/macOS builds are produced by GitHub Actions — they cannot be built
  locally on Linux.

### Local build commands

```bash
npm ci
npm test                  # vitest
npm run typecheck         # tsc --noEmit (must be clean)
npm run build             # Vite production bundle -> dist/
cd src-tauri
cargo fmt --check
cargo check --lib
cargo test --lib
cd .. && npm run tauri build   # installers -> src-tauri/target/release/bundle/
```

### CI/CD workflows (`.github/workflows/`)

- **`ci.yml`** — runs on PRs to `main`, pushes to `main`, and manual dispatch.
  - `frontend`: `npm ci` → `npm test` → `npm run typecheck` → `npm run build` (Ubuntu).
  - `rust-linux`: `cargo fmt --check`, `cargo check --lib`, `cargo test --lib` (Ubuntu 24.04, full native deps).
  - `rust-windows` / `rust-macos` (arm64 + x86_64): `cargo check --lib` — compiles every build script
    including the whisper.cpp CMake build, catching platform-specific native breakage without
    duplicating the test suite.
- **`release.yml`** — runs on tags matching `v*` (e.g. `v1.0.0-beta`) and on manual dispatch.
  1. `validate` — checks `tauri.conf.json`, `package.json` and `Cargo.toml` versions all match,
     and that a `v*` tag equals the app version. Marks prereleases (any `-suffix`) automatically.
  2. `build-linux` (ubuntu-24.04) → AppImage + DEB + RPM.
  3. `build-windows` (windows-2025) → NSIS `.exe` + MSI.
  4. `build-macos` (`macos-15` arm64 + `macos-15-intel` x86_64) → one DMG each.
  5. `release` — only on tag pushes: verifies all 7 expected installers exist, generates
     `MANIFEST.txt` (sizes + SHA-256) and `checksums.txt`, then creates a **draft** GitHub
     Release. Nothing is published without manual review. Manual dispatch builds artifacts only.

### Supported platforms & formats

| OS | Arch | Formats |
|---|---|---|
| Linux | x86_64 | AppImage, DEB, RPM |
| Windows | x86_64 | NSIS `.exe`, MSI |
| macOS | arm64 (Apple Silicon) | DMG — macOS 10.15+ |
| macOS | x86_64 (Intel) | DMG — macOS 10.15+ |

No universal macOS binary is produced — each DMG targets one architecture.

### Publishing a release

1. Bump `version` consistently in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`
   and `package.json` (keep them identical — CI enforces this).
2. Run the local checks above; commit and push `main`.
3. Tag and push: `git tag v1.0.0-beta && git push origin v1.0.0-beta`
4. Wait for the **Release** workflow; review the draft release it creates
   (Actions → Release → artifacts, or the draft under Releases).
5. Download each installer and run the manual QA matrix in `PARITY-REPORT.md` §7.
6. Publish the draft when satisfied.

### MSI versioning (Windows Installer)

The app version stays semantic (`1.0.0-beta` in `tauri.conf.json`, `Cargo.toml`,
`package.json`). Windows Installer requires a numeric `ProductVersion`, so the
MSI uses an **independent** version set via `bundle.windows.wix.version` in
`tauri.conf.json` — currently `0.9.0` for `1.0.0-beta`.

| App version | MSI ProductVersion |
|---|---|
| 1.0.0-beta | 0.9.0 |
| 1.0.0-beta.1 | 0.9.1 |
| 1.0.0-beta.2 | 0.9.2 |
| 1.0.0 | 1.0.0 |

Windows Installer only compares the first three version fields, so keep the MSI
version monotonic across releases. The WiX `UpgradeCode` is auto-generated by
Tauri from the product name and stays constant, so upgrades replace the previous
install instead of appearing as a separate app. Bump `wix.version` by hand when
releasing — it is deliberately decoupled from the app SemVer.

### macOS deployment target

`bundle.macOS.minimumSystemVersion` is `10.15`. whisper.cpp/ggml uses
`std::filesystem`, which Clang only exposes for deployment targets ≥ macOS
10.15 — the Tauri default of 10.13 breaks the whisper-rs-sys CMake build on both
arm64 and x86_64. `MACOSX_DEPLOYMENT_TARGET=10.15` is also set in the macOS CI
jobs so plain `cargo` invocations (which bypass the Tauri CLI) see the same
target. This sets `LSMinimumSystemVersion` in the app bundle's `Info.plist`.

### Enabling code signing later (all optional)

Unsigned builds are the default and always work. Add these GitHub Secrets to enable signing:

| Secret | Purpose |
|---|---|
| `WINDOWS_CERTIFICATE_BASE64` | Base64-encoded `.pfx` (Authenticode cert + private key) |
| `WINDOWS_CERTIFICATE_PASSWORD` | PFX password |
| `APPLE_CERTIFICATE` | Base64-encoded `.p12` (Developer ID Application) |
| `APPLE_CERTIFICATE_PASSWORD` | `.p12` password |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: Name (TEAMID)` |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | Notarization (app-specific password), **or** `APPLE_API_KEY` + `APPLE_API_ISSUER` + `APPLE_API_KEY_PATH` |

When the secrets are absent the pipeline produces unsigned installers and says so;
when present, Windows installers are Authenticode-signed with `signtool` and macOS
apps are signed + notarized by the Tauri bundler via the `APPLE_*` environment.
Never commit certificates or keys to the repository.

### Known platform limitations

- macOS Intel runners (`macos-15-intel`) are deprecated by GitHub after August 2027;
  Apple Silicon (`macos-15`) is the primary target.
- Dictation BLAS acceleration is Linux-only (OpenBLAS); macOS uses Accelerate,
  Windows uses the plain CPU backend — all functional, Windows is slowest.
- Installer/runtime QA on Windows and macOS requires real machines — see the
  manual QA matrix in `PARITY-REPORT.md`. A successful build ≠ verified runtime.
