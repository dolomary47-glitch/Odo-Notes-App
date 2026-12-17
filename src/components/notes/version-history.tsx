
import { useEffect, useState } from 'react';
import { History, RotateCcw, Loader2, FileText, Clock, Zap, User } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/bui/button';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useNotesStore, type NoteVersionFull } from '@/store/notes-store';
import { format } from 'date-fns';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { versionsGet } from '@/lib/tauri-api';

/**
 * Version History dialog — browse snapshots of the selected note,
 * preview their content, and restore any of them.
 * Snapshots are created automatically (rate-limited to one per 5 minutes
 * while editing) and manually via "Save version".
 */
export function VersionHistory() {
  const showHistory = useNotesStore((s) => s.showHistory);
  const setShowHistory = useNotesStore((s) => s.setShowHistory);
  const versions = useNotesStore((s) => s.versions);
  const fetchVersions = useNotesStore((s) => s.fetchVersions);
  const createVersion = useNotesStore((s) => s.createVersion);
  const restoreVersion = useNotesStore((s) => s.restoreVersion);
  const selectedNoteId = useNotesStore((s) => s.selectedNoteId);
  const selectedNote = useNotesStore((s) => s.selectedNote);

  const [preview, setPreview] = useState<NoteVersionFull | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Load the snapshot list when the dialog opens
  useEffect(() => {
    if (showHistory && selectedNoteId) {
      setPreview(null);
      fetchVersions(selectedNoteId);
    }
  }, [showHistory, selectedNoteId, fetchVersions]);

  const note = selectedNote();

  const loadPreview = async (versionId: string) => {
    if (!selectedNoteId) return;
    setPreviewLoading(true);
    try {
      const data = await versionsGet(selectedNoteId, versionId);
      if (!data.version) throw new Error('Failed to load version');
      setPreview(data.version as NoteVersionFull);
    } catch {
      toast.error('Could not load version preview');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleSaveVersion = async () => {
    if (!selectedNoteId) return;
    setCreating(true);
    const ok = await createVersion(selectedNoteId);
    setCreating(false);
    if (ok) toast.success('Version saved');
    else toast.error('Could not save version');
  };

  const handleRestore = async () => {
    if (!selectedNoteId || !confirmRestoreId) return;
    setRestoring(true);
    const ok = await restoreVersion(selectedNoteId, confirmRestoreId);
    setRestoring(false);
    setConfirmRestoreId(null);
    if (ok) {
      toast.success('Version restored');
      setShowHistory(false);
    } else {
      toast.error('Could not restore version');
    }
  };

  return (
    <>
      <Dialog open={showHistory} onOpenChange={setShowHistory}>
        <DialogHeader className="sr-only">
          <DialogTitle>Version History</DialogTitle>
          <DialogDescription>
            Browse and restore previous snapshots of this note
          </DialogDescription>
        </DialogHeader>
        <DialogContent className="max-w-3xl h-[70vh] rounded-xl p-0 overflow-hidden flex flex-col">
          {/* Header */}
          <div className="flex items-center gap-2 px-4 py-3 border-b shrink-0">
            <History className="size-4 text-muted-foreground" />
            <div className="flex-1 min-w-0">
              <h3 className="text-sm font-semibold truncate">
                Version History — {note?.title || 'Untitled'}
              </h3>
              <p className="text-xs text-muted-foreground">
                {versions.length} snapshot{versions.length === 1 ? '' : 's'}
                {note && ` · current: ${note.wordCount} words`}
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={handleSaveVersion}
              disabled={creating || !selectedNoteId}
            >
              {creating ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Clock className="size-4" />
              )}
              Save version
            </Button>
          </div>

          {/* Body: list + preview */}
          <div className="flex flex-1 min-h-0">
            {/* Version list */}
            <div className="w-56 shrink-0 border-r overflow-y-auto odo-scroll">
              {versions.length === 0 ? (
                <div className="p-4 text-center text-xs text-muted-foreground">
                  No snapshots yet.
                  <br />
                  Versions are saved automatically as you edit, or manually with
                  &quot;Save version&quot;.
                </div>
              ) : (
                <ul className="py-1">
                  {versions.map((v) => (
                    <li key={v.id}>
                      <button
                        onClick={() => loadPreview(v.id)}
                        className={cn(
                          'w-full text-left px-3 py-2 hover:bg-accent transition-colors',
                          preview?.id === v.id && 'bg-accent'
                        )}
                      >
                        <div className="flex items-center gap-1.5">
                          {v.source === 'manual' ? (
                            <User className="size-3 text-muted-foreground shrink-0" />
                          ) : (
                            <Zap className="size-3 text-muted-foreground shrink-0" />
                          )}
                          <span className="text-xs font-medium">
                            {format(new Date(v.createdAt), 'MMM d, HH:mm')}
                          </span>
                          <span className="text-[10px] text-muted-foreground ml-auto">
                            {v.wordCount}w
                          </span>
                        </div>
                        <div className="text-[11px] text-muted-foreground truncate mt-0.5">
                          {v.source === 'manual' ? 'Manual snapshot' : 'Auto snapshot'} ·{' '}
                          {v.title || 'Untitled'}
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Preview pane */}
            <div className="flex-1 min-w-0 flex flex-col">
              {previewLoading ? (
                <div className="flex-1 flex items-center justify-center text-muted-foreground">
                  <Loader2 className="size-5 animate-spin" />
                </div>
              ) : preview ? (
                <>
                  <div className="flex items-center gap-2 px-4 py-2 border-b text-xs text-muted-foreground shrink-0">
                    <FileText className="size-3.5" />
                    Snapshot from {format(new Date(preview.createdAt), 'PPP p')} ·{' '}
                    {preview.wordCount} words
                    <Button
                      size="sm"
                      variant="outline"
                      className="ml-auto h-7"
                      onClick={() => setConfirmRestoreId(preview.id)}
                    >
                      <RotateCcw className="size-3.5" />
                      Restore this version
                    </Button>
                  </div>
                  <pre className="flex-1 overflow-auto odo-scroll px-4 py-3 text-sm whitespace-pre-wrap font-mono leading-relaxed">
                    {preview.content}
                  </pre>
                </>
              ) : (
                <div className="flex-1 flex flex-col items-center justify-center gap-2 text-muted-foreground px-6 text-center">
                  <History className="size-8 opacity-40" />
                  <p className="text-sm">
                    Select a snapshot on the left to preview its content.
                  </p>
                  <p className="text-xs">
                    Restoring replaces the note&apos;s title and content — the current
                    state is snapshotted first so nothing is lost.
                  </p>
                </div>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Restore confirmation */}
      <AlertDialog
        open={confirmRestoreId !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmRestoreId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore this version?</AlertDialogTitle>
            <AlertDialogDescription>
              The note will be reverted to the selected snapshot. The current state is
              saved as a new snapshot first, so you can undo this at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirmRestoreId(null)}>
              Cancel
            </Button>
            <Button onClick={handleRestore} disabled={restoring}>
              {restoring && <Loader2 className="size-4 animate-spin" />}
              Restore
            </Button>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
