/**
 * DTO-shape tests for the single bridge (`src/lib/tauri-api.ts`).
 *
 * Every bridge function is exercised with `@tauri-apps/api/core` mocked so we
 * assert three things:
 *   1. the exact Rust command name and argument payload sent over IPC,
 *   2. the exact JSON envelope returned to the store/components (matching the
 *      old Next.js `/api/*` route shapes), and
 *   3. the raw-bytes upload/dictation header contract.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { writeText as clipboardWriteText } from '@tauri-apps/plugin-clipboard-manager';

import * as api from '../tauri-api';
import type {
  ActivityResponse,
  BacklinksResponse,
  DictationResponse,
  GraphDataResponse,
  RawFolderDto,
  RawNoteDto,
  RawTagDto,
} from '../tauri-api';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));

const invokeMock = vi.mocked(invoke);
const listenMock = vi.mocked(listen);
const openDialogMock = vi.mocked(openDialog);
const saveDialogMock = vi.mocked(saveDialog);
const clipboardMock = vi.mocked(clipboardWriteText);

const TAG: RawTagDto = {
  id: 'tag_1',
  name: 'Ideas',
  color: '#22C55E',
  createdAt: '2026-01-02T03:04:05.000Z',
  _count: { notes: 2 },
};

const FOLDER: RawFolderDto = {
  id: 'folder_1',
  name: 'Work',
  icon: '📁',
  color: '#1A1A1A',
  parentId: null,
  sortOrder: 0,
  createdAt: '2026-01-02T03:04:05.000Z',
  updatedAt: '2026-01-02T03:04:05.000Z',
  _count: { notes: 1, children: 0 },
};

const NOTE: RawNoteDto = {
  id: 'note_1',
  title: 'Hello',
  content: '**Hello** world',
  folderId: 'folder_1',
  isFavorite: false,
  isPinned: true,
  isTrashed: false,
  wordCount: 2,
  charCount: 15,
  accentColor: '#FF0000',
  sortOrder: 0,
  createdAt: '2026-01-02T03:04:05.000Z',
  updatedAt: '2026-01-02T03:04:06.000Z',
  folder: FOLDER,
  tags: [{ noteId: 'note_1', tagId: 'tag_1', tag: TAG }],
};

function tauriWindow(ua = 'Mozilla/5.0 (X11; Linux x86_64)') {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
  vi.stubGlobal('navigator', { userAgent: ua });
}

function fakeFile(name: string, type: string, bytes: number[]) {
  const data = new Uint8Array(bytes);
  return {
    name,
    type,
    size: data.byteLength,
    arrayBuffer: async () => data.buffer.slice(0),
  } as unknown as File;
}

beforeEach(() => {
  invokeMock.mockReset();
  listenMock.mockReset();
  openDialogMock.mockReset();
  saveDialogMock.mockReset();
  clipboardMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
});

describe('environment helpers', () => {
  it('detects a non-Tauri environment when window is missing', () => {
    expect(api.isTauriEnv()).toBe(false);
  });

  it('detects the Tauri webview via __TAURI_INTERNALS__', () => {
    tauriWindow();
    expect(api.isTauriEnv()).toBe(true);
    vi.stubGlobal('window', { __TAURI__: {} });
    expect(api.isTauriEnv()).toBe(true);
  });

  it('builds platform-aware media URLs', () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' });
    expect(api.mediaUrl('abc')).toBe('odo-media://abc');
    expect(api.resolveMediaUrl('odo-media://abc')).toBe('odo-media://abc');

    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    expect(api.mediaUrl('abc')).toBe('odo-media://localhost/abc');
    expect(api.resolveMediaUrl('odo-media://abc')).toBe('odo-media://localhost/abc');
    expect(api.resolveMediaUrl('odo-media://localhost/abc')).toBe('odo-media://localhost/abc');
    expect(api.resolveMediaUrl('https://example.com/x.png')).toBe('https://example.com/x.png');
    expect(api.resolveMediaUrl(null)).toBe('');
  });
});

describe('config, notes and note tags', () => {
  it('getAppConfig returns the Rust config DTO as-is', async () => {
    const config = {
      dictation: {
        provider: 'whisper-local',
        modelPath: null,
        endpoint: null,
        apiKey: null,
        language: 'auto',
      },
      search: { ftsThreshold: 500 },
    };
    invokeMock.mockResolvedValueOnce(config);
    await expect(api.getAppConfig()).resolves.toEqual(config);
    expect(invokeMock).toHaveBeenCalledWith('config_get');
  });

  it('notesList wraps the array in { notes }', async () => {
    invokeMock.mockResolvedValueOnce([NOTE]);
    const res = await api.notesList({ isFavorite: true, folderId: 'folder_1' });
    expect(invokeMock).toHaveBeenCalledWith('notes_list', {
      filter: { isFavorite: true, folderId: 'folder_1' },
    });
    expect(res).toEqual({ notes: [NOTE] });
    expect(Object.keys(res)).toEqual(['notes']);
    expect(res.notes[0]).toMatchObject({
      id: 'note_1',
      isPinned: true,
      wordCount: 2,
      charCount: 15,
      folder: FOLDER,
    });
  });

  it('notesList defaults to an empty filter', async () => {
    invokeMock.mockResolvedValueOnce([]);
    await expect(api.notesList()).resolves.toEqual({ notes: [] });
    expect(invokeMock).toHaveBeenCalledWith('notes_list', { filter: {} });
  });

  it('notesCreate wraps the created note in { note }', async () => {
    invokeMock.mockResolvedValueOnce(NOTE);
    const input = { title: 'Hello', content: '**Hello** world', folderId: 'folder_1' };
    const res = await api.notesCreate(input);
    expect(invokeMock).toHaveBeenCalledWith('notes_create', { data: input });
    expect(res).toEqual({ note: NOTE });
  });

  it('notesGet returns { note } and normalizes null/errors to null', async () => {
    invokeMock.mockResolvedValueOnce(NOTE);
    await expect(api.notesGet('note_1')).resolves.toEqual({ note: NOTE });
    expect(invokeMock).toHaveBeenLastCalledWith('notes_get', { id: 'note_1' });

    invokeMock.mockResolvedValueOnce(null);
    await expect(api.notesGet('missing')).resolves.toEqual({ note: null });

    invokeMock.mockRejectedValueOnce('Note not found');
    await expect(api.notesGet('missing')).resolves.toEqual({ note: null });
  });

  it('notesUpdate sends the patch and wraps the note', async () => {
    const patch = { title: 'Changed', tags: ['tag_1'], folderId: null };
    invokeMock.mockResolvedValueOnce({ ...NOTE, title: 'Changed' });
    const res = await api.notesUpdate('note_1', patch);
    expect(invokeMock).toHaveBeenCalledWith('notes_update', { id: 'note_1', patch });
    expect(res.note.title).toBe('Changed');
  });

  it('notesDelete returns { success: true }', async () => {
    invokeMock.mockResolvedValueOnce(undefined);
    await expect(api.notesDelete('note_1')).resolves.toEqual({ success: true });
    expect(invokeMock).toHaveBeenCalledWith('notes_delete', { id: 'note_1' });
  });

  it('notesRestore returns the rehydrated note alongside success', async () => {
    invokeMock.mockResolvedValueOnce(NOTE);
    const res = await api.notesRestore('note_1');
    expect(invokeMock).toHaveBeenCalledWith('notes_restore', { id: 'note_1' });
    expect(res).toEqual({ success: true, note: NOTE });
    expect(res.note?.folder).toEqual(FOLDER);
    expect(res.note?.tags[0].tag.id).toBe('tag_1');
  });

  it('notesBulkDelete defaults to permanent and wraps the count', async () => {
    invokeMock.mockResolvedValueOnce(3);
    await expect(api.notesBulkDelete(['a', 'b', 'c'])).resolves.toEqual({
      success: true,
      count: 3,
    });
    expect(invokeMock).toHaveBeenCalledWith('notes_bulk_delete', {
      ids: ['a', 'b', 'c'],
      permanent: true,
    });

    invokeMock.mockResolvedValueOnce(1);
    await expect(api.notesBulkDelete(['a'], false)).resolves.toEqual({
      success: true,
      count: 1,
    });
    expect(invokeMock).toHaveBeenLastCalledWith('notes_bulk_delete', {
      ids: ['a'],
      permanent: false,
    });
  });

  it('notesReorder maps orderedIds to Rust ids', async () => {
    invokeMock.mockResolvedValueOnce(undefined);
    await expect(api.notesReorder(['n2', 'n1'])).resolves.toEqual({ success: true });
    expect(invokeMock).toHaveBeenCalledWith('notes_reorder', { ids: ['n2', 'n1'] });
  });

  it('note tag bridge functions keep the REST envelopes', async () => {
    invokeMock.mockResolvedValueOnce([TAG]);
    await expect(api.noteTagsList('note_1')).resolves.toEqual({ tags: [TAG] });
    expect(invokeMock).toHaveBeenCalledWith('note_tags_list', { noteId: 'note_1' });

    invokeMock.mockResolvedValueOnce(undefined);
    await expect(api.noteTagsAdd('note_1', 'tag_1')).resolves.toEqual({ success: true });
    expect(invokeMock).toHaveBeenCalledWith('note_tags_add', {
      noteId: 'note_1',
      tagId: 'tag_1',
    });

    invokeMock.mockResolvedValueOnce(undefined);
    await expect(api.noteTagsRemove('note_1', 'tag_1')).resolves.toEqual({ success: true });
    expect(invokeMock).toHaveBeenCalledWith('note_tags_remove', {
      noteId: 'note_1',
      tagId: 'tag_1',
    });
  });
});

describe('folders and tags', () => {
  it('folder bridge functions keep the REST envelopes', async () => {
    invokeMock.mockResolvedValueOnce([FOLDER]);
    await expect(api.foldersList()).resolves.toEqual({ folders: [FOLDER] });
    expect(invokeMock).toHaveBeenCalledWith('folders_list');

    invokeMock.mockResolvedValueOnce(FOLDER);
    await expect(api.foldersCreate({ name: 'Work', color: '#1A1A1A' })).resolves.toEqual({
      folder: FOLDER,
    });
    expect(invokeMock).toHaveBeenCalledWith('folders_create', {
      data: { name: 'Work', color: '#1A1A1A' },
    });

    invokeMock.mockResolvedValueOnce({ ...FOLDER, name: 'Renamed' });
    await expect(api.foldersUpdate('folder_1', { name: 'Renamed' })).resolves.toEqual({
      folder: { ...FOLDER, name: 'Renamed' },
    });
    expect(invokeMock).toHaveBeenCalledWith('folders_update', {
      id: 'folder_1',
      data: { name: 'Renamed' },
    });

    invokeMock.mockResolvedValueOnce(undefined);
    await expect(api.foldersDelete('folder_1')).resolves.toEqual({ success: true });
    expect(invokeMock).toHaveBeenCalledWith('folders_delete', { id: 'folder_1' });
  });

  it('tag bridge functions keep the REST envelopes', async () => {
    invokeMock.mockResolvedValueOnce([TAG]);
    await expect(api.tagsList()).resolves.toEqual({ tags: [TAG] });
    expect(invokeMock).toHaveBeenCalledWith('tags_list');

    invokeMock.mockResolvedValueOnce(TAG);
    await expect(api.tagsCreate({ name: 'Ideas', color: '#22C55E' })).resolves.toEqual({
      tag: TAG,
    });
    expect(invokeMock).toHaveBeenCalledWith('tags_create', {
      data: { name: 'Ideas', color: '#22C55E' },
    });

    invokeMock.mockResolvedValueOnce({ ...TAG, name: 'Ideas 2' });
    await expect(api.tagsUpdate('tag_1', { name: 'Ideas 2' })).resolves.toEqual({
      tag: { ...TAG, name: 'Ideas 2' },
    });
    expect(invokeMock).toHaveBeenCalledWith('tags_update', {
      id: 'tag_1',
      data: { name: 'Ideas 2' },
    });

    invokeMock.mockResolvedValueOnce(undefined);
    await expect(api.tagsDelete('tag_1')).resolves.toEqual({ success: true });
    expect(invokeMock).toHaveBeenCalledWith('tags_delete', { id: 'tag_1' });
  });
});

describe('versions, backlinks, graph, stats, search', () => {
  const VERSION_META = {
    id: 'ver_1',
    title: 'Hello',
    wordCount: 2,
    charCount: 15,
    source: 'auto',
    createdAt: '2026-01-02T03:04:05.000Z',
  };
  const VERSION_FULL = { ...VERSION_META, noteId: 'note_1', content: 'old content' };

  it('version bridge functions keep the REST envelopes', async () => {
    invokeMock.mockResolvedValueOnce([VERSION_META]);
    await expect(api.versionsList('note_1')).resolves.toEqual({ versions: [VERSION_META] });
    expect(invokeMock).toHaveBeenCalledWith('versions_list', { noteId: 'note_1' });

    invokeMock.mockResolvedValueOnce(VERSION_FULL);
    await expect(api.versionsCreate('note_1')).resolves.toEqual({ version: VERSION_FULL });
    expect(invokeMock).toHaveBeenCalledWith('versions_create', { noteId: 'note_1' });

    invokeMock.mockResolvedValueOnce(VERSION_FULL);
    await expect(api.versionsGet('note_1', 'ver_1')).resolves.toEqual({
      version: VERSION_FULL,
    });
    expect(invokeMock).toHaveBeenCalledWith('versions_get', {
      noteId: 'note_1',
      versionId: 'ver_1',
    });

    invokeMock.mockResolvedValueOnce(null);
    await expect(api.versionsGet('note_1', 'missing')).resolves.toEqual({ version: null });
    invokeMock.mockRejectedValueOnce('Version not found');
    await expect(api.versionsGet('note_1', 'missing')).resolves.toEqual({ version: null });

    invokeMock.mockResolvedValueOnce(undefined);
    await expect(api.versionsDelete('note_1', 'ver_1')).resolves.toEqual({ success: true });
    expect(invokeMock).toHaveBeenCalledWith('versions_delete', {
      noteId: 'note_1',
      versionId: 'ver_1',
    });

    invokeMock.mockResolvedValueOnce(NOTE);
    await expect(api.versionsRestore('note_1', 'ver_1')).resolves.toEqual({ note: NOTE });
    expect(invokeMock).toHaveBeenCalledWith('versions_restore', {
      noteId: 'note_1',
      versionId: 'ver_1',
    });
  });

  it('backlinksList sends { id } and returns the response DTO', async () => {
    const response: BacklinksResponse = {
      backlinks: [
        {
          id: 'note_2',
          title: 'Linker',
          excerpt: 'See [[Hello]] for details',
          accentColor: '#00AA00',
          updatedAt: '2026-01-02T03:04:05.000Z',
        },
      ],
      title: 'Hello',
    };
    invokeMock.mockResolvedValueOnce(response);
    await expect(api.backlinksList('note_1')).resolves.toEqual(response);
    expect(invokeMock).toHaveBeenCalledWith('backlinks_list', { id: 'note_1' });
  });

  it('graphData returns the graph DTO', async () => {
    const graph: GraphDataResponse = {
      nodes: [
        {
          id: 'note_1',
          title: 'Hello',
          folderId: 'folder_1',
          accentColor: '#FF0000',
          isFavorite: false,
          wordCount: 2,
          updatedAt: '2026-01-02T03:04:06.000Z',
          degree: 1,
        },
      ],
      edges: [{ source: 'note_1', target: 'ghost:missing' }],
      ghosts: [{ id: 'ghost:missing', title: 'Missing', degree: 1 }],
      folders: [{ id: 'folder_1', name: 'Work', color: '#1A1A1A' }],
    };
    invokeMock.mockResolvedValueOnce(graph);
    await expect(api.graphData()).resolves.toEqual(graph);
    expect(invokeMock).toHaveBeenCalledWith('graph_data');
  });

  it('statsActivity returns the activity DTO', async () => {
    const activity: ActivityResponse = {
      days: [{ date: '2026-12-17', words: 10, notes: 1, edits: 2 }],
      currentStreak: 1,
      longestStreak: 3,
      totalWords: 10,
      totalNotesCreated: 1,
      activeDays: 1,
    };
    invokeMock.mockResolvedValueOnce(activity);
    await expect(api.statsActivity()).resolves.toEqual(activity);
    expect(invokeMock).toHaveBeenCalledWith('stats_activity');
  });

  it('searchNotes sends { query } and returns { notes, mode }', async () => {
    invokeMock.mockResolvedValueOnce({ notes: [NOTE], mode: 'fts5' });
    await expect(api.searchNotes('hello')).resolves.toEqual({ notes: [NOTE], mode: 'fts5' });
    expect(invokeMock).toHaveBeenCalledWith('search_notes', { query: 'hello' });
  });
});

describe('media upload and dictation (raw bytes + headers)', () => {
  it('mediaUpload sends raw bytes with URL-encoded filename and mime headers', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' });
    invokeMock.mockResolvedValueOnce('media_1');
    const file = fakeFile('My Photo #1.png', 'image/png', [1, 2, 3, 4]);
    const res = await api.mediaUpload(file);

    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [command, body, options] = invokeMock.mock.calls[0];
    expect(command).toBe('media_upload');
    expect(body).toBeInstanceOf(Uint8Array);
    expect(Array.from(body as Uint8Array)).toEqual([1, 2, 3, 4]);
    expect(options).toEqual({
      headers: {
        'x-filename': encodeURIComponent('My Photo #1.png'),
        'x-mime-type': 'image/png',
      },
    });
    expect(res).toEqual({
      id: 'media_1',
      url: 'odo-media://media_1',
      name: 'My Photo #1.png',
      mimeType: 'image/png',
      size: 4,
    });
  });

  it('mediaUpload falls back to untitled/octet-stream', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    invokeMock.mockResolvedValueOnce('media_2');
    const file = fakeFile('', '', [9]);
    const res = await api.mediaUpload(file);
    const [, , options] = invokeMock.mock.calls[0];
    expect(options).toEqual({
      headers: {
        'x-filename': 'untitled',
        'x-mime-type': 'application/octet-stream',
      },
    });
    expect(res.url).toBe('odo-media://localhost/media_2');
    expect(res.name).toBe('untitled');
  });

  it('extracts media ids from custom-scheme and localhost URLs', () => {
    expect(api.mediaIdFromUrl('odo-media://abc')).toBe('abc');
    expect(api.mediaIdFromUrl('odo-media://localhost/abc')).toBe('abc');
    expect(api.mediaIdFromUrl('http://odo-media.localhost/abc?x=1')).toBe('abc');
    expect(api.mediaIdFromUrl('https://odo-media.localhost/abc#t')).toBe('abc');
    expect(api.mediaIdFromUrl('odo-media://abc%201')).toBe('abc 1');
    expect(api.mediaIdFromUrl('odo-media://localhost')).toBeNull();
    expect(api.mediaIdFromUrl('https://example.com/abc.mp3')).toBeNull();
    expect(api.mediaIdFromUrl(null)).toBeNull();
  });

  it('mediaInfo reads metadata and mediaRead converts raw bytes', async () => {
    const info = {
      id: 'media_1',
      filename: 'Voice memo.mp3',
      mimeType: 'audio/mpeg',
      size: 3,
    };
    invokeMock.mockResolvedValueOnce(info);
    await expect(api.mediaInfo('media_1')).resolves.toEqual(info);
    expect(invokeMock).toHaveBeenCalledWith('media_info', { id: 'media_1' });

    invokeMock.mockResolvedValueOnce(new Uint8Array([1, 2, 3]).buffer);
    expect(Array.from(await api.mediaRead('media_1'))).toEqual([1, 2, 3]);
    expect(invokeMock).toHaveBeenLastCalledWith('media_read', { id: 'media_1' });

    const backing = new Uint8Array([9, 8, 7, 6]);
    invokeMock.mockResolvedValueOnce(backing.subarray(1, 3) as unknown as ArrayBuffer);
    expect(Array.from(await api.mediaRead('media_1'))).toEqual([8, 7]);

    invokeMock.mockResolvedValueOnce([4, 5]);
    expect(Array.from(await api.mediaRead('media_1'))).toEqual([4, 5]);
  });

  it('resolveAudioSource wraps IPC media bytes in a typed blob URL', async () => {
    tauriWindow();
    invokeMock
      .mockResolvedValueOnce({
        id: 'media_1',
        filename: 'clip.mp3',
        mimeType: 'audio/mpeg',
        size: 3,
      })
      .mockResolvedValueOnce(new Uint8Array([1, 2, 3]).buffer);
    const createObjectURL = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:odo-media-1');
    const revokeObjectURL = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation(() => undefined);

    const resolved = await api.resolveAudioSource('odo-media://media_1');
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'media_info', { id: 'media_1' });
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'media_read', { id: 'media_1' });
    expect(resolved.url).toBe('blob:odo-media-1');
    const blob = createObjectURL.mock.calls[0][0] as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('audio/mpeg');
    expect(blob.size).toBe(3);

    resolved.release();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:odo-media-1');
  });

  it('resolveAudioSource passes through external and non-Tauri URLs', async () => {
    tauriWindow();
    const external = await api.resolveAudioSource('https://example.com/clip.mp3');
    expect(external.url).toBe('https://example.com/clip.mp3');
    expect(invokeMock).not.toHaveBeenCalled();

    vi.stubGlobal('window', undefined);
    const local = await api.resolveAudioSource('odo-media://media_9');
    expect(local.url).toBe('odo-media://media_9');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('resolveAudioSource rejects when the media row cannot be read', async () => {
    tauriWindow();
    invokeMock.mockRejectedValue('Media not found');
    await expect(api.resolveAudioSource('odo-media://missing')).rejects.toBe(
      'Media not found'
    );
  });

  it('dictationTranscribe sends raw audio bytes and returns the ASR DTO', async () => {
    const response: DictationResponse = {
      text: 'hello world',
      words: 2,
      provider: 'whisper-local',
      language: 'en',
    };
    invokeMock.mockResolvedValueOnce(response);
    const bytes = new Uint8Array([10, 20, 30]);
    const blob = { type: 'audio/webm', arrayBuffer: async () => bytes.buffer } as unknown as Blob;
    await expect(api.dictationTranscribe(blob, 'webm', 'en')).resolves.toEqual(response);

    const [command, body, options] = invokeMock.mock.calls[0];
    expect(command).toBe('dictation_transcribe');
    expect(Array.from(body as Uint8Array)).toEqual([10, 20, 30]);
    expect(options).toEqual({
      headers: {
        'x-mime-type': 'audio/webm',
        'x-filename': 'dictation.webm',
        'x-language': 'en',
      },
    });
  });

  it('dictationTranscribe defaults the language header to auto', async () => {
    invokeMock.mockResolvedValueOnce({ text: 'salut', words: 1, provider: 'whisper-local' });
    const blob = {
      type: 'audio/webm',
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    } as unknown as Blob;
    await api.dictationTranscribe(blob, 'webm');
    const options = invokeMock.mock.calls[0][2] as { headers: Record<string, string> };
    expect(options.headers['x-language']).toBe('auto');
  });
});

describe('files, dialogs, PDF, external links, clipboard', () => {
  it('pickMarkdownFiles returns [] and skips the dialog outside Tauri', async () => {
    await expect(api.pickMarkdownFiles()).resolves.toEqual([]);
    expect(openDialogMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('pickMarkdownFiles opens a filtered multi-select dialog and reads via Rust', async () => {
    tauriWindow();
    openDialogMock.mockResolvedValueOnce(['/tmp/a.md', '/tmp/b.txt']);
    invokeMock.mockResolvedValueOnce([{ name: 'a.md', content: '# A' }]);
    await expect(api.pickMarkdownFiles()).resolves.toEqual([{ name: 'a.md', content: '# A' }]);
    expect(openDialogMock).toHaveBeenCalledWith({
      multiple: true,
      filters: [{ name: 'Markdown & Text', extensions: ['md', 'markdown', 'txt'] }],
    });
    expect(invokeMock).toHaveBeenCalledWith('files_read_text', {
      paths: ['/tmp/a.md', '/tmp/b.txt'],
    });

    // Cancelled dialog: no IPC call.
    invokeMock.mockClear();
    openDialogMock.mockResolvedValueOnce(null);
    await expect(api.pickMarkdownFiles()).resolves.toEqual([]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('saveMarkdownFile sanitises the filename, appends .md and writes via Rust', async () => {
    tauriWindow();
    saveDialogMock.mockResolvedValueOnce('/tmp/My-Note.md');
    invokeMock.mockResolvedValueOnce(undefined);
    await expect(api.saveMarkdownFile('My:Note', '# Body')).resolves.toBe(true);
    expect(saveDialogMock).toHaveBeenCalledWith({
      defaultPath: 'My-Note.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    expect(invokeMock).toHaveBeenCalledWith('files_write_text', {
      path: '/tmp/My-Note.md',
      contents: '# Body',
    });

    // Cancelled dialog.
    invokeMock.mockClear();
    saveDialogMock.mockResolvedValueOnce(null);
    await expect(api.saveMarkdownFile('X', 'y')).resolves.toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('readTextFiles and readFileBytes pass paths to Rust and normalise byte output', async () => {
    invokeMock.mockResolvedValueOnce([{ name: 'dropped.md', content: 'hi' }]);
    await expect(api.readTextFiles(['/tmp/dropped.md'])).resolves.toEqual([
      { name: 'dropped.md', content: 'hi' },
    ]);
    expect(invokeMock).toHaveBeenCalledWith('files_read_text', {
      paths: ['/tmp/dropped.md'],
    });

    await expect(api.readTextFiles([])).resolves.toEqual([]);

    const buffer = new Uint8Array([1, 2, 3]).buffer;
    invokeMock.mockResolvedValueOnce(buffer);
    const fromBuffer = await api.readFileBytes('/tmp/x.bin');
    expect(Array.from(fromBuffer)).toEqual([1, 2, 3]);
    expect(invokeMock).toHaveBeenLastCalledWith('files_read_bytes', { path: '/tmp/x.bin' });

    invokeMock.mockResolvedValueOnce([4, 5, 6]);
    const fromArray = await api.readFileBytes('/tmp/y.bin');
    expect(Array.from(fromArray)).toEqual([4, 5, 6]);
  });

  it('exportPdf invokes the Rust print-preview command in Tauri', async () => {
    tauriWindow();
    invokeMock.mockResolvedValueOnce(undefined);
    await api.exportPdf('My Note', '<html><body>hi</body></html>');
    expect(invokeMock).toHaveBeenCalledWith('files_open_print_preview', {
      title: 'My Note',
      html: '<html><body>hi</body></html>',
    });
  });

  it('openExternalUrl only forwards http(s)/mailto links to Rust', async () => {
    tauriWindow();
    invokeMock.mockResolvedValue(undefined);

    await api.openExternalUrl('https://example.com/a');
    expect(invokeMock).toHaveBeenCalledWith('open_external_url', {
      url: 'https://example.com/a',
    });

    await api.openExternalUrl('mailto:hi@example.com');
    expect(invokeMock).toHaveBeenLastCalledWith('open_external_url', {
      url: 'mailto:hi@example.com',
    });

    invokeMock.mockClear();
    await api.openExternalUrl('javascript:alert(1)');
    await api.openExternalUrl('file:///etc/passwd');
    await api.openExternalUrl('   ');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('copyText prefers the Tauri clipboard plugin', async () => {
    tauriWindow();
    clipboardMock.mockResolvedValueOnce(undefined);
    await api.copyText('copied');
    expect(clipboardMock).toHaveBeenCalledWith('copied');

    clipboardMock.mockRejectedValueOnce(new Error('denied'));
    vi.stubGlobal('navigator', {
      userAgent: 'test',
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    await expect(api.copyText('fallback')).resolves.toBeUndefined();
  });
});

describe('window title/theme, menu events, OS drop', () => {
  it('setWindowTitle and setNativeTheme invoke Rust commands only in Tauri', async () => {
    await api.setWindowTitle('Odo');
    await api.setNativeTheme('dark');
    expect(invokeMock).not.toHaveBeenCalled();

    tauriWindow();
    invokeMock.mockResolvedValue(undefined);
    await api.setWindowTitle('Odo — Note');
    expect(invokeMock).toHaveBeenCalledWith('window_set_title', { title: 'Odo — Note' });
    await api.setNativeTheme('dark');
    expect(invokeMock).toHaveBeenLastCalledWith('window_set_theme', { theme: 'dark' });
    await api.setNativeTheme('light');
    expect(invokeMock).toHaveBeenLastCalledWith('window_set_theme', { theme: 'light' });
  });

  it('onMenuAction subscribes to the odo:menu event and forwards payloads', async () => {
    const unlisten = vi.fn();
    let captured: ((event: { payload: string }) => void) | undefined;
    listenMock.mockImplementationOnce(async (_event, handler) => {
      captured = handler as (event: { payload: string }) => void;
      return unlisten;
    });
    const handler = vi.fn();

    // Outside Tauri it is a no-op.
    const noop = await api.onMenuAction(handler);
    expect(typeof noop).toBe('function');
    expect(listenMock).not.toHaveBeenCalled();

    tauriWindow();
    const stop = await api.onMenuAction(handler);
    expect(listenMock).toHaveBeenCalledWith('odo:menu', expect.any(Function));
    captured?.({ payload: 'new-note' });
    expect(handler).toHaveBeenCalledWith('new-note');
    stop();
    expect(unlisten).toHaveBeenCalled();
  });

  it('onOsFileDrop is a safe no-op outside Tauri', async () => {
    const unlisten = await api.onOsFileDrop(() => {});
    expect(typeof unlisten).toBe('function');
  });
});
