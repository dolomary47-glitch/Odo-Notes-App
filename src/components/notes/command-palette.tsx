
import { useEffect, useState, useCallback, useRef } from 'react';
import {
  FileText,
  Plus,
  PanelLeft,
  Focus,
  BarChart3,
  Waypoints,
  Upload,
  Search,
  Hash,
  FolderOpen,
  Users,
  CalendarDays,
  ListTodo,
  BookOpen,
  FolderKanban,
  CalendarRange,
  Target,
  XCircle,
} from 'lucide-react';
import { useSidebar } from '@/components/animate-ui/sidebar';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { useNotesStore } from '@/store/notes-store';
import { NOTE_TEMPLATES } from '@/lib/note-templates';
import { OdoSymbol } from '@/components/odo-symbol';
import { toast } from '@/lib/toast';
import { isTauriEnv } from '@/lib/tauri-api';

/** A single selectable entry in the palette (used for keyboard navigation) */
interface PaletteEntry {
  key: string;
  run: () => void;
}

const TEMPLATE_ICONS: Record<string, React.ElementType> = {
  Users,
  CalendarDays,
  ListTodo,
  BookOpen,
  FolderKanban,
  CalendarRange,
};

const WORD_GOAL_PRESETS = [100, 250, 500, 1000, 2000];

function PaletteItem({
  children,
  onSelect,
  selected = false,
  className = '',
}: {
  children: React.ReactNode;
  onSelect: () => void;
  selected?: boolean;
  className?: string;
}) {
  const itemRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (selected) itemRef.current?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  return (
    <div
      ref={itemRef}
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      data-selected={selected ? 'true' : undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onSelect();
      }}
      className={`relative flex cursor-default items-center gap-3 rounded-lg px-3 py-2.5 text-sm outline-none select-none data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground ${className}`}
    >
      {children}
    </div>
  );
}

function PaletteGroup({
  heading,
  children,
}: {
  heading: string;
  children: React.ReactNode;
}) {
  return (
    <div className="p-1">
      <div className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
        {heading}
      </div>
      {children}
    </div>
  );
}

function PaletteSeparator() {
  return <div className="-mx-1 h-px bg-border" />;
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<'search' | 'actions' | 'tags' | 'folders'>('search');
  const [innerQuery, setInnerQuery] = useState('');
  const [highlighted, setHighlighted] = useState(0);

  const store = useNotesStore();
  const { toggleSidebar } = useSidebar();
  const {
    notes,
    folders,
    tags,
    createNote,
    setShowStats,
    setShowGraph,
    setFocusMode,
    setWordGoal,
    importMarkdown,
    importMarkdownFiles,
    setSelectedNoteId,
    createFromTemplate,
    createTag,
    setActiveFilter,
  } = store;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  const handleQueryChange = useCallback((value: string) => {
    setQuery(value);
    setHighlighted(0);
    if (value.startsWith('>')) {
      setMode('actions');
      setInnerQuery(value.slice(1).trim());
    } else if (value.startsWith('#')) {
      setMode('tags');
      setInnerQuery(value.slice(1).trim());
    } else if (value.startsWith('/')) {
      setMode('folders');
      setInnerQuery(value.slice(1).trim());
    } else {
      setMode('search');
      setInnerQuery(value);
    }
  }, []);

  const filteredNotes = notes.filter((n) => {
    if (n.isTrashed) return false;
    if (!innerQuery) return true;
    const q = innerQuery.toLowerCase();
    return n.title.toLowerCase().includes(q) || n.content.toLowerCase().includes(q);
  });

  const filteredTags = tags.filter((t) =>
    !innerQuery ? true : t.name.toLowerCase().includes(innerQuery.toLowerCase())
  );

  const filteredFolders = folders.filter((f) =>
    !innerQuery ? true : f.name.toLowerCase().includes(innerQuery.toLowerCase())
  );

  const filteredTemplates = NOTE_TEMPLATES.filter((t) =>
    !innerQuery
      ? true
      : t.name.toLowerCase().includes(innerQuery.toLowerCase()) ||
          t.description.toLowerCase().includes(innerQuery.toLowerCase())
  );

  const filteredWordGoals = WORD_GOAL_PRESETS.filter((w) =>
    !innerQuery ? true : String(w).includes(innerQuery)
  );

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
    setMode('search');
    setInnerQuery('');
  }, []);

  const handleSelectNote = useCallback(
    (noteId: string) => {
      setSelectedNoteId(noteId);
      close();
    },
    [setSelectedNoteId, close]
  );

  const handleNewNote = useCallback(async () => {
    const note = await createNote();
    if (note) setSelectedNoteId(note.id);
    close();
  }, [createNote, setSelectedNoteId, close]);

  const handleToggleSidebar = useCallback(() => {
    toggleSidebar();
    close();
  }, [toggleSidebar, close]);

  const handleToggleFocus = useCallback(() => {
    setFocusMode(!store.focusMode);
    close();
  }, [setFocusMode, store.focusMode, close]);

  const handleOpenStats = useCallback(() => {
    setShowStats(true);
    close();
  }, [setShowStats, close]);

  const handleOpenGraph = useCallback(() => {
    setShowGraph(true);
    close();
  }, [setShowGraph, close]);

  const handleImportMd = useCallback(() => {
    close();
    // Desktop: native multi-select open dialog read by Rust.
    if (isTauriEnv()) {
      void importMarkdownFiles().then((created) => {
        if (created.length > 0) {
          setSelectedNoteId(created[0].id);
          toast.success(
            created.length === 1 ? 'Markdown imported' : `${created.length} notes imported`
          );
        }
      });
      return;
    }
    // Plain-web fallback: hidden file input.
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.md,.markdown,.txt';
    input.onchange = async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (file) {
        const note = await importMarkdown(file);
        if (note) setSelectedNoteId(note.id);
      }
    };
    input.click();
  }, [importMarkdown, importMarkdownFiles, setSelectedNoteId, close]);

  const handleCreateTag = useCallback(async () => {
    if (!innerQuery) return;
    await createTag({ name: innerQuery });
    close();
  }, [innerQuery, createTag, close]);

  const handleSelectTag = useCallback(
    (tagId: string) => {
      setActiveFilter({ type: 'tag', id: tagId });
      close();
    },
    [setActiveFilter, close]
  );

  const handleSelectFolder = useCallback(
    (folderId: string) => {
      setActiveFilter({ type: 'folder', id: folderId });
      close();
    },
    [setActiveFilter, close]
  );

  const handleSelectTemplate = useCallback(
    async (templateId: string) => {
      const note = await createFromTemplate(templateId);
      if (note) setSelectedNoteId(note.id);
      close();
    },
    [createFromTemplate, setSelectedNoteId, close]
  );

  const handleSetWordGoal = useCallback(
    (goal: number) => {
      setWordGoal(goal);
      close();
    },
    [setWordGoal, close]
  );

  const handleClearWordGoal = useCallback(() => {
    setWordGoal(null);
    close();
  }, [setWordGoal, close]);

  const getFolderName = useCallback(
    (folderId: string | null) => {
      if (!folderId) return null;
      return folders.find((f) => f.id === folderId)?.name ?? null;
    },
    [folders]
  );

  // Flat list of selectable entries, in visual order — powers keyboard
  // navigation. Must be declared AFTER the handlers it references.
  const items: PaletteEntry[] = [];
  if (mode === 'search') {
    filteredNotes.slice(0, 10).forEach((n) =>
      items.push({ key: `note-${n.id}`, run: () => handleSelectNote(n.id) })
    );
  } else if (mode === 'actions') {
    items.push(
      { key: 'new-note', run: handleNewNote },
      { key: 'toggle-sidebar', run: handleToggleSidebar },
      { key: 'toggle-focus', run: handleToggleFocus },
      { key: 'open-stats', run: handleOpenStats },
      { key: 'open-graph', run: handleOpenGraph },
      { key: 'import-md', run: handleImportMd }
    );
    filteredWordGoals.forEach((g) =>
      items.push({ key: `goal-${g}`, run: () => handleSetWordGoal(g) })
    );
    if (store.wordGoal !== null) {
      items.push({ key: 'clear-goal', run: handleClearWordGoal });
    }
  } else if (mode === 'tags') {
    filteredTags.forEach((t) =>
      items.push({ key: `tag-${t.id}`, run: () => handleSelectTag(t.id) })
    );
    if (innerQuery && !filteredTags.some((t) => t.name.toLowerCase() === innerQuery.toLowerCase())) {
      items.push({ key: 'create-tag', run: handleCreateTag });
    }
  } else if (mode === 'folders') {
    filteredFolders.forEach((f) =>
      items.push({ key: `folder-${f.id}`, run: () => handleSelectFolder(f.id) })
    );
    filteredTemplates.forEach((t) =>
      items.push({ key: `tpl-${t.id}`, run: () => handleSelectTemplate(t.id) })
    );
  }
  const clampedHighlight = Math.min(highlighted, Math.max(0, items.length - 1));

  const placeholderText =
    mode === 'actions'
      ? '> Type an action...'
      : mode === 'tags'
        ? '# Search or create tags...'
        : mode === 'folders'
          ? '/ Folders & templates...'
          : 'Search notes...';

  const showEmptyState =
    (mode === 'search' && filteredNotes.length === 0) ||
    (mode === 'tags' && filteredTags.length === 0 && !innerQuery) ||
    (mode === 'folders' && filteredFolders.length === 0 && filteredTemplates.length === 0);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) close(); else setOpen(true); }}>
      <DialogHeader className="sr-only">
        <DialogTitle>Command Palette</DialogTitle>
        <DialogDescription>Search notes, actions, tags, and more</DialogDescription>
      </DialogHeader>
      <DialogContent className="max-w-lg rounded-xl p-0 overflow-hidden">
        {/* Search input */}
        <div className="flex items-center border-b px-3">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => handleQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHighlighted((h) => Math.min(h + 1, Math.max(0, items.length - 1)));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlighted((h) => Math.max(h - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                const entry = items[clampedHighlight];
                if (entry) entry.run();
              }
            }}
            placeholder={placeholderText}
            className="flex h-12 w-full bg-transparent py-3 px-2 text-sm outline-none placeholder:text-muted-foreground"
            autoFocus
          />
          {query && (
            <button
              type="button"
              onClick={() => { setQuery(''); setMode('search'); setInnerQuery(''); }}
              className="text-muted-foreground hover:text-foreground transition-colors"
            >
              <XCircle className="size-4" />
            </button>
          )}
        </div>

        {/* Results area */}
        <div
          className="max-h-[400px] overflow-y-auto odo-scroll"
          role="listbox"
          onMouseOver={(e) => {
            const option = (e.target as HTMLElement).closest('[role=option]');
            if (!option) return;
            const idx = Array.from(
              e.currentTarget.querySelectorAll('[role=option]')
            ).indexOf(option);
            if (idx >= 0) setHighlighted(idx);
          }}
        >
          {/* Search mode - Notes */}
          {mode === 'search' && (
            <PaletteGroup heading="Notes">
              {filteredNotes.slice(0, 10).map((note, i) => {
                const folderName = getFolderName(note.folderId);
                const tagDots = note.tags && note.tags.length > 0
                  ? note.tags.slice(0, 3).map((tag) => (
                      <span
                        key={tag.id}
                        className="block w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: tag.color }}
                        title={tag.name}
                      />
                    ))
                  : null;
                return (
                  <PaletteItem
                    key={note.id}
                    onSelect={() => handleSelectNote(note.id)}
                    selected={i === clampedHighlight}
                  >
                    <FileText className="size-4 shrink-0 text-muted-foreground" />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium truncate">{note.title}</div>
                      {folderName && (
                        <div className="text-xs text-muted-foreground">{folderName}</div>
                      )}
                    </div>
                    {tagDots && (
                      <div className="flex gap-1">{tagDots}</div>
                    )}
                  </PaletteItem>
                );
              })}
            </PaletteGroup>
          )}

          {/* Actions mode */}
          {mode === 'actions' && (
            <PaletteGroup heading="Actions">
              <PaletteItem onSelect={handleNewNote} selected={0 === clampedHighlight}>
                <Plus className="size-4 text-green-600" />
                <span>New Note</span>
              </PaletteItem>
              <PaletteItem onSelect={handleToggleSidebar} selected={1 === clampedHighlight}>
                <PanelLeft className="size-4 text-muted-foreground" />
                <span>Toggle Sidebar</span>
              </PaletteItem>
              <PaletteItem onSelect={handleToggleFocus} selected={2 === clampedHighlight}>
                <Focus className="size-4 text-muted-foreground" />
                <span>Toggle Focus Mode</span>
              </PaletteItem>
              <PaletteItem onSelect={handleOpenStats} selected={3 === clampedHighlight}>
                <BarChart3 className="size-4 text-muted-foreground" />
                <span>Open Stats</span>
              </PaletteItem>
              <PaletteItem onSelect={handleOpenGraph} selected={4 === clampedHighlight}>
                <Waypoints className="size-4 text-muted-foreground" />
                <span>Open Knowledge Graph</span>
              </PaletteItem>
              <PaletteItem onSelect={handleImportMd} selected={5 === clampedHighlight}>
                <Upload className="size-4 text-muted-foreground" />
                <span>Import .md</span>
              </PaletteItem>
            </PaletteGroup>
          )}

          {/* Tags mode */}
          {mode === 'tags' && (
            <>
              {filteredTags.length > 0 && (
                <PaletteGroup heading="Tags">
                  {filteredTags.map((tag, i) => (
                    <PaletteItem
                      key={tag.id}
                      onSelect={() => handleSelectTag(tag.id)}
                      selected={i === clampedHighlight}
                    >
                      <Hash className="size-4 shrink-0" style={{ color: tag.color }} />
                      <span className="flex-1">{tag.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {tag._count?.notes ?? 0}
                      </span>
                    </PaletteItem>
                  ))}
                </PaletteGroup>
              )}
              {innerQuery && !filteredTags.some((t) => t.name.toLowerCase() === innerQuery.toLowerCase()) && (
                <PaletteGroup heading="Create">
                  <PaletteItem onSelect={handleCreateTag} selected={filteredTags.length === clampedHighlight}>
                    <Plus className="size-4 text-green-600" />
                    <span>Create tag &quot;{innerQuery}&quot;</span>
                  </PaletteItem>
                </PaletteGroup>
              )}
            </>
          )}

          {/* Folders & Templates mode */}
          {mode === 'folders' && (
            <>
              {filteredFolders.length > 0 && (
                <>
                  <PaletteGroup heading="Folders">
                    {filteredFolders.map((folder, i) => (
                      <PaletteItem
                        key={folder.id}
                        onSelect={() => handleSelectFolder(folder.id)}
                        selected={i === clampedHighlight}
                      >
                        <FolderOpen className="size-4 shrink-0" style={{ color: folder.color }} />
                        <span className="flex-1">{folder.name}</span>
                        <span className="text-xs text-muted-foreground">
                          {folder._count?.notes ?? 0}
                        </span>
                      </PaletteItem>
                    ))}
                  </PaletteGroup>
                  <PaletteSeparator />
                </>
              )}
              <PaletteGroup heading="Templates">
                {filteredTemplates.map((template, i) => {
                  const IconComp = TEMPLATE_ICONS[template.icon] ?? FileText;
                  return (
                    <PaletteItem
                      key={template.id}
                      onSelect={() => handleSelectTemplate(template.id)}
                      selected={filteredFolders.length + i === clampedHighlight}
                    >
                      <IconComp className="size-4 shrink-0" style={{ color: template.color }} />
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium">{template.name}</div>
                        <div className="text-xs text-muted-foreground truncate">{template.description}</div>
                      </div>
                    </PaletteItem>
                  );
                })}
              </PaletteGroup>
            </>
          )}

          {/* Word Goal - in actions mode */}
          {mode === 'actions' && (
            <>
              <PaletteSeparator />
              <PaletteGroup heading="Set Word Goal">
                {filteredWordGoals.map((goal, i) => (
                  <PaletteItem
                    key={goal}
                    onSelect={() => handleSetWordGoal(goal)}
                    selected={6 + i === clampedHighlight}
                  >
                    <Target className="size-4 text-muted-foreground" />
                    <span className="flex-1">{goal} words</span>
                    {store.wordGoal === goal && (
                      <span className="text-xs text-green-600 font-medium">Active</span>
                    )}
                  </PaletteItem>
                ))}
                {store.wordGoal !== null && (
                  <PaletteItem
                    onSelect={handleClearWordGoal}
                    selected={6 + filteredWordGoals.length === clampedHighlight}
                  >
                    <XCircle className="size-4 text-red-500" />
                    <span className="text-red-500">Clear word goal</span>
                  </PaletteItem>
                )}
              </PaletteGroup>
            </>
          )}

          {/* Empty state */}
          {showEmptyState && (
            <div className="py-8 flex flex-col items-center gap-3">
              <OdoSymbol className="size-14 empty-state-icon" />
              <p className="text-sm text-muted-foreground">No results found</p>
            </div>
          )}
        </div>

        {/* Footer hints */}
        <div className="border-t px-3 py-2 flex items-center gap-4 text-xs text-muted-foreground">
          <span>
            <kbd className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono">Enter</kbd>{' '}
            select
          </span>
          <span>
            <kbd className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono">Esc</kbd>{' '}
            close
          </span>
          <span className="ml-auto">
            <kbd className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono">&gt;</kbd> actions{' '}
            <kbd className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono">#</kbd> tags{' '}
            <kbd className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono">/</kbd> folders
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
