
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, Link2 } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { useNotesStore } from '@/store/notes-store';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { backlinksList } from '@/lib/tauri-api';

interface Backlink {
  id: string;
  title: string;
  excerpt: string;
  accentColor: string | null;
  updatedAt: string;
}

export function BacklinksSection({ noteId }: { noteId: string }) {
  const notes = useNotesStore((s) => s.notes);
  const openNoteById = useNotesStore((s) => s.openNoteById);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [open, setOpen] = useState(true);
  const isFirstNotesRender = useRef(true);

  const fetchBacklinks = useCallback(async () => {
    try {
      const data = await backlinksList(noteId);
      setBacklinks(Array.isArray(data.backlinks) ? data.backlinks : []);
    } catch (error) {
      console.error('Failed to fetch backlinks:', error);
    }
  }, [noteId]);

  // Fetch whenever the note changes (short delay batches with typing)
  useEffect(() => {
    const timer = setTimeout(() => {
      fetchBacklinks();
    }, 50);
    return () => clearTimeout(timer);
  }, [fetchBacklinks]);

  // Refresh after notes change (debounced saves, creates, deletes)
  useEffect(() => {
    if (isFirstNotesRender.current) {
      isFirstNotesRender.current = false;
      return;
    }
    const timer = setTimeout(() => {
      fetchBacklinks();
    }, 900);
    return () => clearTimeout(timer);
  }, [notes, fetchBacklinks]);

  if (backlinks.length === 0) return null;

  return (
    <div className="border-t">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-4 py-2 text-xs text-muted-foreground hover:text-foreground transition-colors"
        aria-expanded={open}
      >
        <Link2 className="h-3.5 w-3.5" />
        <span className="font-medium">
          {backlinks.length} {backlinks.length === 1 ? 'backlink' : 'backlinks'}
        </span>
        <ChevronDown
          className={cn(
            'h-3 w-3 ml-auto transition-transform duration-200',
            open && 'rotate-180'
          )}
        />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
            className="overflow-hidden"
          >
            <div className="max-h-44 overflow-y-auto odo-scroll px-3 pb-3 space-y-1">
              {backlinks.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => {
                    openNoteById(b.id).then(() => {
                      toast.success(`Opened "${b.title}"`);
                    });
                  }}
                  className="block w-full text-left px-2.5 py-1.5 rounded-md hover:bg-accent transition-colors"
                  title={`Open "${b.title}"`}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className="h-1.5 w-1.5 rounded-full shrink-0"
                      style={{ backgroundColor: b.accentColor ?? 'var(--primary)' }}
                    />
                    <span className="text-xs font-medium truncate">{b.title}</span>
                  </div>
                  {b.excerpt && (
                    <div className="text-[11px] text-muted-foreground truncate mt-0.5 pl-3.5">
                      {b.excerpt}
                    </div>
                  )}
                </button>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
