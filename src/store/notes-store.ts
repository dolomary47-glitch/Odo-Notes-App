import { create } from 'zustand';
import { NOTE_TEMPLATES } from '@/lib/note-templates';
import { WELCOME_NOTE_CONTENT, WELCOME_NOTE_TITLE } from '@/lib/welcome-note';
import {
  getAppConfig,
  notesList,
  notesCreate,
  notesGet,
  notesUpdate,
  notesDelete,
  notesRestore,
  notesBulkDelete,
  notesReorder,
  foldersList,
  foldersCreate,
  foldersUpdate,
  foldersDelete,
  tagsList,
  tagsCreate,
  tagsUpdate,
  tagsDelete,
  noteTagsAdd,
  noteTagsRemove,
  versionsList,
  versionsCreate,
  versionsRestore,
  searchNotes,
  pickMarkdownFiles,
} from '@/lib/tauri-api';

// ── Types ────────────────────────────────────────────────────────────────────

export interface Tag {
  id: string;
  name: string;
  color: string;
  createdAt: string;
  _count?: { notes: number; noteTags: number };
}

export interface Note {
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
  sortOrder?: number;
  createdAt: string;
  updatedAt: string;
  tags?: Tag[];
}

export interface Folder {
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

export type FilterType =
  | 'all'
  | 'favorites'
  | 'trash'
  | { type: 'folder'; id: string }
  | { type: 'tag'; id: string };

export type SortBy = 'updated' | 'created' | 'title-asc' | 'title-desc';

export interface NoteVersionMeta {
  id: string;
  title: string;
  wordCount: number;
  charCount: number;
  source: string; // 'auto' | 'manual'
  createdAt: string;
}

export interface NoteVersionFull extends NoteVersionMeta {
  content: string;
}

// ── Helper: transform raw API note to our Note type ─────────────────────────

interface RawTag {
  tag: { id: string; name: string; color: string; createdAt: string };
}

function transformNote(raw: Record<string, unknown>): Note {
  const rawTags = raw.tags as RawTag[] | undefined;
  const tags: Tag[] = Array.isArray(rawTags)
    ? rawTags.map((nt) => nt.tag)
    : [];
  return {
    id: raw.id as string,
    title: (raw.title as string) ?? 'Untitled',
    content: (raw.content as string) ?? '',
    folderId: (raw.folderId as string | null) ?? null,
    isFavorite: (raw.isFavorite as boolean) ?? false,
    isPinned: (raw.isPinned as boolean) ?? false,
    isTrashed: (raw.isTrashed as boolean) ?? false,
    wordCount: (raw.wordCount as number) ?? 0,
    charCount: (raw.charCount as number) ?? 0,
    accentColor: (raw.accentColor as string | null) ?? null,
    sortOrder: (raw.sortOrder as number) ?? 0,
    createdAt: (raw.createdAt as string) ?? '',
    updatedAt: (raw.updatedAt as string) ?? '',
    tags,
  };
}

// ── State Interface ─────────────────────────────────────────────────────────

interface NotesState {
  // Data
  notes: Note[];
  folders: Folder[];
  tags: Tag[];
  selectedNoteId: string | null;
  activeFilter: FilterType;
  searchQuery: string;
  sidebarOpen: boolean;
  showStats: boolean;
  showGraph: boolean;
  showShortcuts: boolean;
  focusMode: boolean;
  isLoading: boolean;
  isSaving: boolean;
  wordGoal: number | null;
  sortBy: SortBy;
  showHistory: boolean;
  versions: NoteVersionMeta[];
  /** Note count above which search routes through Rust FTS5 (from config.json). */
  ftsThreshold: number;
  /** Last FTS5 result set for the active query (null → client substring fallback). */
  searchResults: { query: string; ids: Set<string>; mode: string } | null;

  // Setters
  setSelectedNoteId: (id: string | null) => void;
  setActiveFilter: (filter: FilterType) => void;
  setSearchQuery: (query: string) => void;
  setSidebarOpen: (open: boolean) => void;
  setShowStats: (show: boolean) => void;
  setShowGraph: (show: boolean) => void;
  setShowShortcuts: (show: boolean) => void;
  setFocusMode: (focus: boolean) => void;
  setWordGoal: (goal: number | null) => void;
  /** Persisted to localStorage on the client. */
  setSortBy: (sort: SortBy) => void;
  /** Reads the persisted sort preference (call once on mount to avoid SSR mismatch). */
  hydrateSortBy: () => void;
  setShowHistory: (show: boolean) => void;

  // API Actions
  hydrateConfig: () => Promise<void>;
  fetchNotes: () => Promise<void>;
  fetchFolders: () => Promise<void>;
  fetchTags: () => Promise<void>;
  createNote: (data?: { title?: string; content?: string; folderId?: string; accentColor?: string }) => Promise<Note | null>;
  /** Open a note by id — fetches it if it is not in the current (filtered) list. */
  openNoteById: (noteId: string) => Promise<Note | null>;
  /** Open a note by exact title — creates a new note with that title if none exists. */
  openNoteByTitle: (title: string) => Promise<Note | null>;
  createFromTemplate: (templateId: string) => Promise<Note | null>;
  duplicateNote: (noteId: string) => Promise<Note | null>;
  importMarkdown: (file: File) => Promise<Note | null>;
  /** Desktop: native multi-select open dialog → Rust reads files → notes created. */
  importMarkdownFiles: () => Promise<Note[]>;
  updateNote: (noteId: string, data: Record<string, unknown>) => Promise<Note | null>;
  togglePin: (noteId: string) => Promise<void>;
  deleteNotePermanently: (noteId: string) => Promise<void>;
  restoreNote: (noteId: string) => Promise<void>;
  emptyTrash: () => Promise<void>;
  createFolder: (data: { name: string; icon?: string; color?: string }) => Promise<Folder | null>;
  renameFolder: (folderId: string, name: string) => Promise<void>;
  deleteFolder: (folderId: string) => Promise<void>;
  createTag: (data: { name: string; color?: string }) => Promise<Tag | null>;
  renameTag: (tagId: string, name: string) => Promise<void>;
  deleteTag: (tagId: string) => Promise<void>;
  addTagToNote: (noteId: string, tagId: string) => Promise<void>;
  removeTagFromNote: (noteId: string, tagId: string) => Promise<void>;
  reorderNotes: (orderedIds: string[]) => Promise<void>;
  fetchVersions: (noteId: string) => Promise<void>;
  createVersion: (noteId: string) => Promise<boolean>;
  restoreVersion: (noteId: string, versionId: string) => Promise<boolean>;

  // Computed
  filteredNotes: () => Note[];
  selectedNote: () => Note | null;
}

// Monotonic token so stale FTS responses can never overwrite a newer query.
let searchSeq = 0;

// ── Store ───────────────────────────────────────────────────────────────────

export const useNotesStore = create<NotesState>((set, get) => ({
  // Data defaults
  notes: [],
  folders: [],
  tags: [],
  selectedNoteId: null,
  activeFilter: 'all',
  searchQuery: '',
  sidebarOpen: true,
  showStats: false,
  showGraph: false,
  showShortcuts: false,
  focusMode: false,
  isLoading: false,
  isSaving: false,
  wordGoal: null,
  sortBy: 'updated',
  showHistory: false,
  versions: [],
  ftsThreshold: 500,
  searchResults: null,

  // Setters
  setSelectedNoteId: (id) => set({ selectedNoteId: id }),
  setActiveFilter: (filter) => set({ activeFilter: filter }),
  setSearchQuery: (query) => {
    set({ searchQuery: query });
    const q = query.trim();
    if (!q) {
      searchSeq++;
      if (get().searchResults) set({ searchResults: null });
      return;
    }
    // Small collections keep the instant client-side substring filter.
    // Beyond the configured threshold the same search box routes to FTS5.
    if (get().notes.length >= get().ftsThreshold) {
      const seq = ++searchSeq;
      searchNotes(q)
        .then((res) => {
          if (seq !== searchSeq) return;
          set({
            searchResults: {
              query: q,
              ids: new Set(res.notes.map((n) => n.id)),
              mode: res.mode,
            },
          });
        })
        .catch(() => {
          if (seq === searchSeq) set({ searchResults: null });
        });
    } else if (get().searchResults) {
      set({ searchResults: null });
    }
  },
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  setShowStats: (show) => set({ showStats: show }),
  setShowGraph: (show) => set({ showGraph: show }),
  setShowShortcuts: (show) => set({ showShortcuts: show }),
  setFocusMode: (focus) => set({ focusMode: focus }),
  setWordGoal: (goal) => set({ wordGoal: goal }),
  setSortBy: (sort) => {
    set({ sortBy: sort });
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem('odo-sort-by', sort);
      } catch {
        /* storage unavailable */
      }
    }
  },
  hydrateSortBy: () => {
    if (typeof window === 'undefined') return;
    try {
      const stored = window.localStorage.getItem('odo-sort-by');
      if (
        stored === 'updated' ||
        stored === 'created' ||
        stored === 'title-asc' ||
        stored === 'title-desc'
      ) {
        set({ sortBy: stored });
      }
    } catch {
      /* storage unavailable */
    }
  },
  setShowHistory: (show) =>
    set({ showHistory: show, ...(show ? { versions: [] } : {}) }),

  // ── API Actions ──────────────────────────────────────────────────────────

  hydrateConfig: async () => {
    try {
      const config = await getAppConfig();
      const threshold = config?.search?.ftsThreshold;
      if (typeof threshold === 'number' && threshold > 0) {
        set({ ftsThreshold: threshold });
      }
    } catch (error) {
      console.error('Failed to load app config:', error);
    }
  },

  fetchNotes: async () => {
    set({ isLoading: true });
    try {
      // Always fetch the COMPLETE collection (trashed included).
      // Views (all / favorites / trash / folder / tag / search) are filtered
      // client-side by filteredNotes(), so the store must hold every note.
      const data = await notesList({ all: true });
      const items = Array.isArray(data)
        ? data
        : (data.notes || []);
      const mapped = (items as unknown as Record<string, unknown>[]).map(transformNote);
      set({ notes: mapped });

      // First-run experience: seed the welcome note for brand-new users.
      // (The Rust core also seeds on a brand-new database; this stays as the
      // safety net if the store ever sees an empty collection.)
      if (mapped.length === 0) {
        void get().createNote({
          title: WELCOME_NOTE_TITLE,
          content: WELCOME_NOTE_CONTENT,
        });
      }
    } catch (error) {
      console.error('Failed to fetch notes:', error);
    } finally {
      set({ isLoading: false });
    }
  },

  fetchFolders: async () => {
    try {
      const data = await foldersList();
      const items = Array.isArray(data) ? data : (data.folders || []);
      set({ folders: items as Folder[] });
    } catch (error) {
      console.error('Failed to fetch folders:', error);
    }
  },

  fetchTags: async () => {
    try {
      const data = await tagsList();
      const items = Array.isArray(data) ? data : (data.tags || []);
      set({ tags: items as Tag[] });
    } catch (error) {
      console.error('Failed to fetch tags:', error);
    }
  },

  createNote: async (data) => {
    try {
      const resData = await notesCreate({
        title: data?.title,
        content: data?.content,
        folderId: data?.folderId,
        accentColor: data?.accentColor,
      });
      const item = resData.note || (resData as unknown as Record<string, unknown>);
      const note = transformNote(item as unknown as Record<string, unknown>);
      set((state) => ({ notes: [note, ...state.notes] }));
      return note;
    } catch (error) {
      console.error('Failed to create note:', error);
      return null;
    }
  },

  openNoteById: async (noteId) => {
    try {
      const existing = get().notes.find((n) => n.id === noteId);
      if (existing) {
        set({ selectedNoteId: noteId });
        return existing;
      }
      const data = await notesGet(noteId);
      if (!data.note) return null;
      const note = transformNote(data.note as unknown as Record<string, unknown>);
      set((state) => ({
        notes: state.notes.some((n) => n.id === note.id)
          ? state.notes
          : [note, ...state.notes],
        selectedNoteId: note.id,
      }));
      return note;
    } catch (error) {
      console.error('Failed to open note by id:', error);
      return null;
    }
  },

  openNoteByTitle: async (title) => {
    const trimmed = title.trim();
    if (!trimmed) return null;
    try {
      // 1. Exact match in the currently loaded notes
      const local = get().notes.find(
        (n) => !n.isTrashed && n.title.trim().toLowerCase() === trimmed.toLowerCase()
      );
      if (local) {
        set({ selectedNoteId: local.id });
        return local;
      }

      // 2. Query the core for an exact title match (works across filters)
      const data = await notesList({ search: trimmed });
      const items = Array.isArray(data) ? data : (data.notes || []);
      const exact = items.find(
        (raw: Record<string, unknown>) =>
          raw.isTrashed !== true &&
          String(raw.title ?? '').trim().toLowerCase() === trimmed.toLowerCase()
      );
      if (exact) {
        const note = transformNote(exact as unknown as Record<string, unknown>);
        set((state) => ({
          notes: state.notes.some((n) => n.id === note.id)
            ? state.notes
            : [note, ...state.notes],
          selectedNoteId: note.id,
        }));
        return note;
      }

      // 3. No match — create a new note with this title (Obsidian-style)
      const created = await get().createNote({ title: trimmed });
      if (created) {
        set({ selectedNoteId: created.id });
      }
      return created;
    } catch (error) {
      console.error('Failed to open note by title:', error);
      return null;
    }
  },

  createFromTemplate: async (templateId) => {
    try {
      const template = NOTE_TEMPLATES.find((t) => t.id === templateId);
      if (!template) return null;
      return get().createNote({
        title: template.title,
        content: template.content,
        accentColor: template.color,
      });
    } catch (error) {
      console.error('Failed to create from template:', error);
      return null;
    }
  },

  duplicateNote: async (noteId) => {
    try {
      const note = get().notes.find((n) => n.id === noteId);
      if (!note) return null;
      return get().createNote({
        title: `${note.title} (Copy)`,
        content: note.content,
        folderId: note.folderId ?? undefined,
        accentColor: note.accentColor ?? undefined,
      });
    } catch (error) {
      console.error('Failed to duplicate note:', error);
      return null;
    }
  },

  importMarkdown: async (file) => {
    try {
      const content = await file.text();
      const title = file.name.replace(/\.(md|markdown|txt)$/i, '');
      return get().createNote({ title, content });
    } catch (error) {
      console.error('Failed to import markdown:', error);
      return null;
    }
  },

  importMarkdownFiles: async () => {
    try {
      const files = await pickMarkdownFiles();
      const created: Note[] = [];
      for (const file of files) {
        const title = file.name.replace(/\.(md|markdown|txt)$/i, '');
        const note = await get().createNote({ title, content: file.content });
        if (note) created.push(note);
      }
      return created;
    } catch (error) {
      console.error('Failed to import markdown files:', error);
      return [];
    }
  },

  updateNote: async (noteId, data) => {
    set({ isSaving: true });
    try {
      const resData = await notesUpdate(noteId, data);
      const item = resData.note || (resData as unknown as Record<string, unknown>);
      const updatedNote = transformNote(item as unknown as Record<string, unknown>);
      set((state) => ({
        notes: Array.isArray(state.notes)
          ? state.notes.map((n) => (n.id === noteId ? updatedNote : n))
          : [updatedNote],
      }));
      return updatedNote;
    } catch (error) {
      console.error('Failed to update note:', error);
      return null;
    } finally {
      set({ isSaving: false });
    }
  },

  togglePin: async (noteId) => {
    const note = get().notes.find((n) => n.id === noteId);
    if (!note) return;
    await get().updateNote(noteId, { isPinned: !note.isPinned });
  },

  deleteNotePermanently: async (noteId) => {
    try {
      await notesDelete(noteId);
      set((state) => ({
        notes: Array.isArray(state.notes)
          ? state.notes.filter((n) => n.id !== noteId)
          : [],
        selectedNoteId: state.selectedNoteId === noteId ? null : state.selectedNoteId,
      }));
    } catch (error) {
      console.error('Failed to delete note:', error);
    }
  },

  restoreNote: async (noteId) => {
    try {
      // `notes_restore` keeps the REST `{success:true}` contract and also
      // returns the re-hydrated note (isTrashed:false) so the local store can
      // show it again immediately instead of dropping it until a refetch.
      const res = await notesRestore(noteId);
      set((state) => ({
        notes: Array.isArray(state.notes)
          ? state.notes.map((n) =>
              n.id === noteId && res.note
                ? transformNote(res.note as unknown as Record<string, unknown>)
                : n
            )
          : [],
      }));
    } catch (error) {
      console.error('Failed to restore note:', error);
    }
  },

  emptyTrash: async () => {
    try {
      const trashedNotes = get().notes
        .filter((n) => n.isTrashed)
        .map((n) => n.id);
      if (trashedNotes.length === 0) return;
      await notesBulkDelete(trashedNotes, true);
      set((state) => ({
        notes: Array.isArray(state.notes)
          ? state.notes.filter((n) => !n.isTrashed)
          : [],
        selectedNoteId: null,
      }));
    } catch (error) {
      console.error('Failed to empty trash:', error);
    }
  },

  createFolder: async (data) => {
    try {
      const resData = await foldersCreate(data);
      const folder = (resData.folder || resData) as Folder;
      set((state) => ({ folders: [...state.folders, folder] }));
      return folder;
    } catch (error) {
      console.error('Failed to create folder:', error);
      return null;
    }
  },

  renameFolder: async (folderId, name) => {
    try {
      const resData = await foldersUpdate(folderId, { name });
      const updatedFolder = (resData.folder || resData) as Folder;
      set((state) => ({
        folders: state.folders.map((f) =>
          f.id === folderId ? updatedFolder : f
        ),
      }));
    } catch (error) {
      console.error('Failed to rename folder:', error);
    }
  },

  deleteFolder: async (folderId) => {
    try {
      await foldersDelete(folderId);
      set((state) => ({
        folders: state.folders.filter((f) => f.id !== folderId),
      }));
    } catch (error) {
      console.error('Failed to delete folder:', error);
    }
  },

  createTag: async (data) => {
    try {
      const resData = await tagsCreate(data);
      const tag = (resData.tag || resData) as Tag;
      set((state) => ({ tags: [...state.tags, tag] }));
      return tag;
    } catch (error) {
      console.error('Failed to create tag:', error);
      return null;
    }
  },

  renameTag: async (tagId, name) => {
    try {
      const resData = await tagsUpdate(tagId, { name });
      const updatedTag = (resData.tag || resData) as Tag;
      set((state) => ({
        tags: state.tags.map((t) => (t.id === tagId ? updatedTag : t)),
      }));
    } catch (error) {
      console.error('Failed to rename tag:', error);
    }
  },

  deleteTag: async (tagId) => {
    try {
      await tagsDelete(tagId);
      set((state) => ({
        tags: state.tags.filter((t) => t.id !== tagId),
      }));
    } catch (error) {
      console.error('Failed to delete tag:', error);
    }
  },

  addTagToNote: async (noteId, tagId) => {
    try {
      await noteTagsAdd(noteId, tagId);
      // Re-fetch notes to get updated tags
      await get().fetchNotes();
    } catch (error) {
      console.error('Failed to add tag to note:', error);
    }
  },

  removeTagFromNote: async (noteId, tagId) => {
    try {
      await noteTagsRemove(noteId, tagId);
      // Re-fetch notes to get updated tags
      await get().fetchNotes();
    } catch (error) {
      console.error('Failed to remove tag from note:', error);
    }
  },

  reorderNotes: async (orderedIds) => {
    try {
      await notesReorder(orderedIds);
      // Update local sortOrder
      set((state) => ({
        notes: Array.isArray(state.notes)
          ? state.notes.map((n) => {
              const idx = orderedIds.indexOf(n.id);
              return { ...n, sortOrder: idx >= 0 ? idx : n.sortOrder };
            })
          : state.notes,
      }));
    } catch (error) {
      console.error('Failed to reorder notes:', error);
    }
  },

  // ── Computed ─────────────────────────────────────────────────────────────

  filteredNotes: () => {
    const { notes, activeFilter, searchQuery } = get();
    if (!Array.isArray(notes)) return [];

    let filtered = [...notes];

    // Search overrides filters (except trash) so results are never silently narrowed
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const trimmed = searchQuery.trim();
      const fts = get().searchResults;
      const useFts = fts !== null && fts.query === trimmed;
      filtered = filtered.filter((n) => {
        if (activeFilter === 'trash' ? !n.isTrashed : n.isTrashed) return false;
        if (useFts) return fts.ids.has(n.id);
        return (
          n.title.toLowerCase().includes(q) || n.content.toLowerCase().includes(q)
        );
      });
    } else {
      // Filter by activeFilter
      if (activeFilter === 'favorites') {
        filtered = filtered.filter((n) => n.isFavorite);
      } else if (activeFilter === 'trash') {
        filtered = filtered.filter((n) => n.isTrashed);
      } else if (typeof activeFilter === 'object') {
        if (activeFilter.type === 'folder') {
          filtered = filtered.filter((n) => n.folderId === activeFilter.id);
        } else if (activeFilter.type === 'tag') {
          filtered = filtered.filter((n) =>
            n.tags?.some((t) => t.id === activeFilter.id)
          );
        }
      }
    }

    // Sort: pinned first, then by the user's chosen sort (persisted preference)
    const { sortBy } = get();
    filtered.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      if (sortBy === 'created') {
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      }
      if (sortBy === 'title-asc') {
        return (a.title || 'Untitled').localeCompare(b.title || 'Untitled');
      }
      if (sortBy === 'title-desc') {
        return (b.title || 'Untitled').localeCompare(a.title || 'Untitled');
      }
      if (sortBy === 'updated') {
        return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
      }
      // Fallback: manual drag order (sortOrder) then updatedAt desc
      if ((a.sortOrder ?? 0) !== (b.sortOrder ?? 0))
        return (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });

    return filtered;
  },

  fetchVersions: async (noteId) => {
    try {
      const data = await versionsList(noteId);
      set({ versions: Array.isArray(data.versions) ? data.versions : [] });
    } catch (error) {
      console.error('Failed to fetch versions:', error);
    }
  },

  createVersion: async (noteId) => {
    try {
      await versionsCreate(noteId);
      await get().fetchVersions(noteId);
      return true;
    } catch (error) {
      console.error('Failed to create version:', error);
      return false;
    }
  },

  restoreVersion: async (noteId, versionId) => {
    try {
      // Rust snapshots the current state first, then applies the snapshot —
      // one transaction, always reversible.
      const res = await versionsRestore(noteId, versionId);
      if (!res?.note) return false;
      const restored = transformNote(res.note as unknown as Record<string, unknown>);
      set((state) => ({
        notes: Array.isArray(state.notes)
          ? state.notes.map((n) => (n.id === noteId ? restored : n))
          : [restored],
      }));
      return true;
    } catch (error) {
      console.error('Failed to restore version:', error);
      return false;
    }
  },

  selectedNote: () => {
    const { notes, selectedNoteId } = get();
    if (!Array.isArray(notes) || !selectedNoteId) return null;
    return notes.find((n) => n.id === selectedNoteId) ?? null;
  },
}));
