
import React, { useState, useEffect } from 'react';
import { useTheme } from 'next-themes';
import { AnimateIcon } from '@animate-ui/react/icons';
import {
  Sidebar as SidebarRoot,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInput,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
} from '@/components/animate-ui/sidebar';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/bui/collapsible';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/bui/dropdown-menu';
import { Button } from '@/components/bui/button';
import { Input } from '@/components/bui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

// Animated icons (Animate UI)
import { PlusSign } from '@/components/animate-ui/hugeicons/plus-sign';
import { Star } from '@/components/animate-ui/hugeicons/star';
import { Trash } from '@/components/animate-ui/hugeicons/trash';
import { Search01 } from '@/components/animate-ui/hugeicons/search-01';
import { Sun03 } from '@/components/animate-ui/hugeicons/sun-03';
import { Moon02 } from '@/components/animate-ui/hugeicons/moon-02';
import { Sparkle } from '@/components/animate-ui/hugeicons/sparkle';
import { ChartColumn } from '@/components/animate-ui/hugeicons/chart-column';

// Static hugeicons
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowRight01Icon,
  Cancel01Icon,
  Delete02Icon,
  Folder01Icon,
  KeyboardIcon,
  MoreHorizontalIcon,
  NoteIcon,
  PencilEdit02Icon,
  PlusSignIcon,
} from '@hugeicons/core-free-icons';

import { OdoSymbol } from '@/components/odo-symbol';
import { useSidebar } from '@/components/animate-ui/sidebar';
import { Waypoints } from 'lucide-react';
import { useNotesStore, type FilterType } from '@/store/notes-store';
import { useAnimatedThemeToggle } from '@/lib/use-animated-theme';
import { useIsHydrated } from '@/lib/use-hydrated';
import { NOTE_TEMPLATES } from '@/lib/note-templates';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';

const ACCENT_COLORS = [
  { name: 'red', value: '#EF4444' },
  { name: 'orange', value: '#F97316' },
  { name: 'amber', value: '#F59E0B' },
  { name: 'green', value: '#22C55E' },
  { name: 'cyan', value: '#06B6D4' },
  { name: 'blue', value: '#3B82F6' },
  { name: 'violet', value: '#8B5CF6' },
  { name: 'pink', value: '#EC4899' },
];

function isFilter(filter: FilterType, type: 'all' | 'favorites' | 'trash'): boolean {
  return filter === type;
}

function isFolderFilter(filter: FilterType, id: string): boolean {
  return typeof filter === 'object' && filter.type === 'folder' && filter.id === id;
}

function isTagFilter(filter: FilterType, id: string): boolean {
  return typeof filter === 'object' && filter.type === 'tag' && filter.id === id;
}

// ── Helpers ─────────────────────────────────────────────────────────────

/**
 * Animated theme menu item — circular reveal expanding from the button.
 * Rendered only once the resolved theme is known (see parent) so the switch
 * animation library never strips the `dark` class during hydration.
 */
function AnimatedThemeMenuItem({
  isDark,
  onActivate,
}: {
  isDark: boolean;
  onActivate?: () => void;
}) {
  const { setTheme } = useTheme();
  const { ref, toggleSwitchTheme } = useAnimatedThemeToggle(isDark);

  return (
    <AnimateIcon animateOnHover asChild>
      <SidebarMenuButton
        ref={ref}
        tooltip={isDark ? 'Light mode' : 'Dark mode'}
        onClick={() => {
          void toggleSwitchTheme();
          onActivate?.();
        }}
      >
        {isDark ? <Sun03 /> : <Moon02 />}
        <span>{isDark ? 'Light mode' : 'Dark mode'}</span>
      </SidebarMenuButton>
    </AnimateIcon>
  );
}

export function AppSidebar(props: React.ComponentProps<typeof SidebarRoot>) {
  const {
    notes,
    folders,
    tags,
    activeFilter,
    setActiveFilter,
    setSelectedNoteId,
    setSearchQuery,
    createNote,
    createFromTemplate,
    createFolder,
    renameFolder,
    deleteFolder,
    createTag,
    renameTag,
    deleteTag,
    setShowStats,
    setShowGraph,
    setShowShortcuts,
  } = useNotesStore();

  const { resolvedTheme } = useTheme();
  const { isMobile, setOpenMobile } = useSidebar();

  // The animated theme switch mounts only once the resolved theme is known:
  // next-themes reports `undefined` during SSR and the first client render,
  // and mounting the animation hook before that would briefly strip the
  // `dark` class and flash for dark users.
  const themeIsDark = resolvedTheme === 'dark';
  const themeResolved = resolvedTheme !== undefined;

  // The animated item swaps the tree only AFTER hydration: rendering it during
  // the first client render (when next-themes already resolved the theme from
  // localStorage) makes the server/client trees diverge and shifts every
  // downstream useId (Base UI tooltip ids) → hydration mismatch.
  const themeItemMounted = useIsHydrated();

  const closeMobileSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };

  // Local state
  const [localSearch, setLocalSearch] = useState('');
  const [showTemplates, setShowTemplates] = useState(false);
  const [showNewFolderDialog, setShowNewFolderDialog] = useState(false);
  const [showNewTagDialog, setShowNewTagDialog] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [newTagName, setNewTagName] = useState('');
  const [newTagColor, setNewTagColor] = useState('#22C55E');
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renamingTagId, setRenamingTagId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // Debounced search
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchQuery(localSearch);
    }, 300);
    return () => clearTimeout(timer);
  }, [localSearch, setSearchQuery]);

  const activeNotes = notes.filter((n) => !n.isTrashed);
  const favoriteCount = activeNotes.filter((n) => n.isFavorite).length;
  const trashCount = notes.filter((n) => n.isTrashed).length;

  // Handlers
  const handleNewNote = () => {
    createNote().then((note) => {
      if (note) {
        setSelectedNoteId(note.id);
        toast.success('New note created');
        closeMobileSidebar();
      }
    });
  };

  const handleTemplateSelect = async (templateId: string) => {
    const note = await createFromTemplate(templateId);
    if (note) {
      setShowTemplates(false);
      setSelectedNoteId(note.id);
      toast.success('Note created from template');
      closeMobileSidebar();
    }
  };

  const handleCreateFolder = async () => {
    if (!newFolderName.trim()) return;
    const folder = await createFolder({ name: newFolderName.trim() });
    if (folder) {
      toast.success(`Folder "${newFolderName.trim()}" created`);
      setNewFolderName('');
      setShowNewFolderDialog(false);
    }
  };

  const handleCreateTag = async () => {
    if (!newTagName.trim()) return;
    const tag = await createTag({ name: newTagName.trim(), color: newTagColor });
    if (tag) {
      toast.success(`Tag "${newTagName.trim()}" created`);
      setNewTagName('');
      setShowNewTagDialog(false);
    }
  };

  const handleRenameFolder = async (folderId: string) => {
    if (!renameValue.trim()) return;
    await renameFolder(folderId, renameValue.trim());
    toast.success('Folder renamed');
    setRenamingFolderId(null);
    setRenameValue('');
  };

  const handleRenameTag = async (tagId: string) => {
    if (!renameValue.trim()) return;
    await renameTag(tagId, renameValue.trim());
    toast.success('Tag renamed');
    setRenamingTagId(null);
    setRenameValue('');
  };

  const selectFilter = (filter: FilterType) => {
    setActiveFilter(filter);
    setSelectedNoteId(null);
    closeMobileSidebar();
  };

  return (
    <SidebarRoot collapsible="icon" {...props}>
      {/* ── Brand header ── */}
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size="lg"
              tooltip="odo — all notes"
              onClick={() => selectFilter('all')}
              className="py-1!"
            >
              {/* `!` overrides the menu button's `[&_svg]:size-4` so the brand
                  mark stays prominent; collapsed rail swaps to a full-bleed 32px tile. */}
              <OdoSymbol className="size-10! shrink-0 rounded-xl shadow-sm group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:rounded-lg" />
              <div className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate text-[15px] font-bold lowercase tracking-tight">odo</span>
                <span className="truncate text-xs text-sidebar-foreground/60">
                  {activeNotes.length} {activeNotes.length === 1 ? 'note' : 'notes'}
                </span>
              </div>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        {/* ── Search + New note ── */}
        <SidebarGroup className="pt-0">
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <AnimateIcon
                  animateOnHover
                  asChild
                  className="group-data-[collapsible=icon]:hidden relative block"
                >
                  <div>
                    <span className="text-muted-foreground pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 flex [&_svg]:size-4">
                      <Search01 />
                    </span>
                    <SidebarInput
                      className="search-input-odo pl-8"
                      placeholder="Search notes..."
                      value={localSearch}
                      onChange={(e) => setLocalSearch(e.target.value)}
                    />
                    {localSearch && (
                      <button
                        className="text-muted-foreground hover:text-foreground absolute right-2 top-1/2 -translate-y-1/2 flex size-4 items-center justify-center"
                        onClick={() => setLocalSearch('')}
                        aria-label="Clear search"
                      >
                        <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} className="size-3.5" />
                      </button>
                    )}
                  </div>
                </AnimateIcon>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <AnimateIcon animateOnHover asChild>
                  <SidebarMenuButton
                    tooltip="New note"
                    onClick={handleNewNote}
                    className="bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary border border-primary/20 shadow-none mt-1"
                  >
                    <PlusSign />
                    <span>New note</span>
                  </SidebarMenuButton>
                </AnimateIcon>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        {/* ── Library ── */}
        <SidebarGroup>
          <SidebarGroupLabel>Library</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  tooltip="All notes"
                  isActive={isFilter(activeFilter, 'all')}
                  onClick={() => selectFilter('all')}
                >
                  <HugeiconsIcon icon={NoteIcon} strokeWidth={2} />
                  <span>All notes</span>
                  <SidebarMenuBadge>{activeNotes.length}</SidebarMenuBadge>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <AnimateIcon animateOnHover asChild>
                  <SidebarMenuButton
                    tooltip="Favorites"
                    isActive={isFilter(activeFilter, 'favorites')}
                    onClick={() => selectFilter('favorites')}
                  >
                    <Star />
                    <span>Favorites</span>
                    <SidebarMenuBadge>{favoriteCount}</SidebarMenuBadge>
                  </SidebarMenuButton>
                </AnimateIcon>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <AnimateIcon animateOnHover asChild>
                  <SidebarMenuButton
                    tooltip="Trash"
                    isActive={isFilter(activeFilter, 'trash')}
                    onClick={() => selectFilter('trash')}
                  >
                    <Trash />
                    <span>Trash</span>
                    <SidebarMenuBadge>{trashCount}</SidebarMenuBadge>
                  </SidebarMenuButton>
                </AnimateIcon>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>

        {/* ── Folders ── */}
        <SidebarGroup>
          <Collapsible defaultOpen className="group/folders">
            <SidebarGroupLabel render={<CollapsibleTrigger />}>
              <HugeiconsIcon
                icon={ArrowRight01Icon}
                strokeWidth={2}
                className="transition-transform duration-200 ease-[cubic-bezier(0.215,0.61,0.355,1)] group-data-open/folders:rotate-90"
              />
              <span>Folders</span>
            </SidebarGroupLabel>
            <SidebarGroupAction
              title="New folder"
              onClick={() => setShowNewFolderDialog(true)}
            >
              <HugeiconsIcon icon={PlusSignIcon} strokeWidth={2} />
              <span className="sr-only">New folder</span>
            </SidebarGroupAction>
            <CollapsibleContent>
              <SidebarGroupContent>
                <SidebarMenu>
                  {folders.length === 0 && (
                    <div className="group-data-[collapsible=icon]:hidden px-2 py-1 text-xs text-sidebar-foreground/50">
                      No folders yet
                    </div>
                  )}
                  {folders.map((folder) => (
                    <SidebarMenuItem key={folder.id}>
                      <SidebarMenuButton
                        tooltip={folder.name}
                        isActive={isFolderFilter(activeFilter, folder.id)}
                        onClick={() => selectFilter({ type: 'folder', id: folder.id })}
                      >
                        <HugeiconsIcon
                          icon={Folder01Icon}
                          strokeWidth={2}
                          style={{ color: folder.color }}
                        />
                        <span>{folder.name}</span>
                        <SidebarMenuBadge className="max-md:-translate-x-6 transition-transform duration-200 ease-out md:group-hover/menu-item:-translate-x-6 md:group-focus-within/menu-item:-translate-x-6 md:group-has-data-popup-open/menu-item:-translate-x-6">
                          {folder._count?.notes ?? 0}
                        </SidebarMenuBadge>
                      </SidebarMenuButton>
                      <DropdownMenu>
                        <DropdownMenuTrigger render={<SidebarMenuAction showOnHover />}>
                          <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={2} />
                          <span className="sr-only">More</span>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent side="right" align="start" className="w-44 rounded-lg">
                          <DropdownMenuItem
                            onClick={() => {
                              setRenamingFolderId(folder.id);
                              setRenameValue(folder.name);
                            }}
                          >
                            <HugeiconsIcon
                              icon={PencilEdit02Icon}
                              strokeWidth={2}
                              className="text-muted-foreground"
                            />
                            <span>Rename</span>
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => {
                              deleteFolder(folder.id);
                              toast.success('Folder deleted');
                            }}
                          >
                            <HugeiconsIcon
                              icon={Delete02Icon}
                              strokeWidth={2}
                              className="text-muted-foreground"
                            />
                            <span>Delete</span>
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </CollapsibleContent>
          </Collapsible>
        </SidebarGroup>

        {/* ── Tags ── */}
        <SidebarGroup>
          <Collapsible defaultOpen className="group/tags">
            <SidebarGroupLabel render={<CollapsibleTrigger />}>
              <HugeiconsIcon
                icon={ArrowRight01Icon}
                strokeWidth={2}
                className="transition-transform duration-200 ease-[cubic-bezier(0.215,0.61,0.355,1)] group-data-open/tags:rotate-90"
              />
              <span>Tags</span>
            </SidebarGroupLabel>
            <SidebarGroupAction title="New tag" onClick={() => setShowNewTagDialog(true)}>
              <HugeiconsIcon icon={PlusSignIcon} strokeWidth={2} />
              <span className="sr-only">New tag</span>
            </SidebarGroupAction>
            <CollapsibleContent>
              <SidebarGroupContent>
                <SidebarMenu>
                  {tags.length === 0 && (
                    <div className="group-data-[collapsible=icon]:hidden px-2 py-1 text-xs text-sidebar-foreground/50">
                      No tags yet
                    </div>
                  )}
                  {tags.map((tag) => (
                    <SidebarMenuItem key={tag.id}>
                      <SidebarMenuButton
                        tooltip={tag.name}
                        isActive={isTagFilter(activeFilter, tag.id)}
                        onClick={() => selectFilter({ type: 'tag', id: tag.id })}
                      >
                        <span
                          className="size-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: tag.color }}
                        />
                        <span>{tag.name}</span>
                        <SidebarMenuBadge className="max-md:-translate-x-6 transition-transform duration-200 ease-out md:group-hover/menu-item:-translate-x-6 md:group-focus-within/menu-item:-translate-x-6 md:group-has-data-popup-open/menu-item:-translate-x-6">
                          {tag._count?.notes ?? 0}
                        </SidebarMenuBadge>
                      </SidebarMenuButton>
                      <DropdownMenu>
                        <DropdownMenuTrigger render={<SidebarMenuAction showOnHover />}>
                          <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={2} />
                          <span className="sr-only">More</span>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent side="right" align="start" className="w-44 rounded-lg">
                          <DropdownMenuItem
                            onClick={() => {
                              setRenamingTagId(tag.id);
                              setRenameValue(tag.name);
                            }}
                          >
                            <HugeiconsIcon
                              icon={PencilEdit02Icon}
                              strokeWidth={2}
                              className="text-muted-foreground"
                            />
                            <span>Rename</span>
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => {
                              deleteTag(tag.id);
                              toast.success('Tag deleted');
                            }}
                          >
                            <HugeiconsIcon
                              icon={Delete02Icon}
                              strokeWidth={2}
                              className="text-muted-foreground"
                            />
                            <span>Delete</span>
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </CollapsibleContent>
          </Collapsible>
        </SidebarGroup>
      </SidebarContent>

      {/* ── Footer ── */}
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <AnimateIcon animateOnHover asChild>
              <SidebarMenuButton tooltip="Knowledge Graph" onClick={() => { setShowGraph(true); closeMobileSidebar(); }}>
                <Waypoints />
                <span>Knowledge Graph</span>
              </SidebarMenuButton>
            </AnimateIcon>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <AnimateIcon animateOnHover asChild>
              <SidebarMenuButton tooltip="Statistics" onClick={() => { setShowStats(true); closeMobileSidebar(); }}>
                <ChartColumn />
                <span>Statistics</span>
              </SidebarMenuButton>
            </AnimateIcon>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <AnimateIcon animateOnHover asChild>
              <SidebarMenuButton tooltip="Templates" onClick={() => { setShowTemplates(true); closeMobileSidebar(); }}>
                <Sparkle />
                <span>Templates</span>
              </SidebarMenuButton>
            </AnimateIcon>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton tooltip="Shortcuts" onClick={() => { setShowShortcuts(true); closeMobileSidebar(); }}>
              <HugeiconsIcon icon={KeyboardIcon} strokeWidth={2} />
              <span>Shortcuts</span>
              <SidebarMenuBadge>?</SidebarMenuBadge>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            {themeResolved && themeItemMounted ? (
              <AnimatedThemeMenuItem isDark={themeIsDark} onActivate={closeMobileSidebar} />
            ) : (
              <SidebarMenuButton tooltip="Dark mode">
                <Moon02 />
                <span>Dark mode</span>
              </SidebarMenuButton>
            )}
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />

      {/* ── Templates Dialog ── */}
      <Dialog open={showTemplates} onOpenChange={setShowTemplates}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Note Templates</DialogTitle>
            <DialogDescription>Start with a pre-built template</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3 mt-2">
            {NOTE_TEMPLATES.map((template) => (
              <button
                key={template.id}
                className={cn(
                  'flex flex-col items-start gap-2 rounded-lg border-l-[3px] p-3 text-left transition-colors hover:bg-accent'
                )}
                style={{ borderLeftColor: template.color }}
                onClick={() => handleTemplateSelect(template.id)}
              >
                <div
                  className="flex items-center justify-center h-9 w-9 rounded-full"
                  style={{ backgroundColor: `${template.color}20`, color: template.color }}
                >
                  <HugeiconsIcon icon={NoteIcon} strokeWidth={2} className="size-4" />
                </div>
                <div>
                  <p className="text-sm font-medium">{template.name}</p>
                  <p className="text-xs text-muted-foreground line-clamp-2">{template.description}</p>
                </div>
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {/* ── New Folder Dialog ── */}
      <Dialog open={showNewFolderDialog} onOpenChange={setShowNewFolderDialog}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>New Folder</DialogTitle>
            <DialogDescription>Create a new folder to organize your notes</DialogDescription>
          </DialogHeader>
          <Input
            placeholder="Folder name"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleCreateFolder()}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowNewFolderDialog(false)}>
              Cancel
            </Button>
            <Button onClick={handleCreateFolder} disabled={!newFolderName.trim()}>
              Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── New Tag Dialog ── */}
      <Dialog open={showNewTagDialog} onOpenChange={setShowNewTagDialog}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>New Tag</DialogTitle>
            <DialogDescription>Create a new tag to categorize your notes</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <Input
              placeholder="Tag name"
              value={newTagName}
              onChange={(e) => setNewTagName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleCreateTag()}
              autoFocus
            />
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Color:</span>
              <div className="flex gap-1.5">
                {ACCENT_COLORS.map((c) => (
                  <button
                    key={c.name}
                    className={cn(
                      'h-5 w-5 rounded-full transition-transform',
                      newTagColor === c.value && 'ring-2 ring-primary ring-offset-1 scale-110'
                    )}
                    style={{ backgroundColor: c.value }}
                    onClick={() => setNewTagColor(c.value)}
                    aria-label={`Color ${c.name}`}
                  />
                ))}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowNewTagDialog(false)}>
              Cancel
            </Button>
            <Button onClick={handleCreateTag} disabled={!newTagName.trim()}>
              Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Rename Folder Dialog ── */}
      <Dialog open={!!renamingFolderId} onOpenChange={(open) => !open && setRenamingFolderId(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Rename Folder</DialogTitle>
          </DialogHeader>
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && renamingFolderId) handleRenameFolder(renamingFolderId);
            }}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenamingFolderId(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => renamingFolderId && handleRenameFolder(renamingFolderId)}
              disabled={!renameValue.trim()}
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Rename Tag Dialog ── */}
      <Dialog open={!!renamingTagId} onOpenChange={(open) => !open && setRenamingTagId(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Rename Tag</DialogTitle>
          </DialogHeader>
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && renamingTagId) handleRenameTag(renamingTagId);
            }}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenamingTagId(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => renamingTagId && handleRenameTag(renamingTagId)}
              disabled={!renameValue.trim()}
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SidebarRoot>
  );
}
