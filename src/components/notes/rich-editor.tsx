
/**
 * Rich WYSIWYG editor — the "what you see is what you get" surface for notes.
 *
 * Markdown stays the source of truth: the note content is loaded into the
 * editor as markdown and serialized back to markdown on every change, so
 * [[wikilinks]], tables, task lists, images and audio round-trip cleanly.
 *
 * - `# Title` renders (and stays editable) as a real heading while you type
 * - GFM tables render as real tables with a contextual table toolbar
 *   (add/remove rows & columns, toggle header, delete table)
 * - Task-list checkboxes are clickable in place
 * - [[Note title]] becomes a clickable wikilink chip (also while typing,
 *   via the `]]` input rule)
 * - `![audio: name](url)` renders an inline audio player
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type Editor } from '@tiptap/react';
import { InputRule, Mark, Node, mergeAttributes, type NodeViewProps } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import ImageExt from '@tiptap/extension-image';
import Underline from '@tiptap/extension-underline';
import Highlight from '@tiptap/extension-highlight';
import Placeholder from '@tiptap/extension-placeholder';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableHeader from '@tiptap/extension-table-header';
import TableCell from '@tiptap/extension-table-cell';
import { Markdown } from 'tiptap-markdown';
import { Pause, Play, Repeat } from 'lucide-react';
import { Table as TableIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { resolveMediaUrl } from '@/lib/tauri-api';
import { useAudioSource } from '@/hooks/use-media-audio';

/**
 * Image extension with platform-aware `odo-media://` resolution in the
 * rendered DOM only — the ProseMirror `src` attr keeps the canonical
 * markdown URL, so serialization round-trips unchanged.
 */
const Image = ImageExt.extend({
  renderHTML({ HTMLAttributes }) {
    const attrs = { ...HTMLAttributes };
    if (typeof attrs.src === 'string') attrs.src = resolveMediaUrl(attrs.src);
    return ['img', mergeAttributes(this.options.HTMLAttributes, attrs)];
  },
});

// ── View mode shared with the notes editor shell ───────────────────────────

export type ViewMode = 'rich' | 'source';

export interface RichEditorMeta {
  canUndo: boolean;
  canRedo: boolean;
  /** First active inline format among bold/italic/underline/strike/code */
  format: string;
  table: boolean;
}

// ── Markdown ⇄ editor content transforms ───────────────────────────────────
// `[[wikilinks]]` and `![audio: …](…)` are not standard markdown syntax, so
// they are converted to inert HTML (<a data-wikilink> / <audio>) before the
// editor parses the content, and converted back after serialization. The
// transform skips fenced code blocks and inline code spans.

const AUDIO_EXT_RE = /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|webm)(\?[^\s)]*)?$/i;
const MD_IMAGE_RE = /!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
const WIKILINK_MD_RE = /\[\[([^\[\]\n]+)\]\]/g;

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function decodeHtmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Transform one markdown line outside of inline-code spans. */
function transformEditorLine(line: string): string {
  const parts = line.split('`');
  // Even indices are outside inline code, odd indices are code spans.
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]
      .replace(WIKILINK_MD_RE, (m, title: string) => {
        const t = title.trim();
        if (!t) return m;
        const safeTitle = t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return `<a data-wikilink="${escapeHtmlAttr(t)}">${safeTitle}</a>`;
      })
      .replace(MD_IMAGE_RE, (m, alt: string, url: string) => {
        // Audio either carries the app's own `audio:` alt prefix (as emitted
        // by mediaToMarkdown — DB media URLs have no file extension) or an
        // audio file extension in the URL.
        const isAudioAlt = /^audio\b:?/i.test(alt.trim());
        if (!isAudioAlt && !AUDIO_EXT_RE.test(url)) return m;
        const name = (alt || '').replace(/^audio:?\s*/i, '').trim() || 'Audio';
        return `<audio controls src="${escapeHtmlAttr(url)}" data-name="${escapeHtmlAttr(name)}"></audio>`;
      });
  }
  return parts.join('`');
}

export function markdownToEditorMarkdown(markdown: string): string {
  const lines = markdown.split('\n');
  let inFence = false;
  return lines
    .map((line) => {
      if (/^\s*(```+|~~~+)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      return transformEditorLine(line);
    })
    .join('\n');
}

type MarkdownStorage = { getMarkdown?: () => string };

function serializeEditorToMarkdown(editor: Editor): string {
  const storage = editor.storage as unknown as Record<string, MarkdownStorage | undefined>;
  let md = storage.markdown?.getMarkdown?.() ?? '';
  // <a data-wikilink="Title">…</a> → [[Title]]
  md = md.replace(
    /<a[^>]*data-wikilink=["']([^"']*)["'][^>]*>[\s\S]*?<\/a>/g,
    (_m, title: string) => `[[${decodeHtmlAttr(title)}]]`
  );
  // <audio … src="…" data-name="…"> → ![audio: name](src)
  md = md.replace(/<audio([^>]*)>(?:\s*<\/audio>)?/g, (_m, attrs: string) => {
    const src = decodeHtmlAttr(/src=["']([^"']+)["']/.exec(attrs)?.[1] ?? '');
    if (!src) return '';
    const name = decodeHtmlAttr(/data-name=["']([^"']*)["']/.exec(attrs)?.[1] ?? '') || 'Audio';
    return `![audio: ${name}](${src})`;
  });
  return md;
}

// ── Custom schema pieces ───────────────────────────────────────────────────

/** [[Note title]] wikilink — rendered as a green chip, clickable to navigate. */
const Wikilink = Mark.create({
  name: 'wikilink',
  inclusive: false,
  addAttributes() {
    return {
      title: { default: '' },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'a[data-wikilink]',
        getAttrs: (el) => ({ title: el.getAttribute('data-wikilink') || '' }),
      },
    ];
  },
  renderHTML({ mark }) {
    const title = (mark.attrs.title as string | undefined) ?? '';
    return ['a', { 'data-wikilink': title, class: 'odo-wikilink', title }, 0];
  },
  addInputRules() {
    return [
      new InputRule({
        // Converting "…[[Title]]" as soon as the closing brackets are typed
        find: /\[\[([^\[\]\n]+)\]\]$/,
        handler: ({ state, range, match }) => {
          const title = (match[1] ?? '').trim();
          if (!title) return;
          const mark = state.schema.marks.wikilink.create({ title });
          state.tr.replaceWith(range.from, range.to, state.schema.text(title, [mark]));
        },
      }),
    ];
  },
});

/** Inline audio block for ![audio: name](url) attachments. */
const AudioBlock = Node.create({
  name: 'audioBlock',
  group: 'block',
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      src: { default: null },
      name: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-name'),
        renderHTML: (attributes) => (attributes.name ? { 'data-name': attributes.name } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'audio[src]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['audio', mergeAttributes({ controls: true, preload: 'metadata' }, HTMLAttributes)];
  },
  addNodeView() {
    return ReactNodeViewRenderer(WaveformAudioCard, {
      // Buttons/slider inside the card handle their own events — do not let
      // ProseMirror hijack them into node selection or drag. Clicking the
      // card body still selects the node (ring + delete via keyboard).
      stopEvent: ({ event }) => {
        const target = event.target as HTMLElement | null;
        if (!target) return false;
        const interactive = target.closest('input, button, [role="slider"]');
        return Boolean(interactive) && ['mousedown', 'touchstart', 'keydown'].includes(event.type);
      },
    });
  },
});

// ── Waveform audio card (NodeView for the AudioBlock node) ─────────────
// A compact inline player: play/pause, a deterministic waveform generated
// from the file name (stable across re-renders, unique per clip) that you
// can click or drag to seek, plus playback-speed cycling and a loop toggle.

function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** FNV-1a hash — stable seed derived from the file name. */
function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Mulberry32 PRNG — tiny, fast, deterministic. */
function mulberry32(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WAVE_BARS = 44;
const PLAYBACK_RATES = [1, 1.25, 1.5, 2, 0.75] as const;

/**
 * Deterministic pseudo-waveform shaped like real audio: quieter intro/outro,
 * lively middle. Same file name → same waveform, no two names look alike.
 */
function buildWaveform(name: string): number[] {
  const rand = mulberry32(hashSeed(name));
  return Array.from({ length: WAVE_BARS }, (_, i) => {
    const envelope = 0.35 + 0.65 * Math.sin((i / (WAVE_BARS - 1)) * Math.PI);
    return Math.max(0.14, Math.min(1, (0.15 + rand() * 0.85) * envelope));
  });
}

function WaveformAudioCard({ node, selected }: NodeViewProps) {
  const rawSrc = (node.attrs.src as string | null) ?? '';
  const {
    src,
    loading: sourceLoading,
    error: sourceError,
  } = useAudioSource(rawSrc);
  const name = ((node.attrs.name as string | null) || 'Audio').trim() || 'Audio';

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const waveRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [loop, setLoop] = useState(false);
  const [rateIndex, setRateIndex] = useState(0);
  const [playbackError, setPlaybackError] = useState(false);

  // Each clip gets its own stable pseudo-waveform, seeded from the file name.
  const bars = useMemo(() => buildWaveform(name), [name]);
  const rate = PLAYBACK_RATES[rateIndex];
  const progress = duration > 0 ? Math.min(1, currentTime / duration) : 0;
  const activeBar = Math.round(progress * (WAVE_BARS - 1));
  const loadError = sourceError || (playbackError ? 'Unable to play audio' : null);
  const unavailable = Boolean(loadError);
  const playDisabled = sourceLoading || unavailable || !src;

  // Reset transport state when the resolved clip changes.
  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setPlaybackError(false);
  }, [src]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = rate;
  }, [rate, src]);

  // WebKitGTK reports `duration === 0` at `loadedmetadata` for some larger
  // MP3s and fills it in later, so keep syncing from durationchange/playback.
  const syncDuration = useCallback((audio: HTMLAudioElement) => {
    const d = audio.duration;
    if (Number.isFinite(d) && d > 0) setDuration(d);
  }, []);

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !src) return;
    if (audio.paused) {
      void audio.play().catch(() => {
        setPlaying(false);
        setPlaybackError(true);
      });
    } else {
      audio.pause();
    }
  }, [src]);

  const cycleRate = useCallback(() => {
    const next = (rateIndex + 1) % PLAYBACK_RATES.length;
    setRateIndex(next);
    if (audioRef.current) audioRef.current.playbackRate = PLAYBACK_RATES[next];
  }, [rateIndex]);

  const seekToRatio = useCallback((ratio: number) => {
    const audio = audioRef.current;
    if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const clamped = Math.min(1, Math.max(0, ratio));
    audio.currentTime = clamped * audio.duration;
    setCurrentTime(audio.currentTime);
  }, []);

  const seekFromClientX = useCallback(
    (clientX: number) => {
      const rect = waveRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0) return;
      seekToRatio((clientX - rect.left) / rect.width);
    },
    [seekToRatio]
  );

  return (
    <NodeViewWrapper as="div" className="my-4 flex justify-center">
      <div
        className={cn(
          'flex w-full max-w-md select-none items-center gap-3 rounded-2xl border bg-card/70 p-3 shadow-sm transition-shadow',
          selected && 'ring-2 ring-[var(--odo-accent)]/60 ring-offset-2 ring-offset-background'
        )}
      >
        {/* Play / pause */}
        <button
          type="button"
          onClick={togglePlay}
          disabled={playDisabled}
          title={
            sourceLoading
              ? 'Loading audio…'
              : unavailable
                ? 'Audio unavailable'
                : playing
                  ? 'Pause'
                  : 'Play'
          }
          aria-label={
            sourceLoading
              ? `Loading ${name}`
              : unavailable
                ? `${name} unavailable`
                : playing
                  ? `Pause ${name}`
                  : `Play ${name}`
          }
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--odo-accent)] text-white shadow-sm transition-transform hover:opacity-90 active:scale-90 disabled:cursor-default disabled:opacity-60 disabled:active:scale-100"
        >
          {playing ? (
            <Pause className="h-4 w-4 fill-current" />
          ) : (
            <Play className="ml-0.5 h-4 w-4 fill-current" />
          )}
        </button>

        {/* Name, time and waveform seek bar */}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <p className="truncate text-sm font-semibold leading-tight">{name}</p>
            <span className="ml-auto shrink-0 text-[11px] tabular-nums text-muted-foreground">
              {sourceLoading
                ? 'Loading…'
                : unavailable
                  ? 'Unavailable'
                  : duration > 0
                    ? `${formatAudioTime(currentTime)} / ${formatAudioTime(duration)}`
                    : 'Audio clip'}
            </span>
          </div>
          <div
            ref={waveRef}
            role="slider"
            tabIndex={0}
            aria-label={`Seek ${name}`}
            aria-valuemin={0}
            aria-valuemax={duration > 0 ? Math.round(duration) : 0}
            aria-valuenow={Math.round(currentTime)}
            onPointerDown={(e) => {
              draggingRef.current = true;
              e.currentTarget.setPointerCapture(e.pointerId);
              seekFromClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (draggingRef.current) seekFromClientX(e.clientX);
            }}
            onPointerUp={(e) => {
              draggingRef.current = false;
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            }}
            onPointerCancel={() => {
              draggingRef.current = false;
            }}
            onKeyDown={(e) => {
              const audio = audioRef.current;
              if (!audio || !Number.isFinite(audio.duration)) return;
              if (e.key === 'ArrowLeft') {
                e.preventDefault();
                audio.currentTime = Math.max(0, audio.currentTime - 5);
              } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                audio.currentTime = Math.min(audio.duration, audio.currentTime + 5);
              } else if (e.key === 'Home') {
                e.preventDefault();
                audio.currentTime = 0;
              } else if (e.key === 'End') {
                e.preventDefault();
                audio.currentTime = audio.duration;
              }
            }}
            className="mt-1.5 flex h-8 w-full cursor-pointer touch-none items-center gap-[2px] rounded-md outline-none focus-visible:ring-2 focus-visible:ring-[var(--odo-accent)]/50"
          >
            {bars.map((bar, i) => (
              <span
                key={i}
                aria-hidden="true"
                className={cn(
                  'min-w-[2px] flex-1 rounded-full transition-[background-color] duration-150',
                  i <= activeBar && duration > 0
                    ? 'bg-[var(--odo-accent)]'
                    : 'bg-muted-foreground/30',
                  playing &&
                    i === activeBar &&
                    'animate-[odo-eq_0.8s_ease-in-out_infinite_alternate]'
                )}
                style={{ height: `${Math.round(bar * 100)}%` }}
              />
            ))}
          </div>
        </div>

        {/* Speed + loop */}
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={cycleRate}
            title="Playback speed"
            aria-label={`Playback speed ${rate}x — click to change`}
            className="flex h-7 min-w-9 items-center justify-center rounded-md border px-1.5 text-[11px] font-bold tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {rate}×
          </button>
          <button
            type="button"
            onClick={() => setLoop((v) => !v)}
            title={loop ? 'Loop off' : 'Loop'}
            aria-label={loop ? `Disable loop for ${name}` : `Loop ${name}`}
            aria-pressed={loop}
            className={cn(
              'flex h-7 w-7 items-center justify-center rounded-md transition-colors',
              loop
                ? 'bg-[var(--odo-accent)]/15 text-[var(--odo-accent)]'
                : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            )}
          >
            <Repeat className="h-4 w-4" />
          </button>
        </div>

        <audio
          ref={audioRef}
          src={src || undefined}
          preload="metadata"
          loop={loop}
          className="hidden"
          onPlay={() => {
            setPlaying(true);
            if (audioRef.current) syncDuration(audioRef.current);
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={(e) => {
            setCurrentTime(e.currentTarget.currentTime);
            syncDuration(e.currentTarget);
          }}
          onLoadedMetadata={(e) => {
            e.currentTarget.playbackRate = rate;
            setPlaybackError(false);
            syncDuration(e.currentTarget);
          }}
          onDurationChange={(e) => syncDuration(e.currentTarget)}
          onCanPlay={(e) => syncDuration(e.currentTarget)}
          onError={() => {
            setPlaying(false);
            setPlaybackError(true);
          }}
        />
      </div>
    </NodeViewWrapper>
  );
}

// ── Table toolbar (shown while the caret is inside a table) ────────────────

function TableToolbar({ editor }: { editor: Editor }) {
  const buttons = [
    { label: '+ Row', title: 'Add row below', run: () => editor.chain().focus().addRowAfter().run() },
    { label: '− Row', title: 'Delete current row', danger: true, run: () => editor.chain().focus().deleteRow().run() },
    { label: '+ Col', title: 'Add column to the right', run: () => editor.chain().focus().addColumnAfter().run() },
    { label: '− Col', title: 'Delete current column', danger: true, run: () => editor.chain().focus().deleteColumn().run() },
    { label: 'Header', title: 'Toggle header row', run: () => editor.chain().focus().toggleHeaderRow().run() },
    { label: 'Delete', title: 'Delete table', danger: true, run: () => editor.chain().focus().deleteTable().run() },
  ];
  return (
    <div
      className="sticky top-0 z-30 flex flex-wrap items-center gap-1 border-b bg-background/95 px-3 py-1.5 backdrop-blur"
      role="toolbar"
      aria-label="Table tools"
    >
      <span className="mr-1 flex items-center gap-1 text-[11px] font-semibold text-muted-foreground">
        <TableIcon className="h-3.5 w-3.5" />
        Table
      </span>
      {buttons.map((b) => (
        <button
          key={b.label}
          type="button"
          title={b.title}
          aria-label={b.title}
          onClick={b.run}
          className={cn(
            'rounded-md border px-2 py-0.5 text-xs transition-colors',
            b.danger
              ? 'border-red-500/30 text-red-500 hover:bg-red-500/10'
              : 'border-border bg-muted/50 text-muted-foreground hover:bg-accent hover:text-foreground'
          )}
        >
          {b.label}
        </button>
      ))}
      <span className="ml-1 text-[10px] text-muted-foreground/70">click a cell to edit</span>
    </div>
  );
}

// ── RichEditor ─────────────────────────────────────────────────────────────

export interface RichEditorProps {
  /** Markdown source of truth for the note content */
  value: string;
  onChange: (markdown: string) => void;
  onOpenWikilink?: (title: string) => void;
  onOpenHref?: (href: string) => void;
  /** Return true when the pasted/dropped files were handled */
  onPasteFiles?: (files: File[]) => boolean;
  onStateChange?: (meta: RichEditorMeta) => void;
  registerEditor?: (editor: Editor | null) => void;
  placeholder?: string;
}

const FORMAT_KEYS = ['bold', 'italic', 'underline', 'strike', 'code'] as const;

export function RichEditor({
  value,
  onChange,
  onOpenWikilink,
  onOpenHref,
  onPasteFiles,
  onStateChange,
  registerEditor,
  placeholder,
}: RichEditorProps) {
  const lastEmittedRef = useRef(value);
  const lastMetaRef = useRef('');
  const [tableActive, setTableActive] = useState(false);

  // Keep latest callbacks in refs so the editor config never goes stale
  const onChangeRef = useRef(onChange);
  const onOpenWikilinkRef = useRef(onOpenWikilink);
  const onOpenHrefRef = useRef(onOpenHref);
  const onPasteFilesRef = useRef(onPasteFiles);
  const onStateChangeRef = useRef(onStateChange);
  const registerEditorRef = useRef(registerEditor);
  useEffect(() => {
    onChangeRef.current = onChange;
    onOpenWikilinkRef.current = onOpenWikilink;
    onOpenHrefRef.current = onOpenHref;
    onPasteFilesRef.current = onPasteFiles;
    onStateChangeRef.current = onStateChange;
    registerEditorRef.current = registerEditor;
  });

  const emitState = useCallback((editor: Editor) => {
    if (!onStateChangeRef.current) return;
    const fmt = FORMAT_KEYS.find((f) => editor.isActive(f)) ?? '';
    const meta: RichEditorMeta = {
      canUndo: editor.can().undo(),
      canRedo: editor.can().redo(),
      format: fmt,
      table: editor.isActive('table'),
    };
    const key = JSON.stringify(meta);
    if (key !== lastMetaRef.current) {
      lastMetaRef.current = key;
      onStateChangeRef.current(meta);
    }
  }, []);

  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({ heading: { levels: [1, 2, 3, 4, 5, 6] } }),
      Underline,
      Highlight,
      Link.configure({ openOnClick: false, autolink: true, linkOnPaste: true }),
      Image.configure({ inline: false, allowBase64: true }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Table,
      TableRow,
      TableHeader,
      TableCell,
      Wikilink,
      AudioBlock,
      Markdown.configure({
        html: true,
        tightLists: true,
        transformPastedText: true,
        transformCopiedText: false,
      }),
      Placeholder.configure({
        placeholder: placeholder ?? 'Start writing... (Markdown supported, [[ to link notes)',
      }),
    ],
    content: markdownToEditorMarkdown(value),
    editorProps: {
      attributes: {
        class: 'odo-rte-content',
        'aria-label': 'Note content',
      },
      handleClick: (_view, _pos, event) => {
        const target = event.target as HTMLElement | null;
        const anchor = target?.closest?.('a') as HTMLAnchorElement | null;
        if (!anchor) return false;
        const wiki = anchor.getAttribute('data-wikilink');
        if (wiki) {
          event.preventDefault();
          onOpenWikilinkRef.current?.(wiki);
          return true;
        }
        const href = anchor.getAttribute('href');
        if (href && href !== '#') {
          event.preventDefault();
          onOpenHrefRef.current?.(href);
          return true;
        }
        return false;
      },
      handlePaste: (_view, event) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (files.length === 0) return false;
        return onPasteFilesRef.current?.(files) ?? false;
      },
      handleDrop: (_view, event, _slice, moved) => {
        if (moved) return false;
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (files.length === 0) return false;
        return onPasteFilesRef.current?.(files) ?? false;
      },
    },
    onUpdate: ({ editor: ed }) => {
      const md = serializeEditorToMarkdown(ed);
      lastEmittedRef.current = md;
      onChangeRef.current(md);
      emitState(ed);
      setTableActive(ed.isActive('table'));
    },
    onTransaction: ({ editor: ed }) => {
      emitState(ed);
      setTableActive(ed.isActive('table'));
    },
  });

  // Register / unregister the live editor instance with the parent shell
  useEffect(() => {
    registerEditorRef.current?.(editor ?? null);
    return () => {
      registerEditorRef.current?.(null);
    };
  }, [editor]);

  // Sync external content changes (version restore, source-mode edits, …)
  useEffect(() => {
    if (!editor) return;
    if (value === lastEmittedRef.current) return;
    lastEmittedRef.current = value;
    editor.commands.setContent(markdownToEditorMarkdown(value), false);
  }, [value, editor]);

  return (
    <div className="h-full min-h-0 w-full overflow-y-auto odo-scroll" data-testid="rich-editor">
      {editor && tableActive && <TableToolbar editor={editor} />}
      <EditorContent editor={editor} className="odo-rte-body" />
    </div>
  );
}
