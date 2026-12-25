import { useEffect } from 'react';
import { bootModelInstall, waitForModelReady } from '@/lib/model-install';
import { ThemeProvider, useTheme } from 'next-themes';
import { Toaster } from '@/components/ui/toast';
import { AppBootOverlay } from '@/components/app-boot-overlay';
import { SidebarProvider, SidebarInset } from '@/components/animate-ui/sidebar';
import { AppSidebar } from '@/components/notes/app-sidebar';
import { NotesListPane } from '@/components/notes/notes-list-pane';
import { NotesEditor } from '@/components/notes/notes-editor';
import { CommandPalette } from '@/components/notes/command-palette';
import { KeyboardShortcuts } from '@/components/notes/keyboard-shortcuts';
import { NotesStatsPanel } from '@/components/notes/notes-stats-panel';
import { KnowledgeGraph } from '@/components/notes/knowledge-graph';
import { useNotesStore } from '@/store/notes-store';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  onMenuAction,
  onOsFileDrop,
  readFileBytes,
  readTextFiles,
  setNativeTheme,
} from '@/lib/tauri-api';

/** Keep the native titlebar theme in sync with next-themes (light/dark). */
function NativeThemeSync() {
  const { resolvedTheme } = useTheme();
  useEffect(() => {
    if (resolvedTheme === 'light' || resolvedTheme === 'dark') {
      void setNativeTheme(resolvedTheme);
    }
  }, [resolvedTheme]);
  return null;
}

function guessMimeType(name: string): string {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/ogg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    flac: 'audio/flac',
    webm: 'audio/webm',
  };
  return map[ext] ?? 'application/octet-stream';
}

/**
 * Desktop integrations that live at app scope:
 *  - native menu actions (`odo:menu` events emitted by Rust)
 *  - OS-origin drag & drop of files onto the window (Tauri drag-drop event)
 */
function DesktopIntegration() {
  useEffect(() => {
    let cancelled = false;
    let unlistenMenu: (() => void) | undefined;
    let unlistenDrop: (() => void) | undefined;

    onMenuAction((action) => {
      const store = useNotesStore.getState();
      switch (action) {
        case 'new-note':
          void store.createNote().then((note) => {
            if (note) {
              store.setSelectedNoteId(note.id);
              toast.success('New note created');
            }
          });
          break;
        case 'command-palette':
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })
          );
          break;
        case 'focus-mode':
          store.setFocusMode(!store.focusMode);
          break;
        case 'toggle-sidebar':
          window.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true })
          );
          break;
        case 'shortcuts':
          store.setShowShortcuts(true);
          break;
        case 'stats':
          store.setShowStats(true);
          break;
        case 'graph':
          store.setShowGraph(true);
          break;
        case 'import-markdown':
          window.dispatchEvent(new CustomEvent('odo:menu-import-markdown'));
          break;
        case 'export-markdown':
          window.dispatchEvent(new CustomEvent('odo:menu-export-markdown'));
          break;
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenMenu = fn;
    });

    const handleDroppedPaths = async (paths: string[]) => {
      const textRe = /\.(md|markdown|txt)$/i;
      const mdPaths = paths.filter((p) => textRe.test(p));
      const mediaPaths = paths.filter((p) => !textRe.test(p));

      if (mdPaths.length > 0) {
        try {
          const files = await readTextFiles(mdPaths);
          const store = useNotesStore.getState();
          let firstId: string | null = null;
          for (const file of files) {
            const title = file.name.replace(/\.(md|markdown|txt)$/i, '');
            const note = await store.createNote({ title, content: file.content });
            if (note && !firstId) firstId = note.id;
          }
          if (firstId) store.setSelectedNoteId(firstId);
          if (files.length === 1) toast.success('Markdown imported');
          else if (files.length > 1) toast.success(`${files.length} notes imported`);
        } catch {
          toast.error('Failed to import dropped files');
        }
      }

      if (mediaPaths.length > 0) {
        try {
          const files: File[] = [];
          for (const p of mediaPaths) {
            const name = p.split(/[\\/]/).pop() || 'file';
            const bytes = await readFileBytes(p);
            files.push(new File([bytes], name, { type: guessMimeType(name) }));
          }
          window.dispatchEvent(
            new CustomEvent('odo:os-drop-files', { detail: { files } })
          );
        } catch {
          toast.error('Failed to read dropped files');
        }
      }
    };

    onOsFileDrop((paths) => {
      void handleDroppedPaths(paths);
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenDrop = fn;
    });

    return () => {
      cancelled = true;
      unlistenMenu?.();
      unlistenDrop?.();
    };
  }, []);

  return null;
}

function AppPage() {
  const { fetchNotes, fetchFolders, fetchTags, hydrateConfig, selectedNoteId } =
    useNotesStore();

  useEffect(() => {
    let cancelled = false;
    // Signal the boot overlay that everything is fetched and painted.
    const markAppReady = () => {
      if (cancelled || window.__odoAppReady) return;
      window.__odoAppReady = true;
      window.dispatchEvent(new CustomEvent('odo:app-ready'));
    };
    Promise.allSettled([
      fetchNotes(),
      fetchFolders(),
      fetchTags(),
      hydrateConfig(),
      // The boot overlay stays up until the dictation model check/install
      // resolves — first launch downloads ~57 MB with a progress bar.
      waitForModelReady(),
    ]).then(() => {
      if (cancelled) return;
      // Two frames: make sure the first fully-rendered frame has committed
      // before the loading screen starts fading out.
      requestAnimationFrame(() => requestAnimationFrame(markAppReady));
    });
    return () => {
      cancelled = true;
    };
  }, [fetchNotes, fetchFolders, fetchTags, hydrateConfig]);

  return (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset className="h-svh overflow-hidden">
        <div className="flex h-full w-full overflow-hidden">
          {/* Note list — on mobile, hidden while a note is open */}
          <div
            className={cn(
              'h-full min-w-0 shrink-0 md:block md:w-auto',
              selectedNoteId ? 'hidden' : 'block w-full'
            )}
          >
            <NotesListPane />
          </div>
          {/* Editor — on mobile, takes over while a note is open */}
          <div
            className={cn(
              'h-full min-w-0 flex-1',
              selectedNoteId ? 'flex' : 'hidden md:flex'
            )}
          >
            <NotesEditor />
          </div>
        </div>
      </SidebarInset>

      {/* Global overlays */}
      <CommandPalette />
      <KeyboardShortcuts />
      <NotesStatsPanel />
      <KnowledgeGraph />
      <DesktopIntegration />
    </SidebarProvider>
  );
}

export default function App() {
  // Kick off the dictation model check/download once; the boot overlay
  // reflects progress via `odo:model-status` events.
  useEffect(() => {
    bootModelInstall();
  }, []);

  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="light"
      enableSystem
      disableTransitionOnChange
    >
      <NativeThemeSync />
      {/* Branded boot screen — fades out once the app root signals `odo:app-ready`. */}
      <AppBootOverlay />
      <AppPage />
      <Toaster />
    </ThemeProvider>
  );
}
