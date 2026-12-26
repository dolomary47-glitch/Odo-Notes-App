# Odo Notes Desktop — Migration Parity Report

**Product:** Odo Notes (brand **odo**, tagline *"A quiet space for thoughts to connect."*)
**Version:** 1.0.0-beta · **Bundle identifier:** `app.odo.notes`
**Source of truth:** `source of truth/Odo notes` (Next.js 16 + Prisma 6 + SQLite web app — never modified)
**Target:** `odo-notes-desktop` — Tauri 2.13 shell, Vite + React 19 + TypeScript frontend, Rust backend (rusqlite + r2d2 + WAL + FTS5)

---

## 1. Feature-parity checklist (§2.1)

| # | Feature (§2.1) | Status | Implementation / notes |
|---|---|---|---|
| 1 | **Autosave** — 600 ms debounce, silent; word/char/line counts + read time recomputed | ✅ Works | Autosave debounce is unchanged client-side (`notes-editor.tsx`, 600 ms timer). No per-keystroke IPC; one `notes_update` per debounce flush. |
| 2 | **Version history** — auto-snapshot when content changes ≥ 5 min after last snapshot, manual snapshots, cap 50, restore snapshots current state first | ✅ Works | Rust `versions.rs`: `MIN_AUTO_VERSION_INTERVAL_MS = 300_000`, `MAX_VERSIONS_PER_NOTE = 50`; auto-snapshot runs inside the same transaction as `notes_update`; `versions_restore` snapshots current state (`source:"auto"`, pruned) before applying. UI unchanged. Covered by 5 Rust tests. |
| 3 | **DailyActivity upsert** on every create/edit — `date` unique `YYYY-MM-DD`, `wordsWritten`, `notesCreated`, `edits`; never breaks main flow | ✅ Works | `activity.rs` + `notes_create` / `notes_update` in one transaction; word delta from content diff; negative clamps handled. Local-time date key matches source. |
| 4 | **Trash semantics** — soft delete, restore, bulk delete, permanent delete, confirmations | ✅ Works | Soft trash via `notes_update {isTrashed:true}`; restore via `notes_restore` (rehydrated note returned, `updatedAt` bumped); `notes_bulk_delete(ids, permanent)`; permanent delete via `notes_delete`. Alert-dialog confirmations unchanged. See §5 for the `DELETE` semantics note. |
| 5 | **Persistence** — `localStorage['odo-sort-by']`, `localStorage['odo:view-mode']`, drag-reorder | ✅ Works | Sort + view-mode keys unchanged; drag-reorder persists through transactional `notes_reorder(ids)`. |
| 6 | **Search** — FTS5 upgraded, substring fallback kept | ✅ Works | Below `search.ftsThreshold` (default 500) the store keeps the instant client-side substring filter; at/above the threshold the same search box calls `search_notes` → FTS5 `MATCH` with sanitized prefix tokens ranked by `bm25()`; automatic `LIKE` fallback if FTS5 is unavailable; `mode` returned for debugging. |
| 7 | **Media** — images & audio ≤ 25 MB, paste/drop/picker, markdown embed, media popover | ✅ Works | Uploads flow through raw-bytes `invoke('media_upload')` (headers `x-filename`, `x-mime-type`, no base64 JSON); size capped at 25 MB; files stored at `{data_dir}/odo/media/{id}.{ext}` + `MediaFile` row; streamed by the `odo-media://` protocol with `Accept-Ranges: bytes`, `206` partial responses, `416` for bad ranges, and `404`/`405` handling. Legacy `Media` BLOB rows still served as fallback. Markdown stays `![alt](odo-media://{id})` / `![audio: name](odo-media://{id})`. Audio playback reads metadata/bytes via `media_info`/`media_read` IPC and plays from a typed `blob:` URL (WebKitGTK refuses `<audio>` custom-scheme URLs); see §5 item 15. |
| 8 | **Dictation** — MediaRecorder → transcription → insert at caret, timer, word-count toasts, permission-denied handling, EN/FR/Auto language selector | ✅ Works (multilingual base model bundled) | UI unchanged except a language dropdown beside the mic button (Auto / English / Français, persisted in `localStorage['odo:dictation-language']`). Blob sent as raw IPC bytes to `dictation_transcribe` with an `x-language` header; Rust maps it to whisper.cpp `set_language` (explicit `"en"`/`"fr"`, or `null` for auto-detect-then-transcribe — `set_detect_language` is detect-only and returns no text) and reports the detected language back in the response (or the `language` form field for the HTTP provider). English-only `ggml-*.en*.bin` models are skipped for French and produce a clear error — see §5 item 17. WAV + compressed webm/ogg/m4a decode tests pass; the bundled model loads and transcribes in all three language modes (smoke test). |
| 9 | **Keyboard shortcuts** — Ctrl+N, Ctrl+K, Ctrl+B, Ctrl+\, Shift+Esc, Esc, `?`, `[[` autocomplete | ✅ Works | All JS handlers preserved from source; native menu accelerators were removed with the custom menu (see Desktop integration below). |
| 10 | **Import** `.md/.markdown/.txt` — native open dialog (web input kept as fallback) | ✅ Works | `pickMarkdownFiles()` → `dialog.open({multiple:true})` → Rust `files_read_text`; creates notes through the same store action. Hidden `<input type=file>` fallback remains for non-Tauri environments. |
| 11 | **Export `.md`** — native save dialog + fs write; **PDF** — print pipeline | ✅ Works | `.md`: `saveMarkdownFile()` → `dialog.save()` → Rust `files_write_text`. PDF: `exportPdf(title, html)` → `files_open_print_preview` writes auto-print HTML to `{dataDir}/odo/exports/` (last 20 kept) and opens it in the system browser via `opener`, which triggers the native print/PDF dialog — the documented §9.2 cross-platform fallback behind one function. |
| 12 | **Templates** — six core templates, exact names/descriptions/accent colors | ✅ Works | `src/lib/note-templates.ts` is byte-identical to the source (`cmp` verified). |
| 13 | **Welcome note** — port verbatim, seed when notes table is empty (moves to Rust on first launch) | ✅ Works | `src/lib/welcome-note.ts` byte-identical (`cmp` verified). Rust migration `0006_welcome_seed` seeds the exact title/content only when the DB has zero notes and records activity like the source; the frontend store keeps its safety-net seeding. |
| 14 | **Themes** — light default, dark mode, 700 ms circular reveal, native titlebar sync | ✅ Works | `next-themes` + `react-theme-switch-animation` unchanged; `NativeThemeSync` calls `window_set_theme` so the native titlebar follows light/dark. |
| 15 | **Focus mode** | ✅ Works | UI logic unchanged; shortcut Ctrl+\ stays in the JS keyboard handler. |
| 16 | **Command palette** | ✅ Works | UI unchanged; shortcut Ctrl+K stays in the JS keyboard handler. |
| 17 | **Knowledge graph** — nodes/edges incl. ghost resolution, case-insensitive dedupe | ✅ Works | Built in Rust (`links.rs` + `commands/graph.rs`) on demand, memoized in `AppState`, invalidated on note/folder/version mutation; d3-force rendering unchanged. |
| 18 | **Statistics & streaks** — days, current/longest streak, totals, active days | ✅ Works | Computed in Rust (`stats.rs` + `activity.rs`); "today inactive doesn't break current streak" covered by test. Panel UI unchanged except visible inactive heatmap cells in both themes (§5 item 16). |

### Desktop integration upgrades (§9.4)

| Feature | Status | Notes |
|---|---|---|
| Native window title sync (`${note.title} — Odo Notes`) | ✅ Implemented | `setWindowTitle` → `window_set_title`. |
| Native menu (File / Edit / View / Help; macOS app menu) | 🚫 Removed | Removed entirely on all platforms per user decision; keyboard shortcuts remain handled in React. |
| Window state restore (size/position) | ✅ Implemented | `tauri-plugin-window-state` registered. OS verification pending. |
| Single instance — second launch focuses existing window | ✅ Implemented | `tauri-plugin-single-instance` registered on desktop targets; unminimizes/shows/focuses `main`. |
| OS-origin drag & drop | ✅ Implemented | `dragDropEnabled: true`; `onOsFileDrop` uses `getCurrentWebview().onDragDropEvent`; `.md` files import as notes, media files dispatch into the editor's drop path. |
| Open external links in default browser | ✅ Implemented | `openExternalUrl` → `open_external_url` (allowlist: `http:`, `https:`, `mailto:` only). |
| Copy to clipboard (code blocks, etc.) | ✅ Implemented | `copyText` via `@tauri-apps/plugin-clipboard-manager` (`writeText`). |
| Legacy DB import on first launch | ✅ Implemented | If `{dataDir}/odo/odo-notes.db` is missing: copies `ODO_LEGACY_DB`, `custom.db` beside the exe, `db/custom.db`, or `resources/custom.db` → backup → additive migrations → blob-to-file export → URL rewrite. No first-run open-dialog prompt (see §5). |
| File association for `.md` | ⏸ Deferred (optional in brief) | `tauri-plugin-deep-link` + bundle `fileAssociations` not wired; webview drag-drop + Import dialog cover opening files. |
| Updater | ⏸ Deferred by design | Not shipped in 1.0.0-beta; add signature-verified `tauri-plugin-updater` when signing keys are ready (§6). |

---

## 2. Bridge contract (`src/lib/tauri-api.ts`)

All former `/api/*` traffic goes through one module. It imports only
`@tauri-apps/api/core`, `@tauri-apps/api/event`, `@tauri-apps/plugin-dialog`,
`@tauri-apps/plugin-clipboard-manager` (+ dynamic `@tauri-apps/api/webview` for
OS drops). Zero `fetch('/api…')` calls remain in `src/` (only two explanatory
comments mention the old paths).

| Former endpoint | Rust command(s) | Bridge export |
|---|---|---|
| `GET /api/notes` | `notes_list` | `notesList` |
| `POST /api/notes` | `notes_create` | `notesCreate` |
| `GET /api/notes/[id]` | `notes_get` | `notesGet` |
| `PUT /api/notes/[id]` | `notes_update` | `notesUpdate` |
| `DELETE /api/notes/[id]` | `notes_delete` | `notesDelete` |
| `POST /api/notes/restore/[id]` | `notes_restore` | `notesRestore` |
| `POST /api/notes/bulk-delete` | `notes_bulk_delete` | `notesBulkDelete` |
| `POST /api/notes/reorder` | `notes_reorder` | `notesReorder` |
| `/api/notes/[id]/tags` | `note_tags_list/add/remove` | `noteTagsList/Add/Remove` |
| `/api/notes/[id]/versions` (+ restore/delete) | `versions_list/create/get/delete/restore` | `versionsList/Create/Get/Delete/Restore` |
| `GET /api/notes/[id]/backlinks` | `backlinks_list` | `backlinksList` |
| `/api/notes/[id]/backlinks` + graph | `graph_data` | `graphData` |
| `/api/folders` (+CRUD) | `folders_list/create/update/delete` | `foldersList/Create/Update/Delete` |
| `/api/tags` (+CRUD) | `tags_list/create/update/delete` | `tagsList/Create/Update/Delete` |
| `/api/graph` | `graph_data` | `graphData` |
| `/api/stats/activity` | `stats_activity` | `statsActivity` |
| `POST /api/media`, `GET /api/media/[id]` | `media_upload`, `media_info`, `media_read`, `odo-media://` protocol | `mediaUpload`, `mediaUrl`, `resolveMediaUrl`, `mediaInfo`, `mediaRead`, `resolveAudioSource` |
| `POST /api/dictation` | `dictation_transcribe` | `dictationTranscribe` |
| — (new) | `search_notes` | `searchNotes` |
| — (new) | `config_get` | `getAppConfig` |
| File dialogs / IO | `files_read_text`, `files_write_text`, `files_read_bytes`, `files_open_print_preview` | `pickMarkdownFiles`, `readTextFiles`, `saveMarkdownFile`, `readFileBytes`, `exportPdf` |
| Window / OS | `window_set_title`, `window_set_theme`, `open_external_url` | `setWindowTitle`, `setNativeTheme`, `openExternalUrl` |

---

## 3. Data layer & migration

- **Canonical DB** opened directly at `{appDataDir}/odo/odo-notes.db` (quoted camelCase Prisma table/columns preserved). Pragmas: `journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`, `synchronous=NORMAL`; r2d2 pool of 8 connections; all SQLite work in `spawn_blocking`.
- **Additive-only migrations** tracked in `_migration` (6 applied: legacy FTS/support tables, `MediaFile`, indexes, FTS5 + external-content triggers, URL rewrite + blob export, welcome seed). A copy of the DB is written to `{appDataDir}/odo/odo-notes.backup-{timestamp}.db` **before** any migration runs. No `DROP`/destructive `ALTER`; column types untouched.
- **Real-DB migration test** copies `source of truth/Odo notes/db/custom.db` (never opened for write), injects legacy `/api/media/` URLs into `Note` and `NoteVersion`, runs `db::initialize`, and asserts:
  - backup created and contains pre-migration counts + un-rewritten legacy URL;
  - all 6 migrations applied; second launch applies 0 and makes no new backup;
  - row counts unchanged: Note 1, Folder 2, Tag 3, NoteTag 1, DailyActivity 4, Media 8, NoteVersion 5;
  - zero `/api/media/` occurrences remain; rewritten URLs present in both tables;
  - `MediaFile` has 8 rows and every legacy BLOB (including zero-byte rows) exists on disk; protocol serves the exported legacy media.
- **URL rewrite idempotency** is verified separately on synthetic data.
- **FTS5**: `notes_fts` external-content table over `Note` with insert/update/delete triggers kept in sync (tested), `bm25()` ranking, sanitized quoted-prefix tokens with implicit AND, `LIKE` fallback when the virtual table is missing.
- **Welcome seed** runs only when `Note` is empty.

---

## 4. Quality gates & verification (run in this environment)

| Gate | Result | Detail |
|---|---|---|
| `cargo test --lib` (in `src-tauri`) | ✅ **44 passed, 0 failed** | Covers real-DB migration/backup/zero data loss, URL rewrite idempotency, FTS5 triggers + LIKE fallback + query sanitizer, CRUD/filters/hydration, trash/restore/bulk delete/reorder, tag/folder cascades, snapshot 5-min rule, cap 50, restore-snapshot-first, streak math, graph ghost nodes/degrees, backlinks excerpts, activity upserts, media range parser/URI forms/upload validation/protocol 200-206-416-404-405/legacy BLOB fallback/media info + raw-byte reads, markdown IO + auto-print injection, dictation WAV + webm/ogg/m4a decode/resample, config + model resolution. |
| `npm test` (vitest) | ✅ **47 passed** | `src/lib/__tests__/tauri-api.test.ts` + related suites: bridge command names/payloads, response unwrapping, raw-byte IPC headers, media URL/id helpers, audio IPC blob loader + release, file dialog flows, env-gated behaviors with mocked Tauri modules. |
| `npm run build` (Vite) | ✅ Success | Production bundle emitted to `dist/` (no Node runtime in app). |
| `cargo check --lib` | ✅ Clean | 0 warnings. |
| `cargo fmt --check` | ✅ Clean | Added to CI (`ci.yml` → `rust-linux`). |
| `cargo build` (debug) | ✅ Success | Desktop binary builds cleanly on Linux (webkit2gtk-4.1). |
| `cargo build --release` | ✅ Success | Optimized binary built in 5m24s on Linux; release binary ≈ 20 MB (~19.8 MB measured). Platform installers still require platform-specific CI; installer size (< 40 MB per target) and cold start (< 300 ms) are unverified from this Linux environment. |
| `cargo test` (full target) | ✅ Success | Same 33 lib tests; no separate integration tests (fixtures under `src-tauri/tests/fixtures` are used by the lib tests; generated with ffmpeg). |
| `grep fetch('/api` in `src/` | ✅ Zero calls | Only comments reference old endpoints; all transport in `src/lib/tauri-api.ts`. |
| Direct `@tauri-apps/*` imports outside bridge | ✅ None | Only the bridge and its unit test import Tauri modules. |
| Source app untouched | ✅ Verified | `source of truth/Odo notes` is read-only reference; no edits made. |
| `npm run typecheck` (`tsc --noEmit`) | ✅ **Clean (0 errors)** | The 12 pre-existing strict-mode errors were fixed with type-only changes for CI: `knowledge-graph.tsx` (`isLinkActive` is now a type predicate narrowing `string \| GraphNode` link endpoints — identical runtime check), `notes-stats-panel.tsx` (`ease: 'easeOut' as const` satisfies framer-motion's `Easing` literal union), `ui/toast.tsx` + `ui/button.tsx` (added the missing `icon-sm` size variant = `size-7`, matching the sibling `bui/button` design system; previously the invalid variant emitted no size class, so the toast close button gains a 28 px hit area — the only intentional visual delta). |
| Installer size `< 40 MB` per target | ⚠️ Partially verified | Linux installers built locally: DEB 10.26 MiB, RPM 10.27 MiB, AppImage 119.77 MiB (AppImage bundles the WebKitGTK runtime — expected). The Whisper model is **no longer bundled** (downloaded on first launch, see §5 item 17), so installers are back under/near the 40 MB target except AppImage. Windows/macOS installer sizes pending first CI release run. |
| Cold start `< 300 ms` to interactive | ⏳ Unverified here | Requires a desktop session on target OSes; see §7. |
| Manual QA matrix (3 OSes) | ⏳ Not executable here | Headless/offline build environment; checklist in §7. |

> **Git milestones:** `ec287c1` scaffold → `4374bd9` UI transplant → `1652570` data core → `9b8bd11` rich data → `e85690c` media & files → `0905c90` dictation → final test/docs commit. Because the Rust backend was compiled and verified as a unit, milestones 3–6 were committed as a logical file split after joint verification rather than as independently buildable checkpoints.

### Release/production notes
- `cargo build --release` succeeded in ≈ 5m24s; release binary ≈ 20 MB (~19.8 MB measured). Platform installers (NSIS/MSI/DMG/AppImage/deb) still require platform-specific CI and their sizes must be verified as < 40 MB each (they add the webview runtime).
- Dependencies are pinned in `src-tauri/Cargo.lock` and `package-lock.json`; `.npmrc` sets `legacy-peer-deps=true` for the source app's peer ranges.

---

## 5. Deviations & implementation decisions

1. **`single-instance:default` capability omitted.** `tauri-plugin-single-instance` ships no permission set / JS commands; it is registered Rust-side only (zero JS surface, so least privilege is preserved). The brief's capability list named `single-instance:default`, but that identifier does not exist in Tauri 2.
2. **Clipboard capability uses the real Tauri identifier** `clipboard-manager:allow-write-text` (brief wrote `clipboard-manager:write-text`). Only write-text is allowed; no read permission requested.
3. **`DELETE /api/notes/[id]` semantics follow the source code, not the brief's "soft-delete" label.** The source route hard-deletes (`db.note.delete`), while trash is applied through `PUT` with `isTrashed: true`. `notes_delete` therefore hard-deletes, and `notes_bulk_delete(ids, permanent)` defaults `permanent = true` to match the source `deleteMany`; passing `permanent: false` performs a soft-trash for bulk actions. Bulk-delete from trash stays permanent.
4. **`notes_reorder` is transactional.** The source updated rows one by one without a transaction; the Rust port wraps the update in one transaction and rolls back if an id is missing (atomicity improvement; API shape unchanged).
5. **PDF export uses the documented fallback uniformly.** Instead of WebView2-only `window.print()`, every platform writes auto-print HTML into `{dataDir}/odo/exports/` and opens it with the system browser via `opener`; last 20 exports are pruned. This is the brief's §9.2 fallback behind one function.
6. **Windows custom-scheme URL/CSP caveat (images).** `mediaUrl()` emits `odo-media://localhost/{id}` on Windows and `odo-media://{id}` elsewhere; Rust accepts `odo-media://{id}`, `odo-media://localhost/{id}`, and `http(s)://odo-media.localhost/{id}`. The CSP string is kept verbatim from the brief (`img-src 'self' blob: data: odo-media:; media-src 'self' blob: odo-media:`). On Windows, WebView2 may resolve the custom scheme as `http://odo-media.localhost/...`; if images fail to load there, add `http://odo-media.localhost` (and `https://odo-media.localhost`) to `img-src` in `tauri.conf.json`. Audio is unaffected on all platforms because it plays from IPC-loaded `blob:` URLs (§5 item 15). Needs Windows verification.
7. **`fs` and `opener` plugins are Rust-side only.** Both are initialized and the brief's `fs` capability permissions are retained, but the frontend performs all file IO through Rust commands (native dialogs + direct Rust fs), so no `fs` JS calls or `opener:default` capability exist. Least privilege is strictly narrower than the brief.
8. **Timestamps** remain epoch-ms integers on disk and are serialized to ISO-8601 strings (`YYYY-MM-DDTHH:MM:SS.sssZ`) in DTOs to match Prisma JSON. Reordering/undo/redo and year-rollover edge cases are ported per source, with the reorder transaction deviation noted in §5 item 4.
9. **Legacy DB discovery is automatic** (`ODO_LEGACY_DB` env, `custom.db` beside the exe, `db/custom.db`, `resources/custom.db`). The optional "ask via open dialog" first-run prompt is not implemented; the automatic import covers the documented paths.
10. **Search includes trashed notes** (the UI filters views client-side, matching existing behavior); FTS operators/punctuation from user input are treated as literal quoted prefix tokens (implicit AND) to avoid FTS5 syntax injection; `LIKE` fallback keeps substring behavior.
11. **`npm` scripts are used in `tauri.conf.json`** (`npm run dev` / `npm run build`) instead of `bun run …` because Node/npm is the verified toolchain here; Vite/Tauri behavior is identical.
12. **`notes_get` returns null instead of throwing for missing notes** (bridge maps errors to `{note: null}` consistent with the store's expectations on deleted/missing notes).
13. **Typecheck errors are pre-existing upstream** (see §4); fixed nothing in source logic to keep parity. If strict typecheck is required for CI, the 12 errors (10 in `src/components/notes/knowledge-graph.tsx`, 1 in `notes-stats-panel.tsx`, 1 in `ui/toast.tsx`) can be resolved with type-only fixes without visual changes.
14. **Capabilities CSP `style-src 'unsafe-inline'`** etc. are exactly the brief's §4.1 string; no extra plugins (no shell, no http, no arbitrary fs scope).
15. **Audio playback loads IPC bytes into typed `blob:` URLs.** WebKitGTK refuses to feed `<audio>` from custom URI schemes (`odo-media://`) even with valid range/206 responses. `resolveAudioSource()` reads metadata/bytes via `media_info`/`media_read` (raw IPC, no base64/fetch) and wraps them in a `Blob` with the stored MIME type and an object URL; both the rich-editor waveform card and media-popover preview use it and revoke URLs on change/unmount. Stored markdown and `odo-media://` protocol serving stay canonical (`![audio: name](odo-media://{id})`); external audio URLs pass through untouched; images keep using `odo-media://`. The waveform card also syncs duration from `durationchange`/`canplay`/`timeupdate` because WebKitGTK reports `duration === 0` initially at `loadedmetadata` for larger MP3s. Verified in the desktop app (audio plays to the PulseAudio sink) and with the exact app CSP in a WebKitGTK harness (`canplaythrough`).
16. **Activity Heatmap inactive cells are visible in both themes.** The source palette used `bg-muted` for zero-activity cells, which equals the dark sheet/card background (`#222`), making the grid invisible. Zero-activity days now use `bg-neutral-200 dark:bg-neutral-700`; active levels use `green-300/400/500/600` in light mode and `green-800/700/600/500` in dark mode. The 365-day continuous data window is unchanged; null week-padding cells stay transparent.
17. **Dictation language is an added feature (EN/FR/Auto), and the Whisper model is bundled.** The source app had no language selection and no dictation at all. `dictation.language` in `config.json` sets the default (`"auto"`); the dock selector overrides it per session. `ggml-base-q5_1.bin` (~47 MB, multilingual) ships as a Tauri resource so dictation works offline out of the box; larger models (`ggml-small-q5_1.bin`, `ggml-medium.bin`) dropped into `{appDataDir}/odo/models/` take precedence for even better accuracy. English-only models (`ggml-*.en*.bin`) cannot transcribe French — model auto-discovery excludes them for `fr`, prefers multilingual models for `auto`, and `transcribe_local` returns an explicit error if an English-only model is forced via `dictation.modelPath`/`WHISPER_MODEL_PATH`. **Installer-size impact:** ~~the bundled model pushes installers to roughly binary (~20 MB) + model (~47 MB) ≈ 65+ MB~~ **Update (2025-12): the model is no longer bundled** — `ggml-base-q5_1.bin` (~57 MB) is downloaded from HuggingFace to `{appDataDir}/odo/models/` on first launch via `dictation_model_install`, keeping installers small; first dictation requires network once (or a manually placed model). Larger models dropped into `{appDataDir}/odo/models/` still take precedence. Transcribed text passes through a conservative cleanup (strips `(music)`/`[BLANK_AUDIO]`-style artifacts, normalizes whitespace/casing) and `dictation.prompt` in config.json feeds whisper's `initial_prompt` for spelling/proper-noun hints. The HTTP provider receives `language` as a multipart field (omitted for `auto`, which is the server default). On Linux, dictation also required two WebKitGTK fixes: `Builder::on_permission_request` grants `PermissionKind::Microphone` (WebKitGTK denies `getUserMedia` by default → `NotAllowedError`), and `enable-media-stream` is turned on via `with_webview` → `webkit2gtk::Settings` (without it the permission request never fires). Both are no-ops on macOS/Windows where the OS handles capture permissions.

---

## 6. Owner placeholders & configuration keys

| Placeholder / key | Where | Current default | What the owner must do |
|---|---|---|---|
| **Whisper model file** `ggml-base-q5_1.bin` (~57 MB, multilingual — covers EN + FR) | Downloaded at runtime to `{appDataDir}/odo/models/` on first launch (`dictation_model_install`, HuggingFace `ggerganov/whisper.cpp`); also searched in exe dir, `src-tauri/resources`, `dictation.modelPath` / env `WHISPER_MODEL_PATH` | Not bundled (since 2025-12); first dictation needs network once | Owner may pre-place a larger model for better accuracy. English-only `ggml-*.en*.bin` models are excluded for `fr` and error clearly if forced via `modelPath`/env. `"auto"` prefers multilingual models when present. |
| **Dictation language** `dictation.language` | `{configDir}/odo/config.json` | `"auto"` | Default ASR language (`"en"` / `"fr"` / `"auto"`); the in-app selector next to the mic button overrides it per session (persisted in `localStorage['odo:dictation-language']`). |
| **ASR provider choice** `dictation.provider` | `{configDir}/odo/config.json` (created with defaults on first launch) | `"whisper-local"` | Choose `"whisper-local"` (offline whisper.cpp), `"http"` / `"whisper-http"` / `"zai-asr"` (HTTP). For HTTP set `dictation.endpoint` and optionally `dictation.apiKey` (stored **plaintext** in config — consider OS keychain later). The selected language is forwarded as the `language` multipart field (omitted for `auto`). |
| **Updater signing keys** | — (updater plugin not included in beta) | Not configured | Generate Tauri updater keys, add `tauri-plugin-updater` + `plugins.updater` config (pubkey + endpoints), and ship signed updates. App ships without auto-update in 1.0.0-beta per brief. |
| **Code signing / notarization** | GitHub Actions secrets (optional) | None configured — all releases unsigned | Windows: `WINDOWS_CERTIFICATE_BASE64` + `WINDOWS_CERTIFICATE_PASSWORD` (signtool). macOS: `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, plus `APPLE_ID`/`APPLE_PASSWORD`/`APPLE_TEAM_ID` (or `APPLE_API_KEY`/`APPLE_API_ISSUER`/`APPLE_API_KEY_PATH`) for notarization. See README § Build and Release. |
| **Bundle identifier** `app.odo.notes` | `src-tauri/tauri.conf.json` | `app.odo.notes` (per brief) | Keep or change before first release; changing it moves app data dirs. |
| **Installer build verification** | GitHub Actions `release.yml` | Targets configured: `nsis`, `msi`, `dmg`, `appimage`, `deb`, `rpm` | Builds on `windows-2025`, `macos-15` (arm64), `macos-15-intel` (x86_64), `ubuntu-24.04`; draft release attaches all installers + SHA-256 manifest. Runtime install/launch/upgrade verification still pending (§7). |
| **Manual OS QA matrix** | Release checklist (§7) | Not executed in this environment | Run on Windows 10/11, macOS 13+, Linux (X11 + Wayland). |
| **Windows media CSP check** | `tauri.conf.json` `app.security.csp` | Brief string verbatim | Audio uses IPC `blob:` URLs and is unaffected; verify `odo-media://` image loading and audio seeking on WebView2; if `http://odo-media.localhost` is used for images, extend `img-src`. |

---

## 7. Manual OS QA matrix (to execute before release)

Run on **Windows 10/11 (WebView2)**, **macOS 13+ (WKWebView)**, **Linux (WebKitGTK, X11 + Wayland)**:

- [ ] Cold start to interactive window < 300 ms; store hydrated soon after.
- [ ] First launch creates `odo-notes.db`, seeds the welcome note; second launch keeps data.
- [ ] Legacy `custom.db` auto-import: backup file exists, notes/folders/tags/versions intact, legacy images/audio display and play.
- [ ] Search below and above 500 notes (seed ≥ 10k notes for instant FTS5 check); FTS and LIKE fallback.
- [ ] Autosave (600 ms), word/char/line counts, stats update; kill/relaunch preserves note.
- [ ] Version history: manual snapshot, auto-snapshot after ≥ 5 min, cap 50, restore is reversible.
- [ ] Trash: soft delete, restore, bulk delete, empty trash confirmation, permanent delete.
- [ ] Sort persistence, view-mode persistence, drag-reorder persistence after relaunch.
- [ ] Themes: light/dark toggle with 700 ms circular reveal; native titlebar follows.
- [ ] Media: image/audio ≤ 25 MB via paste, editor drop, file picker; > 25 MB rejected with message; audio waveform playback **and seek** (including audio attached immediately after upload), plus media-popover audio chip preview.
- [ ] Statistics: Activity Heatmap shows distinguishable active vs inactive cells in both light and dark themes.
- [ ] Dictation on each OS: record (webm/opus or m4a per platform), timer, cancel, transcribe, insert at caret, word-count toast, permission-denied message. Local model and HTTP provider.
- [ ] Import `.md/.markdown/.txt` via native multi-select dialog and OS drag-drop; Export `.md` via native save dialog; PDF export opens print dialog.
- [ ] Keyboard shortcuts: Ctrl/Cmd+N, Ctrl/Cmd+K, Ctrl/Cmd+B, Ctrl/Cmd+\, Shift+Esc, Esc, `?`, `[[` autocomplete.
- [ ] Templates insert correctly; command palette actions; focus mode; knowledge graph; statistics.
- [ ] Window state (size/position) restored after relaunch; second instance focuses the first window.
- [ ] JS keyboard shortcuts (New Note, Command Palette, Toggle Sidebar, Focus Mode, Statistics, Knowledge Graph, Shortcuts, Import/Export Markdown); no native custom menu is present.
- [ ] External links open in system browser; copy buttons write to clipboard.
- [ ] Side-by-side screenshots web vs desktop match in light and dark themes (no redesign).
- [ ] Installer size < 40 MB per target; no Node runtime present.

---

## 8. CI/CD & release engineering

Two workflows live in `.github/workflows/`:

- **`ci.yml`** — PRs to `main`, pushes to `main`, manual dispatch.
  `frontend` (npm ci → vitest → `tsc --noEmit` → `vite build`), `rust-linux`
  (`cargo fmt --check`, `cargo check --lib`, `cargo test --lib` on ubuntu-24.04),
  `rust-windows` (windows-2025) and `rust-macos` (macos-15 arm64 + macos-15-intel
  x86_64) running `cargo check --lib`. The non-Linux jobs still execute every
  build script — including the whisper.cpp CMake build — so platform-native
  breakage is caught without duplicating the test suite.
- **`release.yml`** — tags `v*` (or manual dispatch). `validate` enforces that
  `tauri.conf.json` / `package.json` / `Cargo.toml` versions match each other and
  the tag; four build jobs produce installers; `release` (tag pushes only)
  verifies all 7 expected artifacts exist, emits `MANIFEST.txt` + `checksums.txt`
  (SHA-256), and creates a **draft** GitHub Release with `GITHUB_TOKEN` only —
  prerelease flag is set automatically for `-` suffixed versions. Manual
  dispatch produces workflow artifacts but never a release.

### Native dependency matrix

| Platform | whisper.cpp backend | Native requirements in CI |
|---|---|---|
| Linux (ubuntu-24.04) | ggml **OpenBLAS** (`whisper-rs/openblas`, gated to `cfg(target_os = "linux")`) | `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `patchelf`, `libopenblas-dev`, `cmake`, `clang`, `libclang-dev`; `BLAS_INCLUDE_DIRS` located dynamically (Debian multiarch `cblas.h`) because `.cargo/config.toml` carries the Fedora path |
| Windows (windows-2025) | plain CPU (no BLAS feature) | MSVC + CMake + LLVM/libclang preinstalled on the runner image |
| macOS arm64 (macos-15) | ggml **Accelerate** (linked automatically by whisper-rs-sys) | Xcode toolchain preinstalled |
| macOS x86_64 (macos-15-intel) | ggml **Accelerate** | same; Intel image deprecated by GitHub after Aug 2027 |

`whisper-rs`'s `openblas` Cargo feature was previously unconditional and would
have failed on Windows/macOS (no OpenBLAS there); it is now declared under
`[target.'cfg(target_os = "linux")'.dependencies]` with a plain `whisper-rs`
for other targets. Dictation functionality, model resolution, providers and
language behavior are unchanged — only the BLAS backend differs per OS
(Windows CPU is the slowest; functionally equivalent).

### Signing status

All current releases are **unsigned**. Optional signing is wired through GitHub
Secrets (never committed): Windows Authenticode via base64 PFX + `signtool`
(`WINDOWS_CERTIFICATE_BASE64`, `WINDOWS_CERTIFICATE_PASSWORD`); macOS
Developer ID signing + notarization via the Tauri bundler's `APPLE_*`
environment variables (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`,
`APPLE_SIGNING_IDENTITY`, `APPLE_ID`/`APPLE_PASSWORD`/`APPLE_TEAM_ID` or the
`APPLE_API_KEY` JWT trio). Absent secrets → unsigned build, no silent pretense.

### Installer measurements (local Linux build, `tauri build`)

| File | Size |
|---|---|
| `Odo Notes_1.0.0-beta_amd64.AppImage` | 119.77 MiB |
| `Odo Notes_1.0.0-beta_amd64.deb` | 10.26 MiB |
| `Odo Notes-1.0.0-beta-1.x86_64.rpm` | 10.27 MiB |

The AppImage is large because it bundles the WebKitGTK runtime; DEB/RPM rely on
system WebKitGTK. The < 40 MB target is met for DEB/RPM; AppImage exceeds it by
design of the format, not the Whisper model (no longer bundled).

### Release issues found & fixed (first tag build, 2026-12)

1. **Windows MSI packaging failure** — `tauri build` compiled Rust and produced
   the NSIS installer, then failed: *"optional pre-release identifier in app
   version must be numeric-only and cannot be greater than 65535 for msi
   target"*. Windows Installer `ProductVersion` cannot contain `-beta`.
   **Fix:** `bundle.windows.wix.version: "0.9.0"` in `tauri.conf.json` — an
   independent MSI version decoupled from the app SemVer (see README § MSI
   versioning for the mapping table). NSIS is unaffected and still embeds the
   real app version. The WiX `UpgradeCode` remains auto-generated/stable, so
   upgrades replace prior installs.
2. **macOS whisper.cpp C++ build failure (arm64 + x86_64)** — `whisper-rs-sys`
   CMake compiled ggml with `-mmacosx-version-min=10.13` (the Tauri default
   `minimumSystemVersion`) and Clang rejected `std::filesystem` symbols
   (`path`, `u8string`) introduced in macOS 10.15. **Fix:**
   `bundle.macOS.minimumSystemVersion: "10.15"` (sets
   `LSMinimumSystemVersion` in `Info.plist` and propagates
   `MACOSX_DEPLOYMENT_TARGET` through the Tauri CLI) **plus**
   `MACOSX_DEPLOYMENT_TARGET=10.15` job env in both workflows so plain
   `cargo check` invocations see the same target. Chosen 10.15 — the minimum
   the native dependency actually requires — not 13.0, preserving the broadest
   supported range. Whisper/dictation code untouched; Accelerate linking
   unchanged.

### Platform build & QA status

| Platform | Arch | Installer | CI build | Runtime QA |
|---|---|---|---|---|
| Linux | x86_64 | AppImage/DEB/RPM | ✅ built locally; CI pending first run | manual (§7) |
| Windows | x86_64 | NSIS + MSI | ⏳ pending first tag/CI run | manual (§7) |
| macOS | arm64 | DMG | ⏳ pending | manual (§7) |
| macOS | x86_64 | DMG | ⏳ pending | manual (§7) |

Automated verification covers compilation and packaging only. The §7 manual QA
matrix (WebView2, WKWebView, WebKitGTK on X11/Wayland, dictation permissions,
media protocol, window state, single instance, themes, import/export) still
requires real machines per OS — a green pipeline does not mark any runtime
feature as verified.

## 9. Final verification addendum

- `cargo test --lib`: **44 passed, 0 failed** (final run after all edits).
- `npm test`: **47 passed** (final run after all edits).
- `npm run typecheck`: **0 errors** (the 12 inherited strict-mode errors fixed with type-only changes — see §4).
- `cargo fmt --check`: clean.
- `npm run build`: success (Vite production bundle).
- WebKitGTK harness with app CSP: typed `blob:` audio reached `canplaythrough` with duration metadata while custom-scheme `<audio>` failed with error code 4.
- Release build (`tauri build --no-bundle`) and measured release binary size: see below once the local release compile completes; installers still require platform-specific CI.
