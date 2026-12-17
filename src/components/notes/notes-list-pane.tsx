
import React, { useRef, useCallback, useState } from 'react';
import { motion } from 'framer-motion';
import { RotateCcw } from 'lucide-react';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
  arrayMove,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { AnimateIcon } from '@animate-ui/react/icons';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Copy01Icon,
  Delete02Icon,
  HeartIcon,
  MoreHorizontalIcon,
  PinIcon,
} from '@hugeicons/core-free-icons';

import { SidebarTrigger } from '@/components/animate-ui/sidebar';
import { Button } from '@/components/bui/button';
import { ArrowDownWideNarrow, Check } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/bui/dropdown-menu';
import { PlusSign } from '@/components/animate-ui/hugeicons/plus-sign';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';

import { OdoSymbol } from '@/components/odo-symbol';
import { useNotesStore, type Note, type FilterType, type SortBy } from '@/store/notes-store';
import { cn } from '@/lib/utils';
import { format } from 'date-fns';
import { toast } from '@/lib/toast';
import { copyText } from '@/lib/tauri-api';

// ── Helpers ────────────────────────────────────────────────────────────────

function relativeTime(dateStr: string): string {
  if (!dateStr) return '';
  const now = new Date();
  const date = new Date(dateStr);
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHr = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHr / 24);

  if (diffSec < 60) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  if (diffHr < 24) return `${diffHr}h ago`;
  if (diffDay < 7) return `${diffDay}d ago`;
  return format(date, 'MMM d, yyyy');
}

// ── Sort options ─────────────────────────────────────────────────────────

const SORT_OPTIONS: { value: SortBy; label: string }[] = [
  { value: 'updated', label: 'Recently updated' },
  { value: 'created', label: 'Recently created' },
  { value: 'title-asc', label: 'Title A → Z' },
  { value: 'title-desc', label: 'Title Z → A' },
];

// ── Sortable Note Card ─────────────────────────────────────────────────────

function SortableNoteCard({
  note,
  isSelected,
  onSelect,
}: {
  note: Note;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: note.id });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const [confirmDelete, setConfirmDelete] = useState(false);

  const handleRestore = (e: React.MouseEvent) => {
    e.stopPropagation();
    useNotesStore.getState().restoreNote(note.id);
    toast.success('Note restored');
  };

  const handleDeletePermanently = (e: React.MouseEvent) => {
    e.stopPropagation();
    setConfirmDelete(true);
  };

  return (
    <motion.div
      ref={setNodeRef}
      style={style}
      initial={{ opacity: 0, x: -8 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.2 }}
      className={cn(
        'group relative flex flex-col gap-1 rounded-lg border px-3 py-2.5 cursor-pointer transition-all duration-150',
        note.isTrashed
          ? 'border-red-500/40 bg-red-500/5'
          : isSelected
            ? 'border-transparent bg-accent shadow-sm ring-1 ring-primary/20'
            : 'border-transparent hover:bg-accent/60 hover:shadow-sm',
        isDragging && 'opacity-50 shadow-lg ring-2 ring-primary/30'
      )}
      onClick={onSelect}
      {...attributes}
      {...listeners}
    >
      {(note.accentColor || isSelected) && !note.isTrashed && (
        <div
          className="absolute left-0 top-2 bottom-2 w-[3px] rounded-full"
          style={{ backgroundColor: isSelected ? 'var(--primary)' : note.accentColor ?? undefined }}
        />
      )}
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <h3
            className={cn(
              'text-sm font-medium truncate',
              note.isTrashed && 'text-muted-foreground line-through'
            )}
          >
            {note.title || 'Untitled'}
          </h3>
          {note.content && (
            <p className="text-xs text-muted-foreground truncate mt-0.5">
              {note.content.replace(/[#*`[\]()>\-_]/g, '').slice(0, 80)}
            </p>
          )}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                className="opacity-0 group-hover:opacity-100 transition-opacity shrink-0 cursor-pointer"
              />
            }
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
          >
            <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={2} className="size-4" />
            <span className="sr-only">Note actions</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48 rounded-lg">
            {note.isTrashed ? (
              <>
                <DropdownMenuItem onClick={handleRestore}>
                  <RotateCcw className="size-4 text-muted-foreground" />
                  <span>Restore</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={(e: React.MouseEvent) => {
                    e.stopPropagation();
                    copyText(note.title);
                    toast.success('Title copied');
                  }}
                >
                  <HugeiconsIcon icon={Copy01Icon} strokeWidth={2} className="text-muted-foreground" />
                  <span>Copy title</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={handleDeletePermanently}>
                  <HugeiconsIcon icon={Delete02Icon} strokeWidth={2} className="text-muted-foreground" />
                  <span>Delete permanently</span>
                </DropdownMenuItem>
              </>
            ) : (
              <>
            <DropdownMenuItem
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                useNotesStore.getState().togglePin(note.id);
                toast.success(note.isPinned ? 'Unpinned' : 'Pinned to top');
              }}
            >
              <HugeiconsIcon icon={PinIcon} strokeWidth={2} className="text-muted-foreground" />
              <span>{note.isPinned ? 'Unpin' : 'Pin'}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                copyText(note.title);
                toast.success('Title copied');
              }}
            >
              <HugeiconsIcon icon={Copy01Icon} strokeWidth={2} className="text-muted-foreground" />
              <span>Copy title</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                useNotesStore.getState().updateNote(note.id, { isFavorite: !note.isFavorite });
                toast.success(note.isFavorite ? 'Removed from favorites' : 'Added to favorites');
              }}
            >
              <HugeiconsIcon
                icon={HeartIcon}
                strokeWidth={2}
                className={cn('text-muted-foreground', note.isFavorite && 'text-red-500')}
              />
              <span>{note.isFavorite ? 'Unfavorite' : 'Favorite'}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                useNotesStore.getState().updateNote(note.id, { isTrashed: true });
                toast.success('Moved to trash');
              }}
            >
              <HugeiconsIcon icon={Delete02Icon} strokeWidth={2} className="text-muted-foreground" />
              <span>Move to trash</span>
            </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="flex items-center justify-between mt-0.5">
        <div className="flex items-center gap-1.5">
          {note.isPinned && (
            <HugeiconsIcon
              icon={PinIcon}
              strokeWidth={2}
              className="size-3 text-primary"
            />
          )}
          {note.tags && note.tags.length > 0 && (
            <div className="flex items-center gap-1">
              {note.tags.slice(0, 3).map((tag) => (
                <div
                  key={tag.id}
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: tag.color }}
                  title={tag.name}
                />
              ))}
              {note.tags.length > 3 && (
                <span className="text-[10px] text-muted-foreground">+{note.tags.length - 3}</span>
              )}
            </div>
          )}
        </div>
        <span className="text-[10px] text-muted-foreground whitespace-nowrap">
          {relativeTime(note.updatedAt)}
        </span>
      </div>

      {/* Delete-permanently confirmation (trash only) */}
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent onClick={(e: React.MouseEvent) => e.stopPropagation()}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete note permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              &ldquo;{note.title || 'Untitled'}&rdquo; will be removed for good. This action
              cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                useNotesStore.getState().deleteNotePermanently(note.id);
                toast.success('Note deleted permanently');
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </motion.div>
  );
}

// ── Filter title helper ────────────────────────────────────────────────────

function getFilterTitle(
  activeFilter: FilterType,
  searchQuery: string,
  notes: Note[],
  folders: { id: string; name: string; _count?: { notes: number } }[],
  tags: { id: string; name: string; _count?: { notes: number } }[],
  resultCount: number
): { title: string; subtitle: string } {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

  if (searchQuery) {
    return { title: 'Search results', subtitle: `${resultCount} match${resultCount === 1 ? '' : 'es'}` };
  }
  if (activeFilter === 'all') {
    return { title: 'All Notes', subtitle: plural(notes.filter((n) => !n.isTrashed).length, 'note') };
  }
  if (activeFilter === 'favorites') {
    return {
      title: 'Favorites',
      subtitle: plural(notes.filter((n) => !n.isTrashed && n.isFavorite).length, 'note'),
    };
  }
  if (activeFilter === 'trash') {
    return { title: 'Trash', subtitle: plural(notes.filter((n) => n.isTrashed).length, 'note') };
  }
  if (typeof activeFilter === 'object') {
    if (activeFilter.type === 'folder') {
      const folder = folders.find((f) => f.id === activeFilter.id);
      return { title: folder?.name ?? 'Folder', subtitle: plural(resultCount, 'note') };
    }
    if (activeFilter.type === 'tag') {
      const tag = tags.find((t) => t.id === activeFilter.id);
      return { title: tag ? `#${tag.name}` : 'Tag', subtitle: plural(resultCount, 'note') };
    }
  }
  return { title: 'Notes', subtitle: '' };
}

// ── Main List Pane ─────────────────────────────────────────────────────────

export function NotesListPane() {
  const {
    notes,
    folders,
    tags,
    selectedNoteId,
    activeFilter,
    searchQuery,
    isLoading,
    sortBy,
    setSortBy,
    hydrateSortBy,
    setSelectedNoteId,
    createNote,
    reorderNotes,
    filteredNotes,
  } = useNotesStore();

  // Restore the persisted sort preference once on mount (after hydration,
  // to avoid SSR markup mismatch)
  React.useEffect(() => {
    hydrateSortBy();
  }, [hydrateSortBy]);

  // DnD sensors
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor)
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      // dnd-kit disables pointer events on <body> while dragging; make sure
      // it is always restored, even if the drag ended unexpectedly.
      document.body.style.pointerEvents = '';
      if (!over || active.id === over.id) return;
      const items = filteredNotes();
      const oldIndex = items.findIndex((n) => n.id === active.id);
      const newIndex = items.findIndex((n) => n.id === over.id);
      if (oldIndex !== -1 && newIndex !== -1) {
        const reordered = arrayMove(items, oldIndex, newIndex);
        reorderNotes(reordered.map((n) => n.id));
      }
    },
    [filteredNotes, reorderNotes]
  );

  // Drag aborted (Esc pressed, pointercancel, unmount race) — restore pointer events
  const handleDragCancel = useCallback(() => {
    document.body.style.pointerEvents = '';
  }, []);

  // Recent notes for chips (non-trashed, sorted by updatedAt)
  const recentNotes = notes
    .filter((n) => !n.isTrashed)
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    .slice(0, 4);

  const displayedNotes = filteredNotes();
  const { title, subtitle } = getFilterTitle(
    activeFilter,
    searchQuery,
    notes,
    folders,
    tags,
    displayedNotes.length
  );
  const showRecent =
    activeFilter === 'all' && !searchQuery && recentNotes.length > 0 && displayedNotes.length > 0;

  const handleNewNote = () => {
    createNote().then((note) => {
      if (note) {
        setSelectedNoteId(note.id);
        toast.success('New note created');
      }
    });
  };

  return (
    <div className="flex h-full w-full flex-col border-r bg-[var(--note-list)] md:w-[300px] md:shrink-0 xl:w-[330px]">
      {/* ── Header ── */}
      <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3 transition-[width,height] duration-(--animate-ui-sidebar-duration) ease-(--animate-ui-sidebar-easing)">
        <SidebarTrigger className="-ml-1" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold">{title}</h2>
          {subtitle && <p className="truncate text-xs text-muted-foreground">{subtitle}</p>}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Sort notes"
                title={`Sort: ${SORT_OPTIONS.find((o) => o.value === sortBy)?.label ?? 'custom'}`}
              />
            }
          >
            <ArrowDownWideNarrow className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">
              Sort by
            </div>
            <DropdownMenuSeparator />
            {SORT_OPTIONS.map((option) => (
              <DropdownMenuItem
                key={option.value}
                onClick={() => setSortBy(option.value)}
              >
                <span className="flex-1">{option.label}</span>
                {sortBy === option.value && <Check className="size-4 text-primary" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <AnimateIcon animateOnHover asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={handleNewNote}
            aria-label="New note"
            className="text-primary"
          >
            <PlusSign />
          </Button>
        </AnimateIcon>
      </header>

      {/* ── Recent chips ── */}
      {showRecent && (
        <div className="flex gap-2 overflow-x-auto px-3 pt-2.5 pb-1 scrollbar-none">
          {recentNotes.map((note) => (
            <button
              key={note.id}
              onClick={() => setSelectedNoteId(note.id)}
              className={cn(
                'flex items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 text-xs whitespace-nowrap transition-colors hover:bg-accent cursor-pointer',
                selectedNoteId === note.id && 'bg-accent'
              )}
            >
              <div
                className="h-2 w-2 rounded-full shrink-0"
                style={{ backgroundColor: note.accentColor || 'var(--primary)' }}
              />
              <span className="truncate max-w-[80px]">{note.title || 'Untitled'}</span>
              <span className="text-muted-foreground">{relativeTime(note.updatedAt)}</span>
            </button>
          ))}
        </div>
      )}

      {/* ── Note list ── */}
      <div className="odo-scroll flex-1 overflow-y-auto">
        {isLoading ? (
          <div className="flex flex-col items-center justify-center py-12 gap-2 text-muted-foreground">
            <div className="h-6 w-6 border-2 border-current border-t-transparent rounded-full animate-spin" />
            <span className="text-xs">Loading...</span>
          </div>
        ) : displayedNotes.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 gap-2 px-4">
            <OdoSymbol className="size-16 empty-state-icon" />
            <p className="text-sm text-muted-foreground text-center">
              {searchQuery ? 'No notes match your search' : 'No notes here yet'}
            </p>
            {!searchQuery && activeFilter !== 'trash' && (
              <Button variant="outline" size="sm" className="mt-1" onClick={handleNewNote}>
                Create a note
              </Button>
            )}
          </div>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
            onDragCancel={handleDragCancel}
          >
            <SortableContext
              items={displayedNotes.map((n) => n.id)}
              strategy={verticalListSortingStrategy}
            >
              <div className="flex flex-col gap-1 p-2">
                {displayedNotes.map((note) => (
                  <SortableNoteCard
                    key={note.id}
                    note={note}
                    isSelected={selectedNoteId === note.id}
                    onSelect={() => setSelectedNoteId(note.id)}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        )}
      </div>
    </div>
  );
}
