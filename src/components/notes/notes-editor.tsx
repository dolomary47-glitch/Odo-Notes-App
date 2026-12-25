
import React, {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
  type ChangeEvent,
} from 'react';
import { motion, AnimatePresence } from 'framer-motion';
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
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  ChevronLeft,
  Star,
  MoreHorizontal,
  Pin,
  Copy,
  Download,
  FileText,
  FileDown,
  Trash2,
  RotateCcw,
  Undo2,
  Redo2,
  Bold,
  Italic,
  Underline,
  Code,
  Heading1,
  Heading2,
  List,
  ListOrdered,
  Quote,
  Link2,
  Image,
  CheckSquare,
  X,
  Clock,
  FilePlus,
  Import,
  FileCode,
  Pencil,
  PenLine,
  Music,
  Image as ImageIcon,
  History,
  ListTree,
  Strikethrough,
  Table,
  Tags,
} from 'lucide-react';
import { useNotesStore, type Note } from '@/store/notes-store';
import { OdoSymbol } from '@/components/odo-symbol';
import StackedEmptyState from '@/components/ui/kokonut-stacked-empty-state';
import { EditorDock } from '@/components/notes/editor-dock';
import { RichEditor, type RichEditorMeta, type ViewMode } from '@/components/notes/rich-editor';
import type { Editor } from '@tiptap/react';
import { BacklinksSection } from '@/components/notes/backlinks-section';
import { VersionHistory } from '@/components/notes/version-history';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { uploadMediaFile, isMediaFile, mediaToMarkdown } from '@/lib/upload';
import {
  dictationTranscribe,
  exportPdf,
  isTauriEnv,
  openExternalUrl,
  saveMarkdownFile,
  setWindowTitle,
  type DictationLanguage,
} from '@/lib/tauri-api';

export interface TocHeading {
  level: number;
  text: string;
  /** 1-based source line — doubles as the DOM id (`h-<line>`) of the rendered heading. */
  line: number;
}

/**
 * Parse markdown headings for the Table of Contents.
 * Skips fenced code blocks; the 1-based line index matches the hast node
 * position react-markdown exposes to the heading renderers, so TOC entries
 * and rendered <h1..h3> ids stay in lockstep.
 */
function extractHeadings(content: string): TocHeading[] {
  const headings: TocHeading[] = [];
  let inFence = false;
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i]);
    if (m) {
      headings.push({
        level: m[1].length,
        text: m[2].replace(/\s*#+\s*$/, ''),
        line: i + 1,
      });
    }
  }
  return headings;
}

// ── Constants ──────────────────────────────────────────────────────────────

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

// ── Helpers ────────────────────────────────────────────────────────────────

function insertMarkdown(
  textarea: HTMLTextAreaElement,
  before: string,
  after: string = '',
  defaultText: string = ''
): void {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const selectedText = textarea.value.substring(start, end) || defaultText;
  const newText = before + selectedText + after;

  textarea.setRangeText(newText, start, end, 'select');
  const newCursorPos = start + before.length + selectedText.length;
  textarea.setSelectionRange(newCursorPos, newCursorPos);
  textarea.focus();

  // Dispatch input event so React picks up the change
  const event = new Event('input', { bubbles: true });
  textarea.dispatchEvent(event);
}

function simpleMarkdownToHtml(markdown: string): string {
  let html = markdown
    // Fenced code blocks (handled first so their contents aren't further processed)
    .replace(/```([a-z]*)\n([\s\S]*?)```/g, (_m, _lang, code) => `<pre><code>${code}</code></pre>`)
    // GFM tables
    .replace(
      /^\|(.+)\|[ \t]*\n\|[ :\-|]+\|[ \t]*\n((?:^\|.*\|[ \t]*\n?)*)/gm,
      (_m, headerRow: string, bodyRows: string) => {
        const cells = (row: string) =>
          row
            .replace(/^\||/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((c) => c.trim());
        const th = cells(headerRow)
          .map((c) => `<th>${c}</th>`)
          .join('');
        const body = bodyRows
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((row) => `<tr>${cells(row).map((c) => `<td>${c}</td>`).join('')}</tr>`)
          .join('');
        return `<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>\n`;
      }
    )
    .replace(/^### (.+)$/gm, '<h3>$1</h3>')
    .replace(/^## (.+)$/gm, '<h2>$1</h2>')
    .replace(/^# (.+)$/gm, '<h1>$1</h1>')
    .replace(/^---+[ \t]*$/gm, '<hr/>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<img alt="$1" src="$2"/>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/^- \[x\] (.+)$/gm, '<p>☑ $1</p>')
    .replace(/^- \[ \] (.+)$/gm, '<p>☐ $1</p>')
    .replace(/^- (.+)$/gm, '<li>$1</li>')
    .replace(/^(\d+)\. (.+)$/gm, '<li>$2</li>')
    .replace(/^> (.+)$/gm, '<blockquote>$1</blockquote>')
    .replace(/\n\n/g, '<br/><br/>')
    .replace(/\n/g, '<br/>');
  return html;
}

// ── Export helpers (native save dialog + print pipeline via tauri-api) ─────

async function exportNoteMarkdown(title: string, content: string): Promise<void> {
  try {
    const markdown = `# ${title}\n\n${content}`;
    if (isTauriEnv()) {
      const saved = await saveMarkdownFile(title || 'note', markdown);
      if (saved) toast.success('Exported as Markdown');
      return;
    }
    const blob = new Blob([markdown], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${title || 'note'}.md`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success('Exported as Markdown');
  } catch {
    toast.error('Failed to export Markdown');
  }
}

async function exportNotePdf(title: string, content: string): Promise<void> {
  try {
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui;max-width:700px;margin:40px auto;padding:0 20px;line-height:1.6}h1,h2,h3{margin-top:1.5em}code{background:#f4f4f4;padding:2px 6px;border-radius:4px}pre{background:#f4f4f4;padding:16px;border-radius:8px;overflow-x:auto}blockquote{border-left:3px solid #ddd;margin-left:0;padding-left:1em;color:#666}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ddd;padding:8px 12px;text-align:left}th{background:#f9f9f9}</style></head><body>${simpleMarkdownToHtml(content)}</body></html>`;
    await exportPdf(title, html);
    toast.success('PDF export opened');
  } catch {
    toast.error('Failed to export PDF');
  }
}

// ── Caret positioning (mirror-div technique, adapted from textarea-caret-position) ──

const CARET_STYLE_PROPERTIES = [
  'boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopStyle', 'borderTopWidth', 'borderRightStyle', 'borderRightWidth',
  'borderBottomStyle', 'borderBottomWidth', 'borderLeftStyle', 'borderLeftWidth',
  'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing',
  'whiteSpace', 'wordSpacing', 'textTransform', 'textIndent', 'direction', 'tabSize',
] as const;

function getCaretCoordinates(
  textarea: HTMLTextAreaElement,
  position: number
): { top: number; left: number; lineHeight: number } {
  const div = document.createElement('div');
  const style = div.style;
  const computed = getComputedStyle(textarea);

  style.whiteSpace = 'pre-wrap';
  style.wordWrap = 'break-word';
  style.position = 'absolute';
  style.visibility = 'hidden';
  style.overflow = 'hidden';
  for (const prop of CARET_STYLE_PROPERTIES) {
    (style as unknown as Record<string, string>)[prop] = computed[prop] as string;
  }

  div.textContent = textarea.value.substring(0, position);
  const span = document.createElement('span');
  span.textContent = textarea.value.substring(position) || '.';
  div.appendChild(span);

  const container = textarea.parentElement;
  if (container) {
    container.appendChild(div);
  } else {
    document.body.appendChild(div);
  }

  const fontSize = parseFloat(computed.fontSize) || 14;
  const lineHeight =
    computed.lineHeight && computed.lineHeight !== 'normal'
      ? parseFloat(computed.lineHeight)
      : fontSize * 1.625;

  const result = {
    top: span.offsetTop - textarea.scrollTop + textarea.offsetTop,
    left: span.offsetLeft - textarea.scrollLeft + textarea.offsetLeft,
    lineHeight,
  };

  div.remove();
  return result;
}

// ── View mode system ─────────────────────────────────────────────────────────────────────

const VIEW_MODE_STORAGE_KEY = 'odo:view-mode';

function isViewMode(value: unknown): value is ViewMode {
  return value === 'rich' || value === 'source';
}

/** Shared typography for the raw Markdown source textarea. */
const SOURCE_TEXTAREA_METRICS =
  'p-4 pb-28 text-[15px] leading-7 [white-space:pre-wrap] break-words [tab-size:4]';

// ── LeftPaneContent ────────────────────────────────────────────────────────

function LeftPaneContent({
  note,
  title,
  content,
  titleInputRef,
  textareaRef,
  isTrash,
  handleTitleChange,
  handleContentChange,
  handleTextareaInput,
  handleToolbarAction,
  handleToggleFavorite,
  handleDelete,
  handleRestore,
  handleEmptyTrash,
  viewMode,
  onSetViewMode,
  showToc,
  setShowToc,
  onOpenHistory,
  linkSearch,
  linkMatches,
  linkHighlight,
  onLinkHighlight,
  linkPopupPos,
  handleLinkSelect,
  handleTextareaKeyDown,
  handleOpenLink,
  openExternalHref,
  handleEditorPasteFiles,
  handleRichStateChange,
  handleRegisterEditor,
  richMeta,
  noteContentLoaded,
  showLinkPopup,
  setShowLinkPopup,
  importMdInputRef,
  imageInputRef,
  audioInputRef,
  triggerImageUpload,
  triggerAudioUpload,
  handleImportMarkdown,
  handleImageUpload,
  handleAudioUpload,
  handleTextareaPaste,
  handleTextareaDrop,
  editorStats,
  wordGoal,
  setWordGoal,
  mobileToolbarAction,
  showDeleteDialog,
  setShowDeleteDialog,
  showEmptyTrashDialog,
  setShowEmptyTrashDialog,
  activeFormat,
  activeTypeTab,
  handleTypeTabClick,
  handleInsertCheckbox,
  isRecording,
  recordingSeconds,
  handleToggleRecording,
  dictationLanguage,
  onDictationLanguageChange,
  handleMoveToFolder,
  handleToggleTag,
  canUndo,
  canRedo,
}: {
  note: Note;
  title: string;
  content: string;
  titleInputRef: React.RefObject<HTMLInputElement | null>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  isTrash: boolean;
  handleTitleChange: (e: ChangeEvent<HTMLInputElement>) => void;
  handleContentChange: (val: string) => void;
  handleTextareaInput: (e: ChangeEvent<HTMLTextAreaElement>) => void;
  handleToolbarAction: (action: string) => void;
  handleToggleFavorite: () => void;
  handleDelete: () => void;
  handleRestore: () => void;
  handleEmptyTrash: () => void;
  viewMode: ViewMode;
  onSetViewMode: (mode: ViewMode) => void;
  showToc: boolean;
  setShowToc: React.Dispatch<React.SetStateAction<boolean>>;
  onOpenHistory: () => void;
  linkSearch: string;
  linkMatches: Note[];
  linkHighlight: number;
  onLinkHighlight: (index: number) => void;
  linkPopupPos: { top: number; left: number };
  handleLinkSelect: (noteTitle: string) => void;
  handleTextareaKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  handleOpenLink: (noteTitle: string) => void;
  openExternalHref: (href: string) => void;
  handleEditorPasteFiles: (files: File[]) => boolean;
  handleRichStateChange: (meta: RichEditorMeta) => void;
  handleRegisterEditor: (editor: Editor | null) => void;
  richMeta: RichEditorMeta;
  noteContentLoaded: boolean;
  showLinkPopup: boolean;
  setShowLinkPopup: (show: boolean) => void;
  importMdInputRef: React.RefObject<HTMLInputElement | null>;
  imageInputRef: React.RefObject<HTMLInputElement | null>;
  audioInputRef: React.RefObject<HTMLInputElement | null>;
  triggerImageUpload: () => void;
  triggerAudioUpload: () => void;
  handleImportMarkdown: (e: ChangeEvent<HTMLInputElement>) => void;
  handleImageUpload: (e: ChangeEvent<HTMLInputElement>) => void;
  handleAudioUpload: (e: ChangeEvent<HTMLInputElement>) => void;
  handleTextareaPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  handleTextareaDrop: (e: React.DragEvent<HTMLElement>) => void;
  editorStats: { words: number; chars: number; lines: number; readTime: string };
  wordGoal: number | null;
  setWordGoal: (goal: number | null) => void;
  mobileToolbarAction: (action: string) => void;
  showDeleteDialog: boolean;
  setShowDeleteDialog: (show: boolean) => void;
  showEmptyTrashDialog: boolean;
  setShowEmptyTrashDialog: (show: boolean) => void;
  activeFormat: string | null;
  activeTypeTab: string;
  handleTypeTabClick: (tab: string) => void;
  handleInsertCheckbox: () => void;
  isRecording: boolean;
  recordingSeconds: number;
  handleToggleRecording: () => void;
  dictationLanguage: DictationLanguage;
  onDictationLanguageChange: (lang: DictationLanguage) => void;
  handleMoveToFolder: (folderId: string | null) => void;
  handleToggleTag: (tagId: string) => void;
  canUndo: boolean;
  canRedo: boolean;
}) {
  // The same pane renders twice (desktop layout + mobile layout) but both
  // share one textareaRef. Track this instance's element locally and keep
  // the shared ref pointed at the VISIBLE instance so caret positioning,
  // formatting actions, and link insertion hit the right textarea.
  const localTaRef = useRef<HTMLTextAreaElement | null>(null);

  const setTextareaRef = (el: HTMLTextAreaElement | null) => {
    const prev = localTaRef.current;
    localTaRef.current = el;
    if (el && el.offsetParent !== null) {
      // Visible instance wins the shared ref (desktop pane on desktop, etc.)
      textareaRef.current = el;
    } else if (!el && prev && textareaRef.current === prev) {
      // Unmount: clear the shared ref ONLY if it points at this instance,
      // so it never keeps a detached node alive after switching to preview.
      textareaRef.current = null;
    }
  };

  useEffect(() => {
    const el = localTaRef.current;
    if (!el) return;
    const syncVisibility = () => {
      if (el.offsetParent === null) {
        // This instance is hidden (e.g. mobile copy on desktop)
        if (textareaRef.current === el) textareaRef.current = null;
      } else {
        textareaRef.current = el;
      }
    };
    syncVisibility();
    window.addEventListener('resize', syncVisibility);
    return () => {
      window.removeEventListener('resize', syncVisibility);
      if (textareaRef.current === el) textareaRef.current = null;
    };
  }, []);

  // Drag & drop media state (drop overlay hint)
  const [isMediaDragOver, setIsMediaDragOver] = useState(false);
  const allTags = useNotesStore((s) => s.tags);
  const dragDepthRef = useRef(0);
  const hasDragFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types ?? []).includes('Files');

  // ── Table of contents (rich view) ──
  const tocHeadings = useMemo(() => extractHeadings(content), [content]);
  const scrollToHeading = useCallback((headingIndex: number) => {
    // Rich view renders headings in document order — match them by index.
    const els = Array.from(
      document.querySelectorAll<HTMLElement>(
        '.odo-rte-content h1, .odo-rte-content h2, .odo-rte-content h3, .odo-rte-content h4, .odo-rte-content h5, .odo-rte-content h6'
      )
    ).filter((n) => n.offsetParent !== null);
    els[headingIndex]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  // ── Raw Markdown source surface ──
  const editorSurface = (
    <div className="relative h-full">
      <textarea
        ref={setTextareaRef}
        value={content}
        onChange={handleTextareaInput}
        onKeyDown={handleTextareaKeyDown}
        onPaste={handleTextareaPaste}
        onBlur={() => setShowLinkPopup(false)}
        className={cn(
          SOURCE_TEXTAREA_METRICS,
          'w-full h-full resize-none border-none outline-none bg-transparent scrollbar-none placeholder:text-muted-foreground/60'
        )}
        placeholder="Markdown source — rich formatting renders in Rich view"
        spellCheck={false}
      />
      {/* Link autocomplete popup — positioned at the caret */}
      <AnimatePresence>
        {showLinkPopup && (
          <div
            role="listbox"
            aria-label="Link note suggestions"
            className="absolute z-50 bg-popover border rounded-lg shadow-lg max-h-52 overflow-y-auto odo-scroll w-64"
            style={{ top: linkPopupPos.top, left: linkPopupPos.left }}
          >
            {linkMatches.map((n, i) => (
              <button
                key={n.id}
                role="option"
                aria-selected={i === linkHighlight}
                className={cn(
                  'flex items-center gap-2 w-full px-3 py-2 text-sm hover:bg-accent text-left',
                  i === linkHighlight && 'bg-accent'
                )}
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleLinkSelect(n.title);
                }}
                onMouseEnter={() => onLinkHighlight(i)}
              >
                <FileText className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                <span className="truncate flex-1">{n.title || 'Untitled'}</span>
                {n.wordCount > 0 && (
                  <span className="text-[10px] text-muted-foreground shrink-0">
                    {n.wordCount}w
                  </span>
                )}
              </button>
            ))}
            {linkMatches.length === 0 && (
              <div className="px-3 py-2 text-xs text-muted-foreground">
                No matching notes — keep typing to create a new link
              </div>
            )}
            <div className="sticky bottom-0 flex gap-3 border-t bg-popover px-3 py-1.5 text-[10px] text-muted-foreground">
              <span>↑↓ navigate</span>
              <span>↵ insert</span>
              <span>esc dismiss</span>
            </div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );

  return (
    <div className="flex flex-col h-full">
      {/* Hidden file inputs */}
      <input
        ref={importMdInputRef}
        type="file"
        accept=".md,.markdown,.txt"
        className="hidden"
        onChange={handleImportMarkdown}
      />
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={handleImageUpload}
      />
      <input
        ref={audioInputRef}
        type="file"
        accept="audio/*"
        multiple
        className="hidden"
        onChange={handleAudioUpload}
      />

      {/* Accent color strip */}
      {note.accentColor && (
        <div className="h-1 w-full rounded-t-2xl" style={{ backgroundColor: note.accentColor }} />
      )}

      {/* Header */}
      <div className="flex items-center gap-2 px-4 py-2 border-b">
        <Button
          variant="ghost"
          size="icon"
          className="md:hidden h-8 w-8"
          onClick={() => useNotesStore.getState().setSelectedNoteId(null)}
        >
          <ChevronLeft className="h-4 w-4" />
        </Button>
        <div className="flex-1 min-w-0">
          <Input
            ref={titleInputRef}
            value={title}
            onChange={handleTitleChange}
            placeholder="Note title..."
            className="font-semibold text-lg border-none shadow-none px-0 h-auto focus-visible:ring-0"
          />
        </div>
        <div
          className="flex items-center gap-0.5 rounded-lg border bg-muted/50 p-0.5"
          role="group"
          aria-label="Editor view mode"
        >
          {([
            { mode: 'rich' as ViewMode, icon: Pencil, label: 'Rich text (WYSIWYG)' },
            { mode: 'source' as ViewMode, icon: FileCode, label: 'Markdown source' },
          ]).map(({ mode, icon: Icon, label }) => (
            <button
              key={mode}
              type="button"
              onClick={() => onSetViewMode(mode)}
              title={label}
              aria-label={label}
              aria-pressed={viewMode === mode}
              className={cn(
                'flex h-7 w-7 items-center justify-center rounded-md transition-colors',
                viewMode === mode
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <Icon className="h-4 w-4" />
            </button>
          ))}
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={handleToggleFavorite}
        >
          <Star
            className={cn(
              'h-4 w-4',
              note.isFavorite && 'fill-yellow-500 text-yellow-500'
            )}
          />
        </Button>
        {!isTrash && (
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={onOpenHistory}
            title="Version history"
            aria-label="Version history"
          >
            <History className="h-4 w-4" />
          </Button>
        )}
        {!isTrash && viewMode === 'rich' && (
          <Button
            variant="ghost"
            size="icon"
            className={cn('h-8 w-8', showToc && 'bg-accent text-accent-foreground')}
            onClick={() => setShowToc((v) => !v)}
            title="Table of contents"
            aria-label="Toggle table of contents"
            aria-pressed={showToc}
          >
            <ListTree className="h-4 w-4" />
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="h-8 w-8">
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onClick={() => {
              useNotesStore.getState().updateNote(note.id, { isPinned: !note.isPinned });
              toast.success(note.isPinned ? 'Unpinned' : 'Pinned');
            }}>
              <Pin className="h-4 w-4 mr-2" />
              {note.isPinned ? 'Unpin' : 'Pin'}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => {
              useNotesStore.getState().duplicateNote(note.id);
              toast.success('Note duplicated');
            }}>
              <Copy className="h-4 w-4 mr-2" />
              Duplicate
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => {
              void exportNoteMarkdown(title, content);
            }}>
              <Download className="h-4 w-4 mr-2" />
              Export .md
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => {
              void exportNotePdf(title, content);
            }}>
              <FileDown className="h-4 w-4 mr-2" />
              Export PDF
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {ACCENT_COLORS.map((color) => (
              <DropdownMenuItem
                key={color.name}
                onClick={() => {
                  useNotesStore.getState().updateNote(note.id, {
                    accentColor: note.accentColor === color.value ? null : color.value,
                  });
                }}
              >
                <div
                  className="h-3.5 w-3.5 rounded-full mr-2"
                  style={{ backgroundColor: color.value }}
                />
                <span className="capitalize">{color.name}</span>
                {note.accentColor === color.value && <CheckSquare className="h-3.5 w-3.5 ml-auto" />}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-red-600"
              onClick={() => {
                if (isTrash) {
                  useNotesStore.getState().deleteNotePermanently(note.id);
                  toast.success('Note permanently deleted');
                } else {
                  setShowDeleteDialog(true);
                }
              }}
            >
              <Trash2 className="h-4 w-4 mr-2" />
              {isTrash ? 'Delete permanently' : 'Move to trash'}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Tag chips — clickable chips for the note's tags (click = filter list) */}
      {!isTrash && (
        <div className="flex flex-wrap items-center gap-1.5 border-b px-4 py-1.5">
          {(note.tags ?? []).map((tag) => (
            <span
              key={tag.id}
              className="group inline-flex items-center gap-1 rounded-full border bg-muted/40 py-0.5 pl-2.5 pr-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <button
                type="button"
                className="inline-flex max-w-36 items-center gap-1.5"
                onClick={() =>
                  useNotesStore.getState().setActiveFilter({ type: 'tag', id: tag.id })
                }
                title={`Show all notes tagged "${tag.name}"`}
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: tag.color }}
                  aria-hidden="true"
                />
                <span className="truncate">{tag.name}</span>
              </button>
              <button
                type="button"
                aria-label={`Remove tag ${tag.name}`}
                className="flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground/60 transition-colors hover:text-foreground"
                onClick={() => useNotesStore.getState().removeTagFromNote(note.id, tag.id)}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          {(note.tags?.length ?? 0) === 0 && (
            <span className="text-xs text-muted-foreground/70">No tags yet</span>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-full border border-dashed px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                title="Add or remove tags"
              >
                <Tags className="h-3 w-3" />
                Tags
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-64 w-52 overflow-y-auto odo-scroll">
              {allTags.length === 0 && (
                <div className="px-3 py-2 text-xs text-muted-foreground">
                  No tags yet — create one from the sidebar
                </div>
              )}
              {allTags.map((tag) => {
                const applied = note.tags?.some((t) => t.id === tag.id) ?? false;
                return (
                  <DropdownMenuItem key={tag.id} onClick={() => handleToggleTag(tag.id)}>
                    <span
                      className="mr-2 h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: tag.color }}
                    />
                    <span className="truncate flex-1">{tag.name}</span>
                    {applied && <CheckSquare className="h-3.5 w-3.5 text-green-500" />}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}

      {/* Content area */}
      <div className="flex flex-1 flex-col relative overflow-hidden">
        {/* Editor surface (textarea / preview) + floating dock */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
        {viewMode === 'rich' ? (
          <div className="h-full flex overflow-hidden relative">
            <div
              className="flex-1 min-w-0 h-full overflow-hidden"
              onDragEnter={(e) => {
                if (hasDragFiles(e)) {
                  dragDepthRef.current += 1;
                  setIsMediaDragOver(true);
                }
              }}
              onDragLeave={() => {
                dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                if (dragDepthRef.current === 0) setIsMediaDragOver(false);
              }}
              onDragOver={(e) => {
                if (hasDragFiles(e)) e.preventDefault();
              }}
            >
              {noteContentLoaded ? (
                <RichEditor
                  key={`rich-${note.id}`}
                  value={content}
                  onChange={handleContentChange}
                  onOpenWikilink={handleOpenLink}
                  onOpenHref={openExternalHref}
                  onPasteFiles={handleEditorPasteFiles}
                  onStateChange={handleRichStateChange}
                  registerEditor={handleRegisterEditor}
                />
              ) : (
                <div className="h-full w-full animate-pulse bg-muted/20" aria-hidden="true" />
              )}
              {/* Drop media hint */}
              {isMediaDragOver && (
                <div className="pointer-events-none absolute inset-1 z-40 flex items-center justify-center rounded-xl border-2 border-dashed border-green-500/60 bg-green-500/5">
                  <span className="flex items-center gap-2 rounded-full border bg-background/95 px-4 py-2 text-sm font-medium text-green-600 shadow-lg dark:text-green-400">
                    <ImageIcon className="h-4 w-4" />
                    Drop images or audio to attach
                  </span>
                </div>
              )}
            </div>

            {/* Table of contents — desktop side panel (rich view) */}
            {showToc && tocHeadings.length > 0 && (
              <aside className="hidden md:flex w-60 shrink-0 flex-col border-l bg-sidebar/30">
                <div className="flex items-center gap-1.5 px-3 py-2 border-b text-xs font-semibold text-muted-foreground">
                  <ListTree className="size-3.5" />
                  Outline
                </div>
                <nav className="flex-1 overflow-y-auto odo-scroll py-1" aria-label="Table of contents">
                  {tocHeadings.map((h, hi) => (
                    <button
                      key={`toc-${h.line}`}
                      onClick={() => scrollToHeading(hi)}
                      className={cn(
                        'block w-full truncate text-left pr-3 text-xs py-1.5 hover:bg-accent transition-colors text-muted-foreground hover:text-foreground',
                        h.level === 1 && 'font-semibold text-foreground',
                        h.level === 2 && 'font-medium'
                      )}
                      style={{ paddingLeft: `${10 + (Math.min(h.level, 4) - 1) * 12}px` }}
                      title={h.text}
                    >
                      {h.text}
                    </button>
                  ))}
                </nav>
              </aside>
            )}

            {/* Table of contents — mobile overlay drawer (preview mode) */}
            <AnimatePresence>
              {showToc && tocHeadings.length > 0 && (
                <motion.aside
                  initial={{ x: '100%' }}
                  animate={{ x: 0 }}
                  exit={{ x: '100%' }}
                  transition={{ type: 'spring', damping: 28, stiffness: 260 }}
                  className="md:hidden absolute inset-y-0 right-0 z-40 w-64 bg-background/95 backdrop-blur border-l shadow-xl flex flex-col"
                >
                  <div className="flex items-center gap-1.5 px-3 py-2 border-b text-xs font-semibold text-muted-foreground">
                    <ListTree className="size-3.5" />
                    Outline
                    <button
                      className="ml-auto text-muted-foreground hover:text-foreground"
                      onClick={() => setShowToc(false)}
                      aria-label="Close outline"
                    >
                      <X className="size-4" />
                    </button>
                  </div>
                  <nav className="flex-1 overflow-y-auto odo-scroll py-1" aria-label="Table of contents">
                    {tocHeadings.map((h, hi) => (
                      <button
                        key={`toc-m-${h.line}`}
                        onClick={() => {
                          scrollToHeading(hi);
                          setShowToc(false);
                        }}
                        className={cn(
                          'block w-full truncate text-left pr-3 text-xs py-2 hover:bg-accent transition-colors text-muted-foreground hover:text-foreground',
                          h.level === 1 && 'font-semibold text-foreground',
                          h.level === 2 && 'font-medium'
                        )}
                        style={{ paddingLeft: `${10 + (Math.min(h.level, 4) - 1) * 12}px` }}
                        title={h.text}
                      >
                        {h.text}
                      </button>
                    ))}
                  </nav>
                </motion.aside>
              )}
            </AnimatePresence>
          </div>
        ) : (
          <div
            className="relative h-full"
            onDragEnter={(e) => {
              if (hasDragFiles(e)) {
                dragDepthRef.current += 1;
                setIsMediaDragOver(true);
              }
            }}
            onDragLeave={() => {
              dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
              if (dragDepthRef.current === 0) setIsMediaDragOver(false);
            }}
            onDragOver={(e) => {
              if (hasDragFiles(e)) e.preventDefault();
            }}
            onDrop={(e) => {
              dragDepthRef.current = 0;
              setIsMediaDragOver(false);
              handleTextareaDrop(e);
            }}
          >
            {editorSurface}
            {/* Drop media hint */}
            {isMediaDragOver && (
              <div className="pointer-events-none absolute inset-1 z-40 flex items-center justify-center rounded-xl border-2 border-dashed border-green-500/60 bg-green-500/5">
                <span className="flex items-center gap-2 rounded-full border bg-background/95 px-4 py-2 text-sm font-medium text-green-600 shadow-lg dark:text-green-400">
                  <ImageIcon className="h-4 w-4" />
                  Drop images or audio to attach
                </span>
              </div>
            )}
          </div>
        )}

        {/* Floating dock toolbar (desktop) — replaces the old side tool panel */}
        {!isTrash && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-30 hidden justify-center px-4 md:flex">
            <div className="pointer-events-auto max-w-full">
              <EditorDock
                key={note.id}
                note={note}
                activeFormat={viewMode === 'rich' ? richMeta.format || null : activeFormat}
                activeTypeTab={activeTypeTab}
                isRecording={isRecording}
                recordingSeconds={recordingSeconds}
                canUndo={viewMode === 'rich' ? richMeta.canUndo : canUndo}
                canRedo={viewMode === 'rich' ? richMeta.canRedo : canRedo}
                wordGoal={wordGoal}
                content={content}
                onToolbarAction={handleToolbarAction}
                onTypeTabClick={handleTypeTabClick}
                onInsertCheckbox={handleInsertCheckbox}
                onTriggerImageUpload={triggerImageUpload}
                onTriggerAudioUpload={triggerAudioUpload}
                onToggleRecording={handleToggleRecording}
                dictationLanguage={dictationLanguage}
                onDictationLanguageChange={onDictationLanguageChange}
                onMoveToFolder={handleMoveToFolder}
                onToggleTag={handleToggleTag}
                onSetWordGoal={setWordGoal}
              />
            </div>
          </div>
        )}
        </div>

        {/* Backlinks — notes that link here via [[Title]] */}
        {!isTrash && <BacklinksSection noteId={note.id} />}

        {/* Mobile inline formatting toolbar */}
        {(
          <div className="md:hidden flex items-center gap-1 px-3 py-2 border-t bg-background overflow-x-auto scrollbar-none">
            {[
              { icon: Undo2, action: 'undo', label: 'Undo' },
              { icon: Redo2, action: 'redo', label: 'Redo' },
              { icon: Bold, action: 'bold', label: 'Bold' },
              { icon: Italic, action: 'italic', label: 'Italic' },
              { icon: Underline, action: 'underline', label: 'Underline' },
              { icon: Strikethrough, action: 'strike', label: 'Strikethrough' },
              { icon: Code, action: 'code', label: 'Code' },
              { icon: Heading1, action: 'h1', label: 'Heading 1' },
              { icon: Heading2, action: 'h2', label: 'Heading 2' },
              { icon: List, action: 'ul', label: 'Bullet list' },
              { icon: ListOrdered, action: 'ol', label: 'Ordered list' },
              { icon: Quote, action: 'quote', label: 'Quote' },
              { icon: Table, action: 'table', label: 'Insert table' },
              { icon: Link2, action: 'link', label: 'Link' },
              { icon: Image, action: 'attach-image', label: 'Insert image' },
              { icon: Music, action: 'attach-audio', label: 'Attach audio' },
            ].map(({ icon: Icon, action, label }) => (
              <button
                key={action}
                type="button"
                onClick={() => mobileToolbarAction(action)}
                title={label}
                className="flex items-center justify-center h-8 w-8 rounded-md bg-muted text-muted-foreground hover:text-foreground shrink-0"
              >
                <Icon className="h-4 w-4" />
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Status bar */}
      <div className="flex items-center gap-2 px-4 py-1.5 border-t text-xs text-muted-foreground tabular-nums">
        <span>{editorStats.words} words</span>
        <span>·</span>
        <span>{editorStats.chars} chars</span>
        <span>·</span>
        <span>{editorStats.lines} lines</span>
        <span>·</span>
        <span>{editorStats.readTime}</span>
        {wordGoal !== null && wordGoal > 0 && (
          <>
            <span className="mx-1">·</span>
            <Progress
              value={Math.min(100, (editorStats.words / wordGoal) * 100)}
              className="h-1.5 w-20"
            />
            <span>{Math.min(100, Math.round((editorStats.words / wordGoal) * 100))}%</span>
          </>
        )}
      </div>

      {/* Trash overlay buttons */}
      {isTrash && (
        <div className="absolute bottom-14 left-0 right-0 flex justify-center gap-3 px-4">
          <Button
            variant="outline"
            onClick={handleRestore}
            className="bg-background"
          >
            <RotateCcw className="h-4 w-4 mr-2" />
            Restore
          </Button>
          <Button
            variant="destructive"
            onClick={() => setShowEmptyTrashDialog(true)}
          >
            <Trash2 className="h-4 w-4 mr-2" />
            Empty Trash
          </Button>
        </div>
      )}

      {/* Delete confirmation */}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Move to trash?</AlertDialogTitle>
            <AlertDialogDescription>
              This note will be moved to the trash. You can restore it later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleDelete} className="bg-red-600 hover:bg-red-700">
              Move to trash
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Empty trash confirmation */}
      <AlertDialog open={showEmptyTrashDialog} onOpenChange={setShowEmptyTrashDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Empty trash?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete all trashed notes. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleEmptyTrash} className="bg-red-600 hover:bg-red-700">
              Empty trash
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ── Main NotesEditor Component ─────────────────────────────────────────────

export function NotesEditor() {
  const {
    notes,
    selectedNoteId,
    focusMode,
    isSaving,
    wordGoal,
    setSelectedNoteId,
    setFocusMode,
    setWordGoal,
    setShowHistory,
    updateNote,
    fetchNotes,
    selectedNote,
    createNote,
    createFromTemplate,
    importMarkdown,
    restoreNote,
    emptyTrash,
    deleteNotePermanently,
    addTagToNote,
    removeTagFromNote,
    openNoteByTitle,
    importMarkdownFiles,
  } = useNotesStore();

  const note = selectedNote();

  // ── Window title (desktop-app style) ──
  // "Meeting Notes — Odo Notes" when a note is open, plain "Odo Notes" otherwise.
  useEffect(() => {
    const nextTitle = note ? `${note.title} — Odo Notes` : 'Odo Notes';
    document.title = nextTitle;
    void setWindowTitle(nextTitle);
  }, [note?.id, note?.title]);

  // ── Local state ──
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [showEmptyTrashDialog, setShowEmptyTrashDialog] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [dictationLanguage, setDictationLanguage] = useState<DictationLanguage>(() => {
    try {
      const saved = window.localStorage.getItem('odo:dictation-language');
      return saved === 'en' || saved === 'fr' || saved === 'auto' ? saved : 'auto';
    } catch {
      return 'auto';
    }
  });
  const [viewMode, setViewMode] = useState<ViewMode>('rich');
  // Rich (WYSIWYG) is the default view; a saved preference is restored on mount.
  // The WYSIWYG surface mounts only after the opened note's content has been
  // synced into local state, so the editor's base document is always correct
  // (and undo never reaches an "empty" base).
  const [loadedNoteId, setLoadedNoteId] = useState<string | null>(null);
  const viewModeHydratedRef = useRef(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      try {
        const saved = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
        if (isViewMode(saved)) setViewMode(saved);
      } catch {
        /* ignore */
      }
      viewModeHydratedRef.current = true;
    });
    return () => cancelAnimationFrame(raf);
  }, []);
  useEffect(() => {
    // Skip the mount-time write so it cannot clobber the saved preference
    // before hydration has read it.
    if (!viewModeHydratedRef.current) return;
    try {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, viewMode);
    } catch {
      /* ignore */
    }
  }, [viewMode]);
  const [activeFormat, setActiveFormat] = useState<string | null>(null);
  const [activeTypeTab, setActiveTypeTab] = useState('content');
  const [linkSearch, setLinkSearch] = useState('');
  const [showLinkPopup, setShowLinkPopup] = useState(false);
  const [linkHighlight, setLinkHighlight] = useState(0);
  const [linkPopupPos, setLinkPopupPos] = useState({ top: 0, left: 0 });
  const [showToc, setShowToc] = useState(false);

  // ── Voice dictation (MediaRecorder → /api/dictation) ──
  // Captures real audio so the exact same pipeline works with local Whisper
  // in the future desktop build — the backend provider is swappable.
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const dictationStreamRef = useRef<MediaStream | null>(null);
  const dictationChunksRef = useRef<Blob[]>([]);
  const dictationCaretRef = useRef({ start: 0, end: 0 });
  const dictationDiscardRef = useRef(false);
  const dictationLanguageRef = useRef<DictationLanguage>(dictationLanguage);
  const contentRef = useRef('');
  const lastPushedContentRef = useRef('');
  const lastPushedTitleRef = useRef('');
  const savePendingRef = useRef(false);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // ── Rich editor bridge (WYSIWYG surface) ──
  const richEditorRef = useRef<Editor | null>(null);
  const [richMeta, setRichMeta] = useState<RichEditorMeta>({
    canUndo: false,
    canRedo: false,
    format: '',
    table: false,
  });
  const handleRegisterEditor = useCallback((ed: Editor | null) => {
    richEditorRef.current = ed;
  }, []);
  const handleRichStateChange = useCallback((meta: RichEditorMeta) => {
    setRichMeta(meta);
  }, []);
  const openExternalHref = useCallback((href: string) => {
    void openExternalUrl(href);
  }, []);

  const handleSetViewMode = useCallback((mode: ViewMode) => {
    setViewMode(mode);
    setTimeout(() => {
      if (mode === 'source') {
        textareaRef.current?.focus();
      } else {
        richEditorRef.current?.commands.focus();
      }
    }, 60);
  }, []);

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const importMdInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);

  // Native multi-select import dialog (Tauri) with the hidden <input> kept as
  // the plain-web fallback.
  const handleImportClick = useCallback(async () => {
    if (isTauriEnv()) {
      const created = await importMarkdownFiles();
      if (created.length > 0) {
        setSelectedNoteId(created[0].id);
        toast.success(
          created.length === 1 ? 'Markdown imported' : `${created.length} notes imported`
        );
      }
      return;
    }
    importMdInputRef.current?.click();
  }, [importMarkdownFiles, setSelectedNoteId]);

  // ── Undo / redo history ──
  // Stack of content snapshots; the top entry always mirrors the CURRENT state.
  const undoStackRef = useRef<{ content: string; sel: number }[]>([]);
  const redoStackRef = useRef<{ content: string; sel: number }[]>([]);
  const lastCommitRef = useRef(0);
  const programmaticEditRef = useRef(false);
  const [historyMeta, setHistoryMeta] = useState({ canUndo: false, canRedo: false });

  // ── Cleanup on unmount ──
  useEffect(() => {
    return () => {
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
      if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
      // Abandon any in-flight dictation — do not transcribe into a dead editor
      dictationDiscardRef.current = true;
      try {
        mediaRecorderRef.current?.stop();
      } catch {
        /* ignore */
      }
      dictationStreamRef.current?.getTracks().forEach((t) => t.stop());
      dictationStreamRef.current = null;
    };
  }, []);

  // ── Sync title/content when note changes ──
  useEffect(() => {
    if (!note) return;
    requestAnimationFrame(() => {
      setTitle(note.title);
      setContent(note.content);
      lastPushedContentRef.current = note.content;
      lastPushedTitleRef.current = note.title;
      setLoadedNoteId(note.id);
      setViewMode((prev) => (!note.content && !note.title) ? 'rich' : prev);
      // Reset the undo/redo history for the freshly opened note
      undoStackRef.current = [{ content: note.content, sel: note.content.length }];
      redoStackRef.current = [];
      lastCommitRef.current = 0;
      setHistoryMeta({ canUndo: false, canRedo: false });
    });
    // Switching notes mid-dictation: drop the recording (never transcribe
    // one note's audio into another note). recorder.stop() → onstop resets
    // the recording state, so no setState needed here.
    if (mediaRecorderRef.current?.state === 'recording') {
      dictationDiscardRef.current = true;
      try {
        mediaRecorderRef.current.stop();
      } catch {
        /* ignore */
      }
      dictationStreamRef.current?.getTracks().forEach((t) => t.stop());
      dictationStreamRef.current = null;
    }
  }, [note?.id]);

  // Keep a ref mirror of content so dictation can insert after async gaps
  useEffect(() => {
    contentRef.current = content;
  }, [content]);

  // ── Version history ──
  // Flushes any pending debounced save first so the snapshot list reflects
  // the latest keystrokes.
  const handleOpenHistory = useCallback(() => {
    if (!note) return;
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
    updateNote(note.id, {
      title,
      content,
      wordCount: content.trim() ? content.trim().split(/\s+/).length : 0,
      charCount: content.length,
    });
    setShowHistory(true);
  }, [note, title, content, updateNote, setShowHistory]);

  // ── Focus mode timer ──
  const [focusElapsed, setFocusElapsed] = useState(0);
  useEffect(() => {
    if (!focusMode) return;
    const interval = setInterval(() => {
      setFocusElapsed((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(interval);
  }, [focusMode]);

  // ── Focus mode keyboard (Esc to exit) ──
  useEffect(() => {
    if (!focusMode) return;
    const handler = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setFocusMode(false);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [focusMode, setFocusMode]);

  // ── Editor stats ──
  const editorStats = useMemo(() => {
    const text = content.trim();
    const words = text ? text.split(/\s+/).length : 0;
    const chars = content.length;
    const lines = content ? content.split('\n').length : 0;
    const readTime = words > 0 ? `${Math.max(1, Math.ceil(words / 200))} min read` : '0 min read';
    return { words, chars, lines, readTime };
  }, [content]);

  // ── Focus timer string ──
  const focusTimerStr = useMemo(() => {
    const m = Math.floor(focusElapsed / 60);
    const s = focusElapsed % 60;
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }, [focusElapsed]);

  // ── Link autocomplete: filtered matches ──
  const linkMatches = useMemo(() => {
    if (!showLinkPopup) return [];
    const q = linkSearch.trim().toLowerCase();
    return notes
      .filter(
        (n) =>
          !n.isTrashed &&
          n.id !== selectedNoteId &&
          n.title.toLowerCase().includes(q)
      )
      .slice(0, 8);
  }, [notes, linkSearch, showLinkPopup, selectedNoteId]);

  // Reset highlight whenever the query or popup state changes is handled
  // at each call site (avoids setState-in-effect cascades)

  // ── Popup position (anchored to the caret, flips above when near the bottom) ──
  const updateLinkPopupPosition = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const coords = getCaretCoordinates(ta, ta.selectionStart);
    const POPUP_H = 208; // max-h-52
    const POPUP_W = 256; // w-64
    const below = coords.top + coords.lineHeight + 4;
    let top = below;
    if (below + POPUP_H > ta.clientHeight) {
      // Not enough room below the caret — open above it
      top = Math.max(0, coords.top - POPUP_H - 4);
    }
    const left = Math.max(0, Math.min(coords.left, ta.clientWidth - POPUP_W));
    setLinkPopupPos({ top: Math.max(0, top), left });
  }, []);

  // ── Save note with debounce ──
  const saveNote = useCallback(
    (newTitle: string, newContent: string) => {
      if (!note) return;
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
      savePendingRef.current = true;
      saveTimeoutRef.current = setTimeout(() => {
        updateNote(note.id, {
          title: newTitle,
          content: newContent,
          wordCount: newContent.trim() ? newContent.trim().split(/\s+/).length : 0,
          charCount: newContent.length,
        })
          .catch(() => undefined)
          .finally(() => {
            savePendingRef.current = false;
          });
      }, 600);
    },
    [note, updateNote]
  );

  // Single funnel for programmatic content updates (marks the write as ours
  // so the external-sync effect below doesn't misread it).
  const updateContentLocal = useCallback(
    (val: string) => {
      lastPushedContentRef.current = val;
      setContent(val);
      saveNote(title, val);
    },
    [title, saveNote]
  );

  // ── Undo / redo history ──

  const commitHistory = useCallback(
    (newContent: string, sel: number, coalesce: boolean) => {
      const stack = undoStackRef.current;
      const now = Date.now();
      if (coalesce && stack.length > 0 && now - lastCommitRef.current < 600) {
        // Typing burst: replace the top snapshot instead of stacking every keystroke
        stack[stack.length - 1] = { content: newContent, sel };
      } else {
        stack.push({ content: newContent, sel });
        if (stack.length > 150) stack.shift();
      }
      lastCommitRef.current = now;
      redoStackRef.current = [];
      setHistoryMeta({ canUndo: stack.length > 1, canRedo: false });
    },
    []
  );

  const applyHistory = useCallback(
    (state: { content: string; sel: number }) => {
      updateContentLocal(state.content);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta && ta.isConnected) {
          ta.focus();
          const pos = Math.min(Math.max(state.sel, 0), ta.value.length);
          ta.setSelectionRange(pos, pos);
        }
      });
    },
    [updateContentLocal]
  );

  const handleUndo = useCallback(() => {
    const stack = undoStackRef.current;
    if (stack.length <= 1) return;
    const current = stack.pop()!;
    redoStackRef.current.push(current);
    applyHistory(stack[stack.length - 1]);
    setHistoryMeta({ canUndo: stack.length > 1, canRedo: true });
  }, [applyHistory]);

  const handleRedo = useCallback(() => {
    const redo = redoStackRef.current;
    if (redo.length === 0) return;
    const state = redo.pop()!;
    undoStackRef.current.push(state);
    applyHistory(state);
    setHistoryMeta({
      canUndo: undoStackRef.current.length > 1,
      canRedo: redo.length > 0,
    });
  }, [applyHistory]);

  // Mirrored into state so toolbar buttons can reflect disabled status
  const canUndo = historyMeta.canUndo;
  const canRedo = historyMeta.canRedo;

  // ── Media upload & insert ──

  const insertMediaFiles = useCallback(
    async (files: File[]) => {
      const mediaFiles = files.filter(isMediaFile);
      if (mediaFiles.length === 0) return;
      const toastId = toast.loading(
        mediaFiles.length === 1 ? 'Uploading file…' : `Uploading ${mediaFiles.length} files…`
      );
      try {
        const uploaded = await Promise.all(mediaFiles.map(uploadMediaFile));
        const ed = richEditorRef.current;
        if (ed && !ed.isDestroyed) {
          // Rich view: insert native img/audio nodes at the caret
          const html = uploaded
            .map((u) =>
              u.mimeType.startsWith('audio/')
                ? `<audio controls src="${u.url}" data-name="${u.name.replace(/"/g, '&quot;')}"></audio>`
                : `<img src="${u.url}" alt="${u.name.replace(/"/g, '&quot;')}">`
            )
            .join('');
          ed.chain().focus().insertContent(html).run();
        } else {
          const md = uploaded.map(mediaToMarkdown).join('\n\n');
          const ta = textareaRef.current;
          if (ta && ta.isConnected) {
          const start = ta.selectionStart;
          const prefix = ta.value && !ta.value.endsWith('\n') ? '\n' : '';
          programmaticEditRef.current = true;
          ta.setRangeText(`${prefix}${md}\n`, start, start, 'end');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          ta.focus();
          } else {
            const newContent = contentRef.current + (contentRef.current ? '\n\n' : '') + md;
            updateContentLocal(newContent);
            commitHistory(newContent, newContent.length, false);
          }
        }
        toast.success('Attached to note', {
          id: toastId,
          description: uploaded.map((u) => u.name).join(', ').slice(0, 90),
        });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Upload failed', { id: toastId });
      }
    },
    [commitHistory, updateContentLocal]
  );

  // Native menu actions (File → Import / Export Markdown)
  useEffect(() => {
    const onMenuImport = () => {
      void handleImportClick();
    };
    const onMenuExport = () => {
      const current = useNotesStore.getState().selectedNote();
      if (!current) return;
      void exportNoteMarkdown(
        titleInputRef.current?.value ?? current.title,
        contentRef.current
      );
    };
    window.addEventListener('odo:menu-import-markdown', onMenuImport);
    window.addEventListener('odo:menu-export-markdown', onMenuExport);
    return () => {
      window.removeEventListener('odo:menu-import-markdown', onMenuImport);
      window.removeEventListener('odo:menu-export-markdown', onMenuExport);
    };
  }, [handleImportClick]);

  // OS-origin drag & drop: App.tsx reads the dropped paths via Rust and
  // re-dispatches media files here so they take the exact same upload path.
  useEffect(() => {
    const onOsDrop = (event: Event) => {
      const files = (event as CustomEvent<{ files: File[] }>).detail?.files ?? [];
      if (files.length === 0) return;
      if (!note) {
        toast.error('Open a note first to attach files');
        return;
      }
      void insertMediaFiles(files);
    };
    window.addEventListener('odo:os-drop-files', onOsDrop);
    return () => window.removeEventListener('odo:os-drop-files', onOsDrop);
  }, [insertMediaFiles, note]);

  // Media files pasted/dropped into the rich WYSIWYG surface
  const handleEditorPasteFiles = useCallback(
    (files: File[]): boolean => {
      const media = files.filter(isMediaFile);
      if (media.length === 0) return false;
      void insertMediaFiles(media);
      return true;
    },
    [insertMediaFiles]
  );

  const handleMediaInputChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = '';
      if (files.length > 0) void insertMediaFiles(files);
    },
    [insertMediaFiles]
  );

  const handleTextareaPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (!files.some(isMediaFile)) return; // let plain-text paste proceed
      e.preventDefault();
      void insertMediaFiles(files);
    },
    [insertMediaFiles]
  );

  const handleTextareaDrop = useCallback(
    (e: React.DragEvent<HTMLElement>) => {
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (!files.some(isMediaFile)) return; // not media — keep native drop
      e.preventDefault();
      void insertMediaFiles(files);
    },
    [insertMediaFiles]
  );

  const triggerImageUpload = useCallback(() => {
    imageInputRef.current?.click();
  }, []);

  const triggerAudioUpload = useCallback(() => {
    audioInputRef.current?.click();
  }, []);

  // ── Handlers ──
  const handleTitleChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const val = e.target.value;
      lastPushedTitleRef.current = val;
      setTitle(val);
      saveNote(val, contentRef.current);
    },
    [saveNote]
  );

  const handleContentChange = useCallback(
    (val: string) => {
      updateContentLocal(val);
    },
    [updateContentLocal]
  );

  // Adopt content/title written outside this component (version restore,
  // trash restore, …) — skip echoes of our own just-saved values and never
  // fight a pending debounced save (the store lags behind while typing).
  useEffect(() => {
    if (!note || savePendingRef.current) return;
    if (note.content !== content && note.content !== lastPushedContentRef.current) {
      const external = note.content;
      lastPushedContentRef.current = external;
      requestAnimationFrame(() => setContent(external));
    }
    if (note.title !== title && note.title !== lastPushedTitleRef.current) {
      const externalTitle = note.title;
      lastPushedTitleRef.current = externalTitle;
      requestAnimationFrame(() => setTitle(externalTitle));
    }
  }, [note, content, title]);

  const handleDelete = useCallback(() => {
    if (!note) return;
    updateNote(note.id, { isTrashed: true }).then(() => {
      setSelectedNoteId(null);
      toast.success('Note moved to trash');
    });
    setShowDeleteDialog(false);
  }, [note, updateNote, setSelectedNoteId]);

  const handleRestore = useCallback(() => {
    if (!note) return;
    restoreNote(note.id).then(() => {
      toast.success('Note restored');
    });
  }, [note, restoreNote]);

  const handleEmptyTrash = useCallback(() => {
    emptyTrash().then(() => {
      toast.success('Trash emptied');
    });
    setShowEmptyTrashDialog(false);
  }, [emptyTrash]);

  const handleToggleFavorite = useCallback(() => {
    if (!note) return;
    updateNote(note.id, { isFavorite: !note.isFavorite });
    toast.success(note.isFavorite ? 'Removed from favorites' : 'Added to favorites');
  }, [note, updateNote]);

  const handleMoveToFolder = useCallback(
    (folderId: string | null) => {
      if (!note) return;
      updateNote(note.id, { folderId });
      toast.success(folderId ? 'Moved to folder' : 'Removed from folder');
    },
    [note, updateNote]
  );

  const handleToggleTag = useCallback(
    (tagId: string) => {
      if (!note) return;
      const isApplied = note.tags?.some((t) => t.id === tagId);
      if (isApplied) {
        removeTagFromNote(note.id, tagId);
      } else {
        addTagToNote(note.id, tagId);
      }
    },
    [note, addTagToNote, removeTagFromNote]
  );

  const handleImportMarkdown = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) {
        importMarkdown(file).then((newNote) => {
          if (newNote) {
            setSelectedNoteId(newNote.id);
            toast.success('Markdown imported');
          }
        });
        e.target.value = '';
      }
    },
    [importMarkdown, setSelectedNoteId]
  );

  const handleToolbarAction = useCallback(
    (action: string) => {
      const ed = richEditorRef.current;
      const richLive = viewMode === 'rich' && ed !== null && !ed.isDestroyed;

      if (action === 'undo') {
        if (richLive && ed) {
          ed.chain().focus().undo().run();
        } else {
          handleUndo();
        }
        return;
      }
      if (action === 'redo') {
        if (richLive && ed) {
          ed.chain().focus().redo().run();
        } else {
          handleRedo();
        }
        return;
      }
      if (action === 'attach-image') {
        triggerImageUpload();
        return;
      }
      if (action === 'attach-audio') {
        triggerAudioUpload();
        return;
      }

      // ── Rich (WYSIWYG) actions ──
      if (richLive && ed) {
        const chain = ed.chain().focus();
        switch (action) {
          case 'bold': chain.toggleBold().run(); break;
          case 'italic': chain.toggleItalic().run(); break;
          case 'underline': chain.toggleUnderline().run(); break;
          case 'strike': chain.toggleStrike().run(); break;
          case 'code': chain.toggleCode().run(); break;
          case 'h1': chain.toggleHeading({ level: 1 }).run(); break;
          case 'h2': chain.toggleHeading({ level: 2 }).run(); break;
          case 'h3': chain.toggleHeading({ level: 3 }).run(); break;
          case 'ul': chain.toggleBulletList().run(); break;
          case 'ol': chain.toggleOrderedList().run(); break;
          case 'quote': chain.toggleBlockquote().run(); break;
          case 'hr': chain.setHorizontalRule().run(); break;
          case 'table': chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(); break;
          case 'link': {
            const url = window.prompt('Link URL', 'https://');
            if (url) {
              const safeUrl = url.replace(/"/g, '&quot;');
              if (ed.state.selection.empty) {
                chain.insertContent(`<a href="${safeUrl}">${safeUrl}</a>`).run();
              } else {
                chain.setLink({ href: url }).run();
              }
            }
            break;
          }
          case 'link-note':
            chain.insertContent('[[').run();
            break;
          default:
            break;
        }
        return;
      }

      // ── Markdown source (textarea) actions ──
      const ta = textareaRef.current;
      if (!ta || !ta.isConnected) return;
      ta.focus();
      setActiveFormat(action);
      setTimeout(() => setActiveFormat(null), 200);

      if (action === 'table') {
        programmaticEditRef.current = true;
        insertTableMarkdown(ta);
        return;
      }

      if (action === 'link-note') {
        const start = ta.selectionStart;
        ta.setRangeText('[[', start, start, 'end');
        setLinkSearch('');
        setShowLinkPopup(true);
        setLinkHighlight(0);
        updateLinkPopupPosition();
        programmaticEditRef.current = true;
        const event = new Event('input', { bubbles: true });
        ta.dispatchEvent(event);
        return;
      }

      programmaticEditRef.current = true;
      insertMarkdown(ta, getMarkdownPrefix(action), getMarkdownSuffix(action), getMarkdownDefault(action));
    },
    [viewMode, handleUndo, handleRedo, triggerImageUpload, triggerAudioUpload, updateLinkPopupPosition]
  );

  const handleTypeTabClick = useCallback((tab: string) => {
    setActiveTypeTab(tab);
    const ed = richEditorRef.current;
    if (viewMode === 'rich' && ed && !ed.isDestroyed) {
      const chain = ed.chain().focus();
      if (tab === 'title') chain.toggleHeading({ level: 1 }).run();
      else if (tab === 'subtitle') chain.toggleHeading({ level: 2 }).run();
      else if (tab === 'small') chain.toggleHeading({ level: 3 }).run();
      else chain.setParagraph().run();
      return;
    }
    const ta = textareaRef.current;
    if (!ta) return;
    ta.focus();
    programmaticEditRef.current = true;
    switch (tab) {
      case 'title':
        insertMarkdown(ta, '# ', '', 'Heading');
        break;
      case 'subtitle':
        insertMarkdown(ta, '## ', '', 'Subtitle');
        break;
      case 'content':
        break;
      case 'small':
        insertMarkdown(ta, '### ', '', 'Small heading');
        break;
    }
  }, [viewMode]);

  const handleTextareaInput = useCallback(
    (e: ChangeEvent<HTMLTextAreaElement>) => {
      const val = e.target.value;
      const programmatic = programmaticEditRef.current;
      programmaticEditRef.current = false;
      commitHistory(val, e.target.selectionStart, !programmatic);
      lastPushedContentRef.current = val;
      setContent(val);
      saveNote(title, val);

      // Detect [[ for link autocomplete — query runs from the LAST unclosed "[["
      const cursorPos = e.target.selectionStart;
      const textBefore = val.slice(0, cursorPos);
      const bracketMatch = textBefore.match(/\[\[([^\[\]]*)$/);
      if (bracketMatch) {
        setLinkSearch(bracketMatch[1]);
        setShowLinkPopup(true);
        setLinkHighlight(0);
        updateLinkPopupPosition();
      } else {
        setShowLinkPopup(false);
        setLinkSearch('');
      }
    },
    [title, saveNote, updateLinkPopupPosition, commitHistory]
  );

  const handleLinkSelect = useCallback(
    (noteTitle: string) => {
      const ta = textareaRef.current;
      if (ta && ta.isConnected) {
        const val = ta.value;
        const cursorPos = ta.selectionStart;
        const textBefore = val.slice(0, cursorPos);
        // Find the [[ start
        const bracketStart = textBefore.lastIndexOf('[[');
        if (bracketStart >= 0) {
          const newContent = val.slice(0, bracketStart) + `[[${noteTitle}]]` + val.slice(cursorPos);
          ta.value = newContent;
          const newPos = bracketStart + noteTitle.length + 4;
          ta.setSelectionRange(newPos, newPos);
          ta.focus();
          updateContentLocal(newContent);
          commitHistory(newContent, newPos, false);
        }
      }
      setShowLinkPopup(false);
      setLinkSearch('');
      setLinkHighlight(0);
    },
    [commitHistory, updateContentLocal]
  );

  const handleTextareaKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Custom undo/redo (the native stack breaks after programmatic edits)
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (!showLinkPopup) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const count = Math.max(1, linkMatches.length);
        setLinkHighlight((i) => (i + 1) % count);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const count = Math.max(1, linkMatches.length);
        setLinkHighlight((i) => (i - 1 + count) % count);
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        const selected = linkMatches[linkHighlight] ?? linkMatches[0];
        if (selected) {
          e.preventDefault();
          handleLinkSelect(selected.title);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setShowLinkPopup(false);
        setLinkSearch('');
        setLinkHighlight(0);
      }
    },
    [showLinkPopup, linkMatches, linkHighlight, handleLinkSelect, handleUndo, handleRedo]
  );

  // ── Open a [[wiki link]] target (create the note if it doesn't exist) ──
  const handleOpenLink = useCallback(
    (noteTitle: string) => {
      openNoteByTitle(noteTitle).then((opened) => {
        if (opened) {
          toast.success(
            opened.id === selectedNoteId
              ? `Already viewing "${opened.title}"`
              : `Opened "${opened.title}"`
          );
        }
      });
    },
    [openNoteByTitle, selectedNoteId]
  );

  // ── Voice dictation: transcribe the captured audio and insert at the caret ──
  const transcribeAndInsert = useCallback(
    async (blob: Blob) => {
      if (dictationDiscardRef.current) return;
      if (blob.size === 0) {
        toast.error('No audio was recorded — check your microphone', { id: 'dictation' });
        return;
      }
      toast.loading('Transcribing…', { id: 'dictation', duration: Infinity });
      try {
        const ext = blob.type.includes('mp4')
          ? 'm4a'
          : blob.type.includes('ogg')
            ? 'ogg'
            : 'webm';
        const data = await dictationTranscribe(blob, ext, dictationLanguageRef.current);
        if (!data?.text) {
          toast.error('Transcription failed', { id: 'dictation' });
          return;
        }
        if (dictationDiscardRef.current) return; // note switched while we waited

        const text = data.text;
        const ed = richEditorRef.current;
        const el = textareaRef.current;
        if (ed && !ed.isDestroyed) {
          // Rich view: insert at the current caret position
          ed.chain().focus().insertContent(text).run();
        } else if (el && el.isConnected) {
          // Insert at the caret captured when recording started
          const { start, end } = dictationCaretRef.current;
          const before = el.value.slice(0, start);
          const after = el.value.slice(end);
          const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
          const insertion = (needsLeadingSpace ? ' ' : '') + text;
          const newContent = before + insertion + after;
          const caret = (before + insertion).length;
          el.value = newContent;
          el.setSelectionRange(caret, caret);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.focus();
        } else if (note) {
          // No live editing surface — append to the live content
          const base = contentRef.current;
          const needsLeadingSpace = base.length > 0 && !/\s$/.test(base);
          const newContent = base + (needsLeadingSpace ? ' ' : '') + text;
          updateContentLocal(newContent);
          commitHistory(newContent, newContent.length, false);
        }
        const detectedTag =
          dictationLanguageRef.current === 'auto' &&
          data.language &&
          data.language !== 'auto'
            ? ` · ${data.language.toUpperCase()}`
            : '';
        toast.success(
          `Dictated ${text.trim().split(/\s+/).length} words${detectedTag}`,
          { id: 'dictation' }
        );
      } catch (err) {
        const detail =
          typeof err === 'string' ? err : err instanceof Error ? err.message : '';
        toast.error(
          detail ? `Transcription failed: ${detail}` : 'Transcription failed',
          { id: 'dictation' }
        );
      }
    },
    [note, commitHistory, updateContentLocal]
  );

  const stopDictationTracks = useCallback(() => {
    dictationStreamRef.current?.getTracks().forEach((t) => t.stop());
    dictationStreamRef.current = null;
  }, []);

  const handleDictationLanguageChange = useCallback((lang: DictationLanguage) => {
    dictationLanguageRef.current = lang;
    setDictationLanguage(lang);
    try {
      window.localStorage.setItem('odo:dictation-language', lang);
    } catch {
      /* storage unavailable */
    }
  }, []);

  const handleToggleRecording = useCallback(() => {
    if (isRecording) {
      // Stop — onstop assembles the blob and kicks off transcription
      try {
        mediaRecorderRef.current?.stop();
      } catch {
        stopDictationTracks();
        setIsRecording(false);
      }
      return;
    }

    const startDictation = async () => {
      if (
        !navigator.mediaDevices?.getUserMedia ||
        typeof MediaRecorder === 'undefined'
      ) {
        toast.error('Audio recording is not supported in this browser');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        dictationDiscardRef.current = false;
        dictationStreamRef.current = stream;
        dictationChunksRef.current = [];

        const mime = MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : MediaRecorder.isTypeSupported('audio/mp4')
            ? 'audio/mp4'
            : '';
        const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);

        recorder.ondataavailable = (e: BlobEvent) => {
          if (e.data.size > 0) dictationChunksRef.current.push(e.data);
        };
        recorder.onstop = () => {
          if (recordingTimerRef.current) {
            clearInterval(recordingTimerRef.current);
            recordingTimerRef.current = null;
          }
          stopDictationTracks();
          const blob = new Blob(dictationChunksRef.current, {
            type: recorder.mimeType || 'audio/webm',
          });
          dictationChunksRef.current = [];
          mediaRecorderRef.current = null;
          setIsRecording(false);
          setRecordingSeconds(0);
          if (blob.size > 0 && !dictationDiscardRef.current) {
            transcribeAndInsert(blob);
          }
        };
        recorder.onerror = () => {
          if (recordingTimerRef.current) {
            clearInterval(recordingTimerRef.current);
            recordingTimerRef.current = null;
          }
          stopDictationTracks();
          mediaRecorderRef.current = null;
          setIsRecording(false);
          toast.error('Recording error');
        };

        mediaRecorderRef.current = recorder;

        // Capture the caret for the later insertion
        const ta = textareaRef.current;
        if (ta && ta.isConnected) {
          dictationCaretRef.current = {
            start: ta.selectionStart ?? ta.value.length,
            end: ta.selectionEnd ?? ta.value.length,
          };
        } else {
          dictationCaretRef.current = {
            start: contentRef.current.length,
            end: contentRef.current.length,
          };
        }

        recorder.start();
        setIsRecording(true);
        setRecordingSeconds(0);
        recordingTimerRef.current = setInterval(() => {
          setRecordingSeconds((s) => s + 1);
        }, 1000);
        toast.success('Recording — speak, then press Stop');
      } catch (err) {
        stopDictationTracks();
        mediaRecorderRef.current = null;
        const denied = err instanceof Error && err.name === 'NotAllowedError';
        toast.error(denied ? 'Microphone permission denied' : 'Could not start recording');
      }
    };
    startDictation();
  }, [isRecording, stopDictationTracks, transcribeAndInsert]);

  const handleInsertCheckbox = useCallback(() => {
    const ed = richEditorRef.current;
    if (viewMode === 'rich' && ed && !ed.isDestroyed) {
      ed.chain().focus().toggleTaskList().run();
      return;
    }
    const ta = textareaRef.current;
    if (!ta) return;
    ta.focus();
    insertMarkdown(ta, '- [ ] ', '', 'Task');
  }, [viewMode]);

  const mobileToolbarAction = useCallback(
    (action: string) => {
      handleToolbarAction(action);
    },
    [handleToolbarAction]
  );

  if (!note) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8">
        <StackedEmptyState
          icon={PenLine}
          title="No note selected"
          description="Select a note from the list or create a new one."
          actions={
            <>
              <Button
                onClick={() => {
                  createNote().then((n) => {
                    if (n) {
                      setSelectedNoteId(n.id);
                      toast.success('New note created');
                    }
                  });
                }}
                className="gap-2"
              >
                <FilePlus className="h-4 w-4" />
                New Note
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  void handleImportClick();
                }}
                className="gap-2"
              >
                <Import className="h-4 w-4" />
                Import
              </Button>
            </>
          }
        />
        <input
          ref={importMdInputRef}
          type="file"
          accept=".md,.markdown,.txt"
          className="hidden"
          onChange={handleImportMarkdown}
        />
      </div>
    );
  }

  const isTrash = note.isTrashed;

  // ── Focus mode ──
  if (focusMode) {
    return (
      <div className="flex-1 flex flex-col relative">
        {/* Floating top bar */}
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-10 flex items-center gap-3 bg-background/80 backdrop-blur-sm border rounded-full px-4 py-1.5 shadow-sm">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 text-xs rounded-full"
            onClick={() => setFocusMode(false)}
          >
            <X className="h-3.5 w-3.5" />
            Exit
          </Button>
          <span className="text-xs text-muted-foreground">
            {editorStats.words} words
          </span>
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <Clock className="h-3 w-3" />
            {focusTimerStr}
          </div>
        </div>

        {/* Full-width content — WYSIWYG surface, same as the main editor */}
        <div className="flex-1 mx-auto w-full max-w-3xl p-8 pt-20 flex flex-col min-h-0">
          {note.accentColor && (
            <div className="h-1 w-full rounded-t-2xl mb-4 shrink-0" style={{ backgroundColor: note.accentColor }} />
          )}
          <input
            ref={titleInputRef}
            value={title}
            onChange={handleTitleChange}
            placeholder="Note title..."
            className="w-full font-bold text-3xl border-none outline-none bg-transparent mb-4 shrink-0"
          />
          {loadedNoteId === note.id ? (
            <div className="flex-1 min-h-0">
              <RichEditor
                key={`rich-focus-${note.id}`}
                value={content}
                onChange={handleContentChange}
                onOpenWikilink={handleOpenLink}
                onOpenHref={openExternalHref}
                onPasteFiles={handleEditorPasteFiles}
                onStateChange={handleRichStateChange}
                registerEditor={handleRegisterEditor}
              />
            </div>
          ) : (
            <div className="flex-1 min-h-0 animate-pulse bg-muted/20" aria-hidden="true" />
          )}
        </div>
      </div>
    );
  }

  // ── Normal mode ──
  // Single full-width pane (the old resizable editor/tool split was replaced
  // by the floating dock toolbar inside the note).
  return (
    <div className="flex-1 flex flex-col relative overflow-hidden">
      <div className="flex-1 overflow-hidden rounded-2xl shadow bg-white dark:bg-background mx-1 mb-1">
        <LeftPaneContent
          note={note}
          title={title}
          content={content}
          titleInputRef={titleInputRef}
          textareaRef={textareaRef}
          isTrash={isTrash}
          handleTitleChange={handleTitleChange}
          handleContentChange={handleContentChange}
          handleTextareaInput={handleTextareaInput}
          handleToolbarAction={handleToolbarAction}
          handleToggleFavorite={handleToggleFavorite}
          handleDelete={handleDelete}
          handleRestore={handleRestore}
          handleEmptyTrash={handleEmptyTrash}
          viewMode={viewMode}
          onSetViewMode={handleSetViewMode}
          linkSearch={linkSearch}
          linkMatches={linkMatches}
          linkHighlight={linkHighlight}
          onLinkHighlight={setLinkHighlight}
          linkPopupPos={linkPopupPos}
          handleLinkSelect={handleLinkSelect}
          handleTextareaKeyDown={handleTextareaKeyDown}
          handleOpenLink={handleOpenLink}
          openExternalHref={openExternalHref}
          handleEditorPasteFiles={handleEditorPasteFiles}
          handleRichStateChange={handleRichStateChange}
          handleRegisterEditor={handleRegisterEditor}
          richMeta={richMeta}
          noteContentLoaded={loadedNoteId === note.id}
          showLinkPopup={showLinkPopup}
          setShowLinkPopup={setShowLinkPopup}
          importMdInputRef={importMdInputRef}
          imageInputRef={imageInputRef}
          audioInputRef={audioInputRef}
          triggerImageUpload={triggerImageUpload}
          triggerAudioUpload={triggerAudioUpload}
          handleImportMarkdown={handleImportMarkdown}
          handleImageUpload={handleMediaInputChange}
          handleAudioUpload={handleMediaInputChange}
          handleTextareaPaste={handleTextareaPaste}
          handleTextareaDrop={handleTextareaDrop}
          editorStats={editorStats}
          wordGoal={wordGoal}
          setWordGoal={setWordGoal}
          mobileToolbarAction={mobileToolbarAction}
          showDeleteDialog={showDeleteDialog}
          setShowDeleteDialog={setShowDeleteDialog}
          showEmptyTrashDialog={showEmptyTrashDialog}
          setShowEmptyTrashDialog={setShowEmptyTrashDialog}
          showToc={showToc}
          setShowToc={setShowToc}
          onOpenHistory={handleOpenHistory}
          activeFormat={activeFormat}
          activeTypeTab={activeTypeTab}
          handleTypeTabClick={handleTypeTabClick}
          handleInsertCheckbox={handleInsertCheckbox}
          isRecording={isRecording}
          recordingSeconds={recordingSeconds}
          handleToggleRecording={handleToggleRecording}
          dictationLanguage={dictationLanguage}
          onDictationLanguageChange={handleDictationLanguageChange}
          handleMoveToFolder={handleMoveToFolder}
          handleToggleTag={handleToggleTag}
          canUndo={canUndo}
          canRedo={canRedo}
        />
      </div>
      {/* Version history dialog */}
      <VersionHistory />
    </div>
  );
}

// ── Markdown helpers ───────────────────────────────────────────────────────

function insertTableMarkdown(ta: HTMLTextAreaElement): void {
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const before = ta.value.slice(0, start);
  // Start the table on its own line
  const lead =
    before.length === 0 || before.endsWith('\n\n')
      ? ''
      : before.endsWith('\n')
        ? '\n'
        : '\n\n';
  const template =
    '| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n| Row 1 |  |  |\n| Row 2 |  |  |\n';
  ta.setRangeText(lead + template, start, end, 'end');
  // Place the caret inside the first body cell
  const cellOffset = template.indexOf('| Row 1 |') + '| Row 1 |'.length + 1;
  const caret = start + lead.length + cellOffset;
  ta.setSelectionRange(caret, caret);
  ta.focus();
  // Dispatch input event so React picks up the change
  const event = new Event('input', { bubbles: true });
  ta.dispatchEvent(event);
}

function getMarkdownPrefix(action: string): string {
  switch (action) {
    case 'bold': return '**';
    case 'italic': return '*';
    case 'underline': return '<u>';
    case 'strike': return '~~';
    case 'code': return '`';
    case 'h1': return '# ';
    case 'h2': return '## ';
    case 'h3': return '### ';
    case 'ul': return '- ';
    case 'ol': return '1. ';
    case 'quote': return '> ';
    case 'link': return '[';
    case 'hr': return '\n---\n';
    default: return '';
  }
}

function getMarkdownSuffix(action: string): string {
  switch (action) {
    case 'bold': return '**';
    case 'italic': return '*';
    case 'underline': return '</u>';
    case 'strike': return '~~';
    case 'code': return '`';
    case 'link': return '](url)';
    default: return '';
  }
}

function getMarkdownDefault(action: string): string {
  switch (action) {
    case 'bold': return 'bold text';
    case 'italic': return 'italic text';
    case 'underline': return 'underlined text';
    case 'strike': return 'strikethrough';
    case 'code': return 'code';
    case 'h1': return 'Heading';
    case 'h2': return 'Subtitle';
    case 'h3': return 'Section';
    case 'ul': return 'List item';
    case 'ol': return 'List item';
    case 'quote': return 'Quote';
    case 'link': return 'link text';
    default: return '';
  }
}
