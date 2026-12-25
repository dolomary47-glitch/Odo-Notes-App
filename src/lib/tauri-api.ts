/**
 * tauri-api.ts — THE single bridge between the ported React UI and the Rust core.
 *
 * Every former `/api/*` REST call now goes through a function exported here.
 * Each function keeps the exact JSON shape the REST route returned, so the
 * store and components are a transport-only diff from the Next.js app.
 *
 * No component/store/lib file may import `invoke` (or any Tauri plugin)
 * directly — everything funnels through this module.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { writeText as clipboardWriteText } from '@tauri-apps/plugin-clipboard-manager';

// ── DTO shapes (identical to what Prisma's `include` produced) ──────────────

export interface RawTagDto {
  id: string;
  name: string;
  color: string;
  createdAt: string;
  _count?: { notes: number };
}

export interface RawFolderDto {
  id: string;
  name: string;
  icon: string;
  color: string;
  parentId: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  _count?: { notes: number; children: number };
}

export interface RawNoteDto {
  id: string;
  title: string;
  content: string;
  folderId: string | null;
  isFavorite: boolean;
  isPinned: boolean;
  isTrashed: boolean;
  wordCount: number;
  charCount: number;
  accentColor: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  folder: RawFolderDto | null;
  tags: { noteId?: string; tagId?: string; tag: RawTagDto }[];
}

export interface NoteVersionMetaDto {
  id: string;
  title: string;
  wordCount: number;
  charCount: number;
  source: string;
  createdAt: string;
}

export interface NoteVersionFullDto extends NoteVersionMetaDto {
  noteId?: string;
  content: string;
}

export interface BacklinksResponse {
  backlinks: {
    id: string;
    title: string;
    excerpt: string;
    accentColor: string | null;
    updatedAt: string;
  }[];
  title: string;
}

export interface GraphDataResponse {
  nodes: {
    id: string;
    title: string;
    folderId: string | null;
    accentColor: string | null;
    isFavorite: boolean;
    wordCount: number;
    updatedAt: string;
    degree: number;
  }[];
  edges: { source: string; target: string }[];
  ghosts: { id: string; title: string; degree: number }[];
  folders: { id: string; name: string; color: string }[];
}

export interface ActivityDay {
  date: string;
  words: number;
  notes: number;
  edits: number;
}

export interface ActivityResponse {
  days: ActivityDay[];
  currentStreak: number;
  longestStreak: number;
  totalWords: number;
  totalNotesCreated: number;
  activeDays: number;
}

export interface UploadedMedia {
  id: string;
  url: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface MediaInfo {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
}

export interface ResolvedAudioSource {
  /** URL suitable for `<audio src>`. */
  url: string;
  /** Releases any temporary object URL; no-op for direct/external URLs. */
  release: () => void;
}

export interface DictationResponse {
  text: string;
  words: number;
  provider: string;
  language?: string;
}

export type DictationLanguage = 'auto' | 'en' | 'fr';

export interface AppConfig {
  dictation: {
    provider: string; // "whisper-local" | "http"
    modelPath?: string | null;
    endpoint?: string | null;
    apiKey?: string | null;
    language?: string; // "auto" | "en" | "fr"
  };
  search: {
    ftsThreshold: number;
  };
}

export interface NotesFilter {
  all?: boolean;
  folderId?: string;
  search?: string;
  isFavorite?: boolean;
  isTrashed?: boolean;
  tag?: string;
}

export interface NoteCreateInput {
  title?: string;
  content?: string;
  folderId?: string | null;
  accentColor?: string | null;
}

export interface FolderCreateInput {
  name: string;
  icon?: string;
  color?: string;
}

export interface FolderUpdateInput {
  name?: string;
  icon?: string;
  color?: string;
}

export interface TagCreateInput {
  name: string;
  color?: string;
}

export interface TagUpdateInput {
  name?: string;
  color?: string;
}

export interface MarkdownFile {
  name: string;
  content: string;
}

// ── Environment helpers ─────────────────────────────────────────────────────

/** True when running inside the Tauri webview (vs. a plain browser/vitest). */
export function isTauriEnv(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  );
}

function isWindowsPlatform(): boolean {
  return typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
}

const MEDIA_SCHEME = 'odo-media';

/**
 * Platform-aware media URL helper.
 * On Windows the webview serves custom schemes via `http://<scheme>.localhost/`;
 * macOS/Linux accept `odo-media://{id}` directly. `id` is the media row id.
 */
export function mediaUrl(id: string): string {
  return isWindowsPlatform()
    ? `${MEDIA_SCHEME}://localhost/${id}`
    : `${MEDIA_SCHEME}://${id}`;
}

/** Normalise a stored `odo-media://…` reference for the current platform. */
export function resolveMediaUrl(src: string | null | undefined): string {
  if (!src) return '';
  if (!isWindowsPlatform()) return src;
  const m = /^odo-media:\/\/(?:localhost\/)?(.+)$/.exec(src);
  if (!m) return src;
  return `${MEDIA_SCHEME}://localhost/${m[1]}`;
}

/**
 * Extract the media row id from any supported custom-scheme reference:
 * `odo-media://{id}`, `odo-media://localhost/{id}`, or
 * `http(s)://odo-media.localhost/{id}`. Returns null for external URLs.
 */
export function mediaIdFromUrl(src: string | null | undefined): string | null {
  if (!src) return null;
  const clean = src.trim().split(/[?#]/, 1)[0];
  const lower = clean.toLowerCase();
  let rest: string;
  if (lower.startsWith(`${MEDIA_SCHEME}://`)) {
    rest = clean.slice(`${MEDIA_SCHEME}://`.length);
  } else if (lower.startsWith('http://odo-media.localhost/')) {
    rest = clean.slice('http://odo-media.localhost/'.length);
  } else if (lower.startsWith('https://odo-media.localhost/')) {
    rest = clean.slice('https://odo-media.localhost/'.length);
  } else if (
    lower === 'http://odo-media.localhost' ||
    lower === 'https://odo-media.localhost'
  ) {
    rest = '';
  } else {
    return null;
  }

  rest = rest.replace(/^\/+/, '');
  if (/^localhost(?:\/|$)/i.test(rest)) {
    rest = rest.slice('localhost'.length).replace(/^\/+/, '');
  }
  const segment = rest.split('/')[0] ?? '';
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function toUint8Array(
  result: ArrayBuffer | ArrayBufferView | number[]
): Uint8Array<ArrayBuffer> {
  if (result instanceof ArrayBuffer) return new Uint8Array(result);
  if (ArrayBuffer.isView(result)) {
    const view = result as ArrayBufferView;
    const copy = new Uint8Array(view.byteLength);
    copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    return copy;
  }
  return Uint8Array.from(result as number[]);
}

// ── Config ──────────────────────────────────────────────────────────────────

export async function getAppConfig(): Promise<AppConfig> {
  return invoke<AppConfig>('config_get');
}

// ── Dictation model install ─────────────────────────────────────────────────

export interface DictationModelStatus {
  needed: boolean;
  installed: boolean;
  path: string | null;
}

export interface DictationModelProgress {
  phase: string;
  receivedBytes: number;
  totalBytes: number;
}

/** Whether the local whisper model is required and already present. */
export async function dictationModelStatus(): Promise<DictationModelStatus> {
  return invoke<DictationModelStatus>('dictation_model_status');
}

/**
 * Download the default whisper model into the app-data models dir.
 * `onProgress` receives streamed `{phase, receivedBytes, totalBytes}` updates
 * over a Tauri Channel; resolves with the post-install status.
 */
export async function ensureDictationModel(
  onProgress: (progress: DictationModelProgress) => void
): Promise<DictationModelStatus> {
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<DictationModelProgress>();
  channel.onmessage = onProgress;
  return invoke<DictationModelStatus>('dictation_model_install', {
    onProgress: channel,
  });
}

// ── Notes ───────────────────────────────────────────────────────────────────

export async function notesList(filter: NotesFilter = {}): Promise<{ notes: RawNoteDto[] }> {
  const notes = await invoke<RawNoteDto[]>('notes_list', { filter });
  return { notes };
}

export async function notesCreate(data: NoteCreateInput = {}): Promise<{ note: RawNoteDto }> {
  const note = await invoke<RawNoteDto>('notes_create', { data });
  return { note };
}

export async function notesGet(id: string): Promise<{ note: RawNoteDto | null }> {
  try {
    const note = await invoke<RawNoteDto | null>('notes_get', { id });
    return { note: note ?? null };
  } catch {
    return { note: null };
  }
}

export async function notesUpdate(
  id: string,
  patch: Record<string, unknown>
): Promise<{ note: RawNoteDto }> {
  const note = await invoke<RawNoteDto>('notes_update', { id, patch });
  return { note };
}

export async function notesDelete(id: string): Promise<{ success: true }> {
  await invoke('notes_delete', { id });
  return { success: true };
}

export async function notesRestore(
  id: string
): Promise<{ success: true; note: RawNoteDto | null }> {
  const note = await invoke<RawNoteDto | null>('notes_restore', { id });
  return { success: true, note: note ?? null };
}

export async function notesBulkDelete(
  ids: string[],
  permanent = true
): Promise<{ success: true; count: number }> {
  const count = await invoke<number>('notes_bulk_delete', { ids, permanent });
  return { success: true, count };
}

export async function notesReorder(orderedIds: string[]): Promise<{ success: true }> {
  await invoke('notes_reorder', { ids: orderedIds });
  return { success: true };
}

// ── Note tags ───────────────────────────────────────────────────────────────

export async function noteTagsList(noteId: string): Promise<{ tags: RawTagDto[] }> {
  const tags = await invoke<RawTagDto[]>('note_tags_list', { noteId });
  return { tags };
}

export async function noteTagsAdd(noteId: string, tagId: string): Promise<{ success: true }> {
  await invoke('note_tags_add', { noteId, tagId });
  return { success: true };
}

export async function noteTagsRemove(noteId: string, tagId: string): Promise<{ success: true }> {
  await invoke('note_tags_remove', { noteId, tagId });
  return { success: true };
}

// ── Versions ────────────────────────────────────────────────────────────────

export async function versionsList(
  noteId: string
): Promise<{ versions: NoteVersionMetaDto[] }> {
  const versions = await invoke<NoteVersionMetaDto[]>('versions_list', { noteId });
  return { versions };
}

export async function versionsCreate(
  noteId: string
): Promise<{ version: NoteVersionFullDto }> {
  const version = await invoke<NoteVersionFullDto>('versions_create', { noteId });
  return { version };
}

export async function versionsGet(
  noteId: string,
  versionId: string
): Promise<{ version: NoteVersionFullDto | null }> {
  try {
    const version = await invoke<NoteVersionFullDto | null>('versions_get', {
      noteId,
      versionId,
    });
    return { version: version ?? null };
  } catch {
    return { version: null };
  }
}

export async function versionsDelete(
  noteId: string,
  versionId: string
): Promise<{ success: true }> {
  await invoke('versions_delete', { noteId, versionId });
  return { success: true };
}

export async function versionsRestore(
  noteId: string,
  versionId: string
): Promise<{ note: RawNoteDto }> {
  const note = await invoke<RawNoteDto>('versions_restore', { noteId, versionId });
  return { note };
}

// ── Backlinks / graph / search / stats ──────────────────────────────────────

export async function backlinksList(noteId: string): Promise<BacklinksResponse> {
  return invoke<BacklinksResponse>('backlinks_list', { id: noteId });
}

export async function graphData(): Promise<GraphDataResponse> {
  return invoke<GraphDataResponse>('graph_data');
}

export async function searchNotes(
  query: string
): Promise<{ notes: RawNoteDto[]; mode: string }> {
  return invoke<{ notes: RawNoteDto[]; mode: string }>('search_notes', { query });
}

export async function statsActivity(): Promise<ActivityResponse> {
  return invoke<ActivityResponse>('stats_activity');
}

// ── Folders ─────────────────────────────────────────────────────────────────

export async function foldersList(): Promise<{ folders: RawFolderDto[] }> {
  const folders = await invoke<RawFolderDto[]>('folders_list');
  return { folders };
}

export async function foldersCreate(data: FolderCreateInput): Promise<{ folder: RawFolderDto }> {
  const folder = await invoke<RawFolderDto>('folders_create', { data });
  return { folder };
}

export async function foldersUpdate(
  id: string,
  data: FolderUpdateInput
): Promise<{ folder: RawFolderDto }> {
  const folder = await invoke<RawFolderDto>('folders_update', { id, data });
  return { folder };
}

export async function foldersDelete(id: string): Promise<{ success: true }> {
  await invoke('folders_delete', { id });
  return { success: true };
}

// ── Tags ────────────────────────────────────────────────────────────────────

export async function tagsList(): Promise<{ tags: RawTagDto[] }> {
  const tags = await invoke<RawTagDto[]>('tags_list');
  return { tags };
}

export async function tagsCreate(data: TagCreateInput): Promise<{ tag: RawTagDto }> {
  const tag = await invoke<RawTagDto>('tags_create', { data });
  return { tag };
}

export async function tagsUpdate(id: string, data: TagUpdateInput): Promise<{ tag: RawTagDto }> {
  const tag = await invoke<RawTagDto>('tags_update', { id, data });
  return { tag };
}

export async function tagsDelete(id: string): Promise<{ success: true }> {
  await invoke('tags_delete', { id });
  return { success: true };
}

// ── Media ───────────────────────────────────────────────────────────────────

/**
 * Upload an image/audio file (≤25 MB) as raw bytes (no base64/JSON bloat).
 * Returns the media URL that can be embedded in note markdown.
 */
export async function mediaUpload(file: File): Promise<UploadedMedia> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const id = await invoke<string>('media_upload', bytes, {
    headers: {
      'x-filename': encodeURIComponent(file.name || 'untitled'),
      'x-mime-type': file.type || 'application/octet-stream',
    },
  });
  return {
    id,
    url: mediaUrl(id),
    name: file.name || 'untitled',
    mimeType: file.type,
    size: file.size,
  };
}

/** Read metadata for a stored media row (filename, MIME type, size). */
export async function mediaInfo(id: string): Promise<MediaInfo> {
  return invoke<MediaInfo>('media_info', { id });
}

/** Read a stored media row's raw bytes via IPC. */
export async function mediaRead(id: string): Promise<Uint8Array<ArrayBuffer>> {
  const result = await invoke<ArrayBuffer | number[]>('media_read', { id });
  return toUint8Array(result);
}

/**
 * Resolve a stored media URL into something an `<audio>` element can play.
 *
 * WebKitGTK refuses to load `<audio>` directly from custom URI schemes even
 * with valid range responses, so media-library references are fetched over
 * IPC and wrapped in a typed `blob:` URL. External URLs pass through
 * unchanged, and non-Tauri/dev environments keep the platform media URL.
 */
export async function resolveAudioSource(
  src: string | null | undefined
): Promise<ResolvedAudioSource> {
  const raw = (src ?? '').trim();
  if (!raw) return { url: '', release: () => {} };
  const id = mediaIdFromUrl(raw);
  if (!id) return { url: raw, release: () => {} };
  if (!isTauriEnv()) {
    return { url: resolveMediaUrl(raw), release: () => {} };
  }

  const [info, bytes] = await Promise.all([mediaInfo(id), mediaRead(id)]);
  const mimeType = (info.mimeType || '').trim() || 'application/octet-stream';
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  return { url, release: () => URL.revokeObjectURL(url) };
}

// ── Dictation ───────────────────────────────────────────────────────────────

/** Send recorded audio bytes to the Rust ASR pipeline; returns `{text, words, provider}`. */
export async function dictationTranscribe(
  blob: Blob,
  ext: string,
  language: DictationLanguage = 'auto'
): Promise<DictationResponse> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return invoke<DictationResponse>('dictation_transcribe', bytes, {
    headers: {
      'x-mime-type': blob.type || 'audio/webm',
      'x-filename': `dictation.${ext}`,
      'x-language': language,
    },
  });
}

// ── Files: dialogs, import/export, print ────────────────────────────────────

/** Native multi-select open dialog for `.md/.markdown/.txt`, read in Rust. */
export async function pickMarkdownFiles(): Promise<MarkdownFile[]> {
  if (!isTauriEnv()) return [];
  const selected = await openDialog({
    multiple: true,
    filters: [{ name: 'Markdown & Text', extensions: ['md', 'markdown', 'txt'] }],
  });
  if (!selected) return [];
  const paths = (Array.isArray(selected) ? selected : [selected]).filter(
    (p): p is string => typeof p === 'string' && p.length > 0
  );
  if (paths.length === 0) return [];
  return invoke<MarkdownFile[]>('files_read_text', { paths });
}

/** Native save dialog + Rust fs write for Export .md. */
export async function saveMarkdownFile(title: string, contents: string): Promise<boolean> {
  if (!isTauriEnv()) return false;
  const safe = (title || 'note').replace(/[\\/:*?"<>|]/g, '-').trim() || 'note';
  const path = await saveDialog({
    defaultPath: safe.toLowerCase().endsWith('.md') ? safe : `${safe}.md`,
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (!path) return false;
  await invoke('files_write_text', { path, contents });
  return true;
}

/** Read arbitrary dropped files (OS-origin drag/drop) as text via Rust. */
export async function readTextFiles(paths: string[]): Promise<MarkdownFile[]> {
  if (paths.length === 0) return [];
  return invoke<MarkdownFile[]>('files_read_text', { paths });
}

/**
 * OS-origin drag & drop: subscribe to Tauri webview drop events.
 * The handler receives the dropped absolute paths (read them via
 * `readTextFiles` / `readFileBytes`).
 */
export async function onOsFileDrop(
  handler: (paths: string[]) => void
): Promise<UnlistenFn> {
  if (!isTauriEnv()) return () => {};
  try {
    const { getCurrentWebview } = await import('@tauri-apps/api/webview');
    return await getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === 'drop') {
        const paths = event.payload.paths ?? [];
        if (paths.length > 0) handler(paths);
      }
    });
  } catch {
    return () => {};
  }
}

/** Read an arbitrary file as raw bytes via Rust (OS-origin media drop). */
export async function readFileBytes(path: string): Promise<Uint8Array<ArrayBuffer>> {
  const result = await invoke<ArrayBuffer | number[]>('files_read_bytes', { path });
  return toUint8Array(result);
}

/**
 * Platform-aware PDF export. The desktop path writes the printable HTML to
 * the app's exports folder and opens it in the system browser via the opener
 * plugin (the browser's `window.print()` triggers the native print/PDF dialog
 * on every OS — required fallback for WKWebView/GTK, and the reliable route
 * on WebView2 where `window.open()` popups are not wired to print).
 */
export async function exportPdf(title: string, html: string): Promise<void> {
  if (!isTauriEnv()) {
    const printWindow = window.open('', '_blank');
    if (printWindow) {
      printWindow.document.write(html);
      printWindow.document.close();
      printWindow.print();
    }
    return;
  }
  await invoke('files_open_print_preview', { title, html });
}

/** Open an external http(s)/mailto link in the system browser. */
export async function openExternalUrl(href: string): Promise<void> {
  const trimmed = (href || '').trim();
  if (!/^(https?:|mailto:)/i.test(trimmed)) return;
  if (!isTauriEnv()) {
    window.open(trimmed, '_blank', 'noopener,noreferrer');
    return;
  }
  try {
    await invoke('open_external_url', { url: trimmed });
  } catch (error) {
    console.error('Failed to open external URL:', error);
  }
}

/** Copy text using the Tauri clipboard plugin (falls back to the web API). */
export async function copyText(text: string): Promise<void> {
  if (isTauriEnv()) {
    try {
      await clipboardWriteText(text);
      return;
    } catch {
      /* fall through to navigator.clipboard */
    }
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    /* clipboard unavailable */
  }
}

// ── Window / theme / menu integration ───────────────────────────────────────

/** Sync the native window title with the `document.title` the UI computes. */
export async function setWindowTitle(title: string): Promise<void> {
  if (!isTauriEnv()) return;
  try {
    await invoke('window_set_title', { title });
  } catch {
    /* window unavailable */
  }
}

/** Sync the native titlebar theme with next-themes. */
export async function setNativeTheme(theme: 'light' | 'dark'): Promise<void> {
  if (!isTauriEnv()) return;
  try {
    await invoke('window_set_theme', { theme });
  } catch {
    /* theme unavailable */
  }
}

/** Subscribe to native menu actions emitted by Rust (`odo:menu` events). */
export async function onMenuAction(
  handler: (action: string) => void
): Promise<UnlistenFn> {
  if (!isTauriEnv()) return () => {};
  try {
    return await listen<string>('odo:menu', (event) => handler(event.payload));
  } catch {
    return () => {};
  }
}
