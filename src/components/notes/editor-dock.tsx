
import React, { useEffect, useMemo, useRef, useState, useLayoutEffect } from 'react';
import {
  ArrowLeft,
  Bold,
  Brackets,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  Code,
  FolderOpen,
  Heading1,
  Heading2,
  Heading3,
  Images,
  Italic,
  Languages,
  Link2,
  List,
  ListOrdered,
  Mic,
  MicOff,
  Minus,
  Music,
  Pause,
  Play,
  Redo2,
  Settings2,
  Strikethrough,
  Table,
  Target,
  TextQuote,
  Underline,
  Undo2,
  X,
} from 'lucide-react';
import { useNotesStore, type Note } from '@/store/notes-store';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/animate-ui/dropdown-menu';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/animate-ui/tooltip';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { useAudioSource } from '@/hooks/use-media-audio';
import type { DictationLanguage } from '@/lib/tauri-api';

const WORD_GOAL_PRESETS = [100, 250, 500, 1000, 2000];

const DICTATION_LANGUAGES: { value: DictationLanguage; label: string; short: string }[] = [
  { value: 'auto', label: 'Auto-detect', short: 'Auto' },
  { value: 'en', label: 'English', short: 'EN' },
  { value: 'fr', label: 'Français', short: 'FR' },
];

type DockTab = 'style' | 'insert';

/** Slide-out curve shared by the tab viewport width + translate. */
const TAB_SLIDE_TRANSITION = '340ms cubic-bezier(0.22, 1, 0.36, 1)';

/** Soft edge fade so the sliding tools "melt" out of the toolbar. */
const TAB_EDGE_MASK =
  'linear-gradient(to right, transparent, black 8px, black calc(100% - 8px), transparent)';

function formatRecordingTime(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ── Dock primitives ────────────────────────────────────────────────────────

function DockDivider() {
  return <div className="mx-1 h-5 w-px shrink-0 bg-border" aria-hidden="true" />;
}

function DockButton({
  icon: Icon,
  label,
  shortcut,
  onClick,
  disabled = false,
  active = false,
  danger = false,
  children,
}: {
  icon?: React.ComponentType<{ className?: string }>;
  label: string;
  /** Optional keyboard hint shown inside the tooltip (e.g. "Ctrl+B"). */
  shortcut?: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  danger?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        onClick={onClick}
        aria-label={label}
        aria-pressed={active || undefined}
        disabled={disabled}
        className={cn(
          'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-all duration-100 hover:bg-accent hover:text-foreground active:scale-90 disabled:pointer-events-none disabled:opacity-35',
          active && !danger && 'bg-[var(--odo-accent)]/12 text-[var(--odo-accent)]',
          danger && 'bg-red-500/10 text-red-500 hover:bg-red-500/15 hover:text-red-500'
        )}
      >
        {Icon ? <Icon className="h-4 w-4" /> : children}
      </TooltipTrigger>
      <TooltipContent side="top">
        {label}
        {shortcut && (
          <kbd
            data-slot="kbd"
            className="ml-1 rounded-sm font-sans text-[10px] tracking-widest opacity-70"
          >
            {shortcut}
          </kbd>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/** Shared styling for the dropdown triggers (Aa, Lists) — menu + tooltip. */
const DOCK_MENU_TRIGGER_CLS =
  'flex h-8 shrink-0 items-center gap-0.5 rounded-lg px-2 text-muted-foreground transition-all duration-100 hover:bg-accent hover:text-foreground active:scale-95 data-popup-open:bg-accent data-popup-open:text-foreground';

// ── EditorDock ─────────────────────────────────────────────────────────────

export interface EditorDockProps {
  note: Note;
  activeFormat: string | null;
  activeTypeTab: string;
  isRecording: boolean;
  recordingSeconds: number;
  canUndo: boolean;
  canRedo: boolean;
  wordGoal: number | null;
  content: string;
  onToolbarAction: (action: string) => void;
  onTypeTabClick: (tab: string) => void;
  onInsertCheckbox: () => void;
  onTriggerImageUpload: () => void;
  onTriggerAudioUpload: () => void;
  onToggleRecording: () => void;
  dictationLanguage: DictationLanguage;
  onDictationLanguageChange: (lang: DictationLanguage) => void;
  onMoveToFolder: (folderId: string | null) => void;
  onToggleTag: (tagId: string) => void;
  onSetWordGoal: (goal: number | null) => void;
}

export function EditorDock({
  note,
  activeFormat,
  activeTypeTab,
  isRecording,
  recordingSeconds,
  canUndo,
  canRedo,
  wordGoal,
  content,
  onToolbarAction,
  onTypeTabClick,
  onInsertCheckbox,
  onTriggerImageUpload,
  onTriggerAudioUpload,
  onToggleRecording,
  dictationLanguage,
  onDictationLanguageChange,
  onMoveToFolder,
  onToggleTag,
  onSetWordGoal,
}: EditorDockProps) {
  const { folders, tags } = useNotesStore();

  // ── Tabs: style (default) ⇄ insert ──
  // The parent mounts this component with key={note.id}, so entering a note
  // always starts on the style tab (state resets on remount).
  const [activeTab, setActiveTab] = useState<DockTab>('style');

  // Both panes render side by side inside an overflow-hidden viewport; the
  // viewport's width animates to the active pane while the row translates,
  // so switching tabs slides the old tools out and the new ones in.
  const stylePaneRef = useRef<HTMLDivElement | null>(null);
  const insertPaneRef = useRef<HTMLDivElement | null>(null);
  const [stylePaneWidth, setStylePaneWidth] = useState(0);
  const [insertPaneWidth, setInsertPaneWidth] = useState(0);

  useLayoutEffect(() => {
    const measure = () => {
      setStylePaneWidth(stylePaneRef.current?.offsetWidth ?? 0);
      setInsertPaneWidth(insertPaneRef.current?.offsetWidth ?? 0);
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (stylePaneRef.current) ro.observe(stylePaneRef.current);
    if (insertPaneRef.current) ro.observe(insertPaneRef.current);
    return () => ro.disconnect();
  }, []);

  // ── Media (images / audio) referenced by the note's markdown ──
  const mediaItems = useMemo(() => {
    const items: { kind: 'image' | 'audio'; url: string; name: string }[] = [];
    const re = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const alt = m[1];
      const url = m[2];
      if (/^audio/i.test(alt)) {
        items.push({
          kind: 'audio',
          url,
          name: alt.replace(/^audio:?\s*/i, '') || 'Audio clip',
        });
      } else {
        items.push({ kind: 'image', url, name: alt || 'Image' });
      }
      if (items.length >= 12) break;
    }
    return items;
  }, [content]);

  // Lightweight preview playback for audio chips + image lightbox
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const autoPlayPreviewRef = useRef(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const { src: previewSrc, error: previewError } = useAudioSource(previewUrl);

  const toggleAudioPreview = (url: string) => {
    const audio = previewAudioRef.current;
    if (!audio) return;
    if (previewUrl === url) {
      if (!audio.paused) {
        audio.pause();
        return;
      }
      if (previewSrc) {
        void audio.play().catch(() => setPreviewPlaying(false));
      } else if (!previewError) {
        autoPlayPreviewRef.current = true;
      }
      return;
    }
    autoPlayPreviewRef.current = true;
    audio.pause();
    setPreviewPlaying(false);
    setPreviewUrl(url);
  };

  useEffect(() => {
    const audio = previewAudioRef.current;
    if (!audio) return;
    if (!previewUrl) {
      autoPlayPreviewRef.current = false;
      audio.pause();
      return;
    }
    if (previewError) {
      autoPlayPreviewRef.current = false;
      setPreviewPlaying(false);
      return;
    }
    if (!previewSrc) return;
    if (audio.src !== previewSrc) {
      audio.src = previewSrc;
    }
    if (autoPlayPreviewRef.current) {
      autoPlayPreviewRef.current = false;
      void audio.play().catch(() => setPreviewPlaying(false));
    }
  }, [previewUrl, previewSrc, previewError]);

  const imageCount = mediaItems.filter((i) => i.kind === 'image').length;
  const audioCount = mediaItems.filter((i) => i.kind === 'audio').length;

  return (
    <TooltipProvider delay={250}>
      <div className="w-fit max-w-full">
        <nav
          aria-label="Editor formatting toolbar"
          className="flex items-center gap-0.5 rounded-2xl border bg-background/95 p-1.5 shadow-[0_10px_36px_rgba(0,0,0,0.16)] backdrop-blur-md max-w-full"
        >
        {/* ── Sliding tab viewport: style ⇄ insert ── */}
        <div
          className="min-w-0 overflow-hidden"
          style={{
            width: activeTab === 'style' ? stylePaneWidth : insertPaneWidth,
            transition: `width ${TAB_SLIDE_TRANSITION}`,
            maskImage: TAB_EDGE_MASK,
            WebkitMaskImage: TAB_EDGE_MASK,
          }}
        >
          <div
            className="flex"
            style={{
              transform: `translateX(${activeTab === 'style' ? 0 : -stylePaneWidth}px)`,
              transition: `transform ${TAB_SLIDE_TRANSITION}`,
            }}
          >
            <div
              ref={stylePaneRef}
              role="tabpanel"
              aria-label="Style tools"
              aria-hidden={activeTab !== 'style'}
              inert={activeTab !== 'style' || undefined}
              className="flex shrink-0 items-center gap-0.5 px-2"
            >
        {/* ── Text style ── */}
        <Tooltip>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <TooltipTrigger aria-label="Text style" className={DOCK_MENU_TRIGGER_CLS} />
              }
            >
              <span className="text-sm font-semibold tracking-tight">Aa</span>
              <ChevronDown className="h-3 w-3 opacity-50" />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" className="w-48">
              <DropdownMenuItem onClick={() => onTypeTabClick('title')}>
                <Heading1 className="h-4 w-4 mr-2" />
                Title
                <DropdownMenuShortcut>Ctrl+Alt+1</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => onTypeTabClick('subtitle')}>
                <Heading2 className="h-4 w-4 mr-2" />
                Subtitle
                <DropdownMenuShortcut>Ctrl+Alt+2</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => onTypeTabClick('small')}>
                <Heading3 className="h-4 w-4 mr-2" />
                Small heading
                <DropdownMenuShortcut>Ctrl+Alt+3</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => onTypeTabClick('content')}>
                <TextQuote className="h-4 w-4 mr-2" />
                Body
                <DropdownMenuShortcut>Ctrl+Alt+0</DropdownMenuShortcut>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <TooltipContent side="top">Text style</TooltipContent>
        </Tooltip>

        <DockButton
          icon={Bold}
          label="Bold"
          shortcut="Ctrl+B"
          active={activeFormat === 'bold'}
          onClick={() => onToolbarAction('bold')}
        />
        <DockButton
          icon={Italic}
          label="Italic"
          shortcut="Ctrl+I"
          active={activeFormat === 'italic'}
          onClick={() => onToolbarAction('italic')}
        />
        <DockButton
          icon={Underline}
          label="Underline"
          shortcut="Ctrl+U"
          active={activeFormat === 'underline'}
          onClick={() => onToolbarAction('underline')}
        />
        <DockButton
          icon={Strikethrough}
          label="Strikethrough"
          shortcut="Ctrl+Shift+S"
          active={activeFormat === 'strike'}
          onClick={() => onToolbarAction('strike')}
        />
        <DockButton
          icon={Code}
          label="Code"
          shortcut="Ctrl+E"
          active={activeFormat === 'code'}
          onClick={() => onToolbarAction('code')}
        />

        <DockDivider />

        {/* ── Lists & tasks ── */}
        <Tooltip>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <TooltipTrigger aria-label="Lists" className={DOCK_MENU_TRIGGER_CLS} />
              }
            >
              <List className="h-4 w-4" />
              <ChevronDown className="h-3 w-3 opacity-50" />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" className="w-48">
              <DropdownMenuItem onClick={() => onToolbarAction('ul')}>
                <List className="h-4 w-4 mr-2" />
                Bullet list
                <DropdownMenuShortcut>Ctrl+Shift+8</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => onToolbarAction('ol')}>
                <ListOrdered className="h-4 w-4 mr-2" />
                Numbered list
                <DropdownMenuShortcut>Ctrl+Shift+7</DropdownMenuShortcut>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <TooltipContent side="top">Lists</TooltipContent>
        </Tooltip>
        <DockButton
          icon={CheckSquare}
          label="Task"
          onClick={onInsertCheckbox}
        />
        <DockButton
          icon={TextQuote}
          label="Quote block"
          active={activeFormat === 'quote'}
          onClick={() => onToolbarAction('quote')}
        />
            </div>

            {/* Insert tab */}
            <div
              ref={insertPaneRef}
              role="tabpanel"
              aria-label="Insert tools"
              aria-hidden={activeTab !== 'insert'}
              inert={activeTab !== 'insert' || undefined}
              className="flex shrink-0 items-center gap-0.5 px-2"
            >
        <DockButton
          icon={Table}
          label="Insert table"
          active={activeFormat === 'table'}
          onClick={() => onToolbarAction('table')}
        />
        <DockButton icon={Images} label="Insert image" onClick={onTriggerImageUpload} />
        <DockButton icon={Music} label="Attach audio" onClick={onTriggerAudioUpload} />
        <DockButton
          icon={Link2}
          label="Link"
          active={activeFormat === 'link'}
          onClick={() => onToolbarAction('link')}
        />
        <DockButton
          icon={Brackets}
          label="Link note [["
          active={activeFormat === 'link-note'}
          onClick={() => onToolbarAction('link-note')}
        />

        <DockDivider />

        <DockButton
          icon={Minus}
          label="Horizontal rule"
          onClick={() => onToolbarAction('hr')}
        />
            </div>
          </div>
        </div>

        <DockDivider />

        {/* ── History ── */}
        <DockButton
          icon={Undo2}
          label="Undo"
          shortcut="Ctrl+Z"
          disabled={!canUndo}
          onClick={() => onToolbarAction('undo')}
        />
        <DockButton
          icon={Redo2}
          label="Redo"
          shortcut="Ctrl+Shift+Z"
          disabled={!canRedo}
          onClick={() => onToolbarAction('redo')}
        />

        <DockDivider />

        {/* ── Dictation ── */}
        {isRecording ? (
          <div className="flex shrink-0 items-center gap-1 rounded-lg bg-red-500/10 py-1 pl-1 pr-2">
            <Tooltip>
              <TooltipTrigger
                type="button"
                onClick={onToggleRecording}
                aria-label="Stop dictation"
                className="flex h-7 w-7 items-center justify-center rounded-md text-red-500 transition-colors hover:text-red-600"
              >
                <MicOff className="h-4 w-4" />
              </TooltipTrigger>
              <TooltipContent side="top">Stop dictation</TooltipContent>
            </Tooltip>
            <span className="relative flex h-2 w-2" aria-hidden="true">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-70" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-red-500" />
            </span>
            <span className="text-xs font-medium tabular-nums text-red-500">
              {formatRecordingTime(recordingSeconds)}
            </span>
          </div>
        ) : (
          <DockButton icon={Mic} label="Dictate" onClick={onToggleRecording} />
        )}

        {/* ── Dictation language ── */}
        <Tooltip>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <TooltipTrigger
                  aria-label="Dictation language"
                  className={DOCK_MENU_TRIGGER_CLS}
                />
              }
            >
              <Languages className="h-4 w-4" />
              <span className="text-xs font-medium">
                {DICTATION_LANGUAGES.find((l) => l.value === dictationLanguage)?.short ?? 'Auto'}
              </span>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="end" className="w-44">
              {DICTATION_LANGUAGES.map((lang) => (
                <DropdownMenuItem
                  key={lang.value}
                  onClick={() => onDictationLanguageChange(lang.value)}
                >
                  {lang.label}
                  {dictationLanguage === lang.value && (
                    <Check className="ml-auto h-3.5 w-3.5" />
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <TooltipContent side="top">Dictation language</TooltipContent>
        </Tooltip>

        {/* ── Media in this note ── */}
        {mediaItems.length > 0 && (
          <>
            <DockDivider />
            <Tooltip>
              <Popover>
                <PopoverTrigger asChild>
                  <TooltipTrigger
                    type="button"
                    aria-label={`Media in this note, ${imageCount} images, ${audioCount} audio clips`}
                    className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-all duration-100 hover:bg-accent hover:text-foreground active:scale-90"
                  >
                    <Images className="h-4 w-4" />
                    <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--odo-accent)] px-1 text-[9px] font-semibold leading-none text-white">
                      {mediaItems.length}
                    </span>
                  </TooltipTrigger>
                </PopoverTrigger>
                <TooltipContent side="top">
                  Media in this note ({mediaItems.length})
                </TooltipContent>
              <PopoverContent side="top" align="end" className="w-72 p-3">
                <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <Images className="h-3.5 w-3.5" />
                  Media in this note
                </div>
                <div className="max-h-56 space-y-2 overflow-y-auto odo-scroll">
                  <div className="flex flex-wrap gap-2">
                    {mediaItems.map((item) =>
                      item.kind === 'image' ? (
                        <button
                          key={item.url}
                          type="button"
                          onClick={() => setLightboxSrc(item.url)}
                          title={`View ${item.name}`}
                          aria-label={`View image ${item.name}`}
                          className="h-14 w-14 shrink-0 overflow-hidden rounded-lg border transition-colors hover:border-[var(--odo-accent)]"
                        >
                          <img
                            src={item.url}
                            alt={item.name}
                            className="h-full w-full object-cover"
                            loading="lazy"
                          />
                        </button>
                      ) : (
                        <div
                          key={item.url}
                          className="flex max-w-[150px] items-center gap-1.5 rounded-lg border bg-muted/50 py-1.5 pl-2 pr-2.5"
                        >
                          <button
                            type="button"
                            onClick={() => toggleAudioPreview(item.url)}
                            title={`Play ${item.name}`}
                            aria-label={`Play audio ${item.name}`}
                            className="shrink-0 text-[var(--odo-accent)] transition-opacity hover:opacity-80"
                          >
                            {previewUrl === item.url && previewPlaying ? (
                              <Pause className="h-3.5 w-3.5" />
                            ) : (
                              <Play className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <span className="truncate text-[11px]">{item.name}</span>
                        </div>
                      )
                    )}
                  </div>
                </div>
                </PopoverContent>
              </Popover>
            </Tooltip>
          </>
        )}

        <DockDivider />

        {/* ── Note settings: folder / tags / word goal ── */}
        <Tooltip>
          <Popover>
            <PopoverTrigger asChild>
              <TooltipTrigger
                type="button"
                aria-label="Note settings: folder, tags and word goal"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-all duration-100 hover:bg-accent hover:text-foreground active:scale-90"
              >
                <Settings2 className="h-4 w-4" />
              </TooltipTrigger>
            </PopoverTrigger>
            <TooltipContent side="top">Note settings</TooltipContent>
          <PopoverContent side="top" align="end" className="w-64 p-3">
            <div className="max-h-80 space-y-4 overflow-y-auto odo-scroll">
              <p className="text-xs font-semibold text-muted-foreground">Odo Notes Settings</p>
              {/* Folder picker */}
              <section aria-label="Move to folder">
                <div className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <FolderOpen className="h-3.5 w-3.5" />
                  Folder
                </div>
                <div className="flex flex-col gap-0.5">
                  <button
                    className={cn(
                      'flex items-center gap-2 w-full px-2 py-1.5 text-sm rounded-md hover:bg-accent text-left',
                      !note.folderId && 'text-muted-foreground'
                    )}
                    onClick={() => onMoveToFolder(null)}
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Remove from folder
                  </button>
                  {folders.map((folder) => (
                    <button
                      key={folder.id}
                      className={cn(
                        'flex items-center gap-2 w-full px-2 py-1.5 text-sm rounded-md hover:bg-accent text-left',
                        note.folderId === folder.id && 'bg-accent'
                      )}
                      onClick={() => onMoveToFolder(folder.id)}
                    >
                      <FolderOpen className="h-3.5 w-3.5 shrink-0" style={{ color: folder.color }} />
                      <span className="truncate">{folder.name}</span>
                    </button>
                  ))}
                </div>
              </section>

              {/* Tags picker */}
              <section aria-label="Tags">
                <div className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <CheckSquare className="h-3.5 w-3.5" />
                  Tags
                </div>
                <div className="flex flex-col gap-0.5">
                  {tags.map((tag) => {
                    const isApplied = note.tags?.some((t) => t.id === tag.id);
                    return (
                      <button
                        key={tag.id}
                        className={cn(
                          'flex items-center gap-2 w-full px-2 py-1.5 text-sm rounded-md hover:bg-accent text-left',
                          isApplied && 'bg-accent'
                        )}
                        onClick={() => onToggleTag(tag.id)}
                      >
                        <div
                          className="h-3 w-3 shrink-0 rounded-full"
                          style={{ backgroundColor: tag.color }}
                        />
                        <span className="truncate">{tag.name}</span>
                        {isApplied && (
                          <Check className="h-3.5 w-3.5 ml-auto text-[var(--odo-accent)]" />
                        )}
                      </button>
                    );
                  })}
                  {tags.length === 0 && (
                    <p className="px-2 py-1 text-xs text-muted-foreground">No tags yet</p>
                  )}
                </div>
              </section>

              {/* Word goal */}
              <section aria-label="Word goal">
                <div className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <Target className="h-3.5 w-3.5" />
                  Word goal
                </div>
                <WordGoalControls wordGoal={wordGoal} setWordGoal={onSetWordGoal} />
              </section>
            </div>
          </PopoverContent>
          </Popover>
        </Tooltip>

        {/* ── Tab switch (primary action) ── */}
        <Tooltip>
          <TooltipTrigger
            type="button"
            onClick={() => setActiveTab((t) => (t === 'style' ? 'insert' : 'style'))}
            aria-label={activeTab === 'style' ? 'Switch to insert tools' : 'Switch to style tools'}
            className="ml-1 flex h-8 w-8 shrink-0 flex-col items-center justify-center gap-[3px] rounded-lg bg-[var(--odo-accent)] text-white shadow-sm transition-transform duration-100 hover:opacity-90 active:scale-90"
          >
            {activeTab === 'style' ? (
              <ChevronsRight className="h-4 w-4" />
            ) : (
              <ChevronsLeft className="h-4 w-4" />
            )}
            <span className="flex items-center gap-1" aria-hidden="true">
              <span
                className={cn(
                  'h-1 w-1 rounded-full transition-colors',
                  activeTab === 'style' ? 'bg-white' : 'bg-white/40'
                )}
              />
              <span
                className={cn(
                  'h-1 w-1 rounded-full transition-colors',
                  activeTab === 'insert' ? 'bg-white' : 'bg-white/40'
                )}
              />
            </span>
          </TooltipTrigger>
          <TooltipContent side="top">
            {activeTab === 'style' ? 'Insert tools' : 'Style tools'}
          </TooltipContent>
        </Tooltip>
      </nav>

      {/* Image lightbox */}
      <Dialog open={!!lightboxSrc} onOpenChange={(open) => !open && setLightboxSrc(null)}>
        <DialogContent className="max-w-3xl p-2" aria-describedby={undefined}>
          <DialogTitle className="sr-only">Image preview</DialogTitle>
          {lightboxSrc && (
            <img src={lightboxSrc} alt="Attachment preview" className="w-full rounded-lg" />
          )}
        </DialogContent>
      </Dialog>

      {/* Shared audio element for chip previews */}
      <audio
        ref={previewAudioRef}
        preload="auto"
        onPlay={() => setPreviewPlaying(true)}
        onPause={() => setPreviewPlaying(false)}
        onEnded={() => setPreviewPlaying(false)}
        onError={() => {
          autoPlayPreviewRef.current = false;
          setPreviewPlaying(false);
        }}
      />
      </div>
    </TooltipProvider>
  );
}

// ── Word goal controls (ported from the old side panel) ────────────────────

function WordGoalControls({
  wordGoal,
  setWordGoal,
}: {
  wordGoal: number | null;
  setWordGoal: (goal: number | null) => void;
}) {
  const [customGoal, setCustomGoal] = useState('');

  const setCustom = () => {
    if (customGoal) {
      setWordGoal(Number(customGoal));
      setCustomGoal('');
    }
  };

  return (
    <div className="flex flex-col gap-2">
      {wordGoal !== null && wordGoal > 0 && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>Target: {wordGoal} words</span>
          <Button
            variant="ghost"
            size="icon"
            className="h-5 w-5"
            onClick={() => setWordGoal(null)}
            aria-label="Clear word goal"
          >
            <X className="h-3 w-3" />
          </Button>
        </div>
      )}
      <div className="flex flex-wrap gap-1.5">
        {WORD_GOAL_PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            onClick={() => setWordGoal(wordGoal === preset ? null : preset)}
            className={cn(
              'rounded-md border px-2.5 py-1 text-xs transition-colors',
              wordGoal === preset
                ? 'border-[var(--odo-accent)]/40 bg-[var(--odo-accent)]/15 text-[var(--odo-accent)]'
                : 'bg-muted text-muted-foreground hover:text-foreground'
            )}
          >
            {preset}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Input
          type="number"
          placeholder="Custom..."
          value={customGoal}
          onChange={(e) => setCustomGoal(e.target.value)}
          className="h-7 text-xs"
          onKeyDown={(e) => {
            if (e.key === 'Enter') setCustom();
          }}
          aria-label="Custom word goal"
        />
        <Button size="sm" className="h-7 text-xs" onClick={setCustom}>
          Set
        </Button>
      </div>
    </div>
  );
}
