
import { useEffect } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { useNotesStore } from '@/store/notes-store';
import { OdoSymbol } from '@/components/odo-symbol';

interface ShortcutGroup {
  title: string;
  shortcuts: { keys: string; description: string }[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: 'General',
    shortcuts: [
      { keys: 'Ctrl+N', description: 'New note' },
      { keys: 'Ctrl+K', description: 'Command palette' },
      { keys: 'Ctrl+B', description: 'Toggle sidebar' },
      { keys: '?', description: 'Show shortcuts' },
    ],
  },
  {
    title: 'Editor',
    shortcuts: [
      { keys: 'Ctrl+B', description: 'Bold' },
      { keys: 'Ctrl+I', description: 'Italic' },
      { keys: 'Ctrl+U', description: 'Underline' },
      { keys: 'Ctrl+S', description: 'Save (browser default)' },
    ],
  },
  {
    title: 'Focus',
    shortcuts: [
      { keys: 'Ctrl+\\', description: 'Toggle focus mode' },
      { keys: 'Shift+Esc', description: 'Toggle focus mode' },
      { keys: 'Esc', description: 'Exit focus mode' },
      { keys: '[[', description: 'Link autocomplete' },
    ],
  },
];

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded bg-muted px-2 py-0.5 text-xs font-mono text-foreground shadow-sm border border-border">
      {children}
    </kbd>
  );
}

export function KeyboardShortcuts() {
  const showShortcuts = useNotesStore((s) => s.showShortcuts);
  const setShowShortcuts = useNotesStore((s) => s.setShowShortcuts);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target?.closest?.(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
      );
      if (e.key === '?' && !typing) {
        e.preventDefault();
        setShowShortcuts(!showShortcuts);
        return;
      }
      // Ctrl/Cmd+\ or Shift+Esc — toggle focus mode
      if (
        ((e.ctrlKey || e.metaKey) && e.key === '\\') ||
        (e.shiftKey && e.key === 'Escape')
      ) {
        e.preventDefault();
        const state = useNotesStore.getState();
        state.setFocusMode(!state.focusMode);
        return;
      }
      // Ctrl/Cmd+N — new note
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        useNotesStore
          .getState()
          .createNote()
          .then((note) => {
            if (note) {
              useNotesStore.getState().setSelectedNoteId(note.id);
            }
          });
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [showShortcuts, setShowShortcuts]);

  return (
    <Dialog open={showShortcuts} onOpenChange={setShowShortcuts}>
      <DialogHeader className="sr-only">
        <DialogTitle>Keyboard Shortcuts</DialogTitle>
        <DialogDescription>All available keyboard shortcuts</DialogDescription>
      </DialogHeader>
      <DialogContent className="max-w-md rounded-xl">
        {/* Mascot header */}
        <div className="flex flex-col items-center gap-2 pt-2">
          <OdoSymbol className="size-16 empty-state-icon" />
          <h3 className="text-lg font-semibold">Keyboard Shortcuts</h3>
          <p className="text-sm text-muted-foreground text-center">
            Work faster with these handy shortcuts
          </p>
        </div>

        {/* Shortcut groups */}
        <div className="space-y-4 mt-2">
          {SHORTCUT_GROUPS.map((group) => (
            <div key={group.title}>
              <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                {group.title}
              </h4>
              <div className="grid grid-cols-1 gap-1.5">
                {group.shortcuts.map((shortcut) => (
                  <div
                    key={shortcut.keys}
                    className="flex items-center justify-between py-1.5 px-2 rounded-md hover:bg-muted/50 transition-colors"
                  >
                    <span className="text-sm">{shortcut.description}</span>
                    <div className="flex items-center gap-1">
                      {shortcut.keys.split('+').map((key, i, arr) => (
                        <span key={i} className="flex items-center gap-1">
                          <Kbd>{key}</Kbd>
                          {i < arr.length - 1 && (
                            <span className="text-xs text-muted-foreground">+</span>
                          )}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
