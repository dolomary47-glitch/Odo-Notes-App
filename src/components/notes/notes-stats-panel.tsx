
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  BookOpen,
  CalendarCheck,
  FileText,
  Flame,
  Type,
  Hash,
  Clock,
  Trophy,
} from 'lucide-react';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/bui/sheet';
import { useNotesStore } from '@/store/notes-store';
import { cn } from '@/lib/utils';
import { statsActivity } from '@/lib/tauri-api';

// ── Activity types ───────────────────────────────────────────────────────────

interface ActivityDay {
  date: string;
  words: number;
  notes: number;
  edits: number;
}

interface ActivityResponse {
  days: ActivityDay[];
  currentStreak: number;
  longestStreak: number;
  totalWords: number;
  totalNotesCreated: number;
  activeDays: number;
}

const HEAT_LEVELS = [
  'bg-neutral-200 dark:bg-neutral-700',
  'bg-green-300 dark:bg-green-800',
  'bg-green-400 dark:bg-green-700',
  'bg-green-500 dark:bg-green-600',
  'bg-green-600 dark:bg-green-500',
];

function formatDateLabel(dateStr: string): string {
  return new Date(`${dateStr}T00:00:00`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}

// ── Heatmap ──────────────────────────────────────────────────────────────────

function ActivityHeatmap({ activity }: { activity: ActivityResponse }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ left: number; top: number; day: ActivityDay } | null>(null);

  const { weeks, monthLabels } = useMemo(() => {
    const weeks: (ActivityDay | null)[][] = [];
    let current: (ActivityDay | null)[] = [];
    activity.days.forEach((d, i) => {
      const dow = new Date(`${d.date}T00:00:00`).getDay();
      if (i === 0 && dow > 0) {
        for (let p = 0; p < dow; p++) current.push(null);
      }
      current.push(d);
      if (current.length === 7) {
        weeks.push(current);
        current = [];
      }
    });
    if (current.length > 0) {
      while (current.length < 7) current.push(null);
      weeks.push(current);
    }

    const monthLabels: { wi: number; label: string }[] = [];
    let lastMonth = -1;
    weeks.forEach((week, wi) => {
      const firstReal = week.find(Boolean);
      if (!firstReal) return;
      const date = new Date(`${firstReal.date}T00:00:00`);
      if (date.getMonth() !== lastMonth) {
        monthLabels.push({
          wi,
          label: date.toLocaleString('en-US', { month: 'short' }),
        });
        lastMonth = date.getMonth();
      }
    });
    return { weeks, monthLabels };
  }, [activity]);

  const maxWords = useMemo(
    () => Math.max(1, ...activity.days.map((d) => d.words)),
    [activity]
  );

  const levelFor = (words: number) => {
    if (words <= 0) return 0;
    if (words < maxWords * 0.25) return 1;
    if (words < maxWords * 0.5) return 2;
    if (words < maxWords * 0.75) return 3;
    return 4;
  };

  const handleEnter = (e: React.MouseEvent<HTMLButtonElement>, day: ActivityDay) => {
    const cell = e.currentTarget.getBoundingClientRect();
    const cont = containerRef.current?.getBoundingClientRect();
    if (!cont) return;
    setTip({
      left: cell.left - cont.left + cell.width / 2,
      top: cell.top - cont.top,
      day,
    });
  };

  const weekdayRows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  return (
    <div className="relative">
      <div ref={containerRef} className="overflow-x-auto odo-scroll pb-1">
        <div className="flex gap-[3px] min-w-max">
          {/* Weekday labels */}
          <div className="flex flex-col gap-[3px] mr-1 shrink-0">
            {weekdayRows.map((label, i) => (
              <div
                key={label}
                className="h-[11px] flex items-center text-[9px] leading-none text-muted-foreground"
              >
                {i % 2 === 1 ? label : ''}
              </div>
            ))}
          </div>
          <div>
            {/* Month labels row */}
            <div className="flex gap-[3px] mb-1 h-3">
              {weeks.map((_, wi) => {
                const label = monthLabels.find((m) => m.wi === wi);
                return (
                  <div key={wi} className="w-[11px] relative">
                    {label && (
                      <span className="absolute left-0 top-0 text-[9px] leading-none text-muted-foreground whitespace-nowrap">
                        {label.label}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
            {/* Grid */}
            <div className="flex gap-[3px]">
              {weeks.map((week, wi) => (
                <div key={wi} className="flex flex-col gap-[3px]">
                  {week.map((day, di) =>
                    day ? (
                      <button
                        key={day.date}
                        type="button"
                        className={cn(
                          'h-[11px] w-[11px] rounded-[2px] transition-transform hover:scale-125',
                          HEAT_LEVELS[levelFor(day.words)]
                        )}
                        onMouseEnter={(e) => handleEnter(e, day)}
                        onMouseLeave={() => setTip(null)}
                        aria-label={`${day.words} words on ${formatDateLabel(day.date)}`}
                      />
                    ) : (
                      <div
                        key={`${wi}-${di}`}
                        className="h-[11px] w-[11px] rounded-[2px]"
                      />
                    )
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Tooltip */}
      {tip && (
        <div
          className="pointer-events-none absolute z-20 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md border bg-popover px-2 py-1 text-[11px] shadow-md"
          style={{ left: tip.left, top: tip.top - 4 }}
        >
          <span className="font-medium">{tip.day.words} words</span>
          {tip.day.notes > 0 && (
            <span className="text-muted-foreground">
              {' '}
              · {tip.day.notes} note{tip.day.notes > 1 ? 's' : ''}
            </span>
          )}
          <span className="text-muted-foreground"> · {formatDateLabel(tip.day.date)}</span>
        </div>
      )}

      {/* Legend */}
      <div className="mt-2 flex items-center gap-1.5 justify-end text-[10px] text-muted-foreground">
        <span>Less</span>
        {HEAT_LEVELS.map((c, i) => (
          <span key={i} className={cn('h-[10px] w-[10px] rounded-[2px]', c)} />
        ))}
        <span>More</span>
      </div>
    </div>
  );
}

// ── Main panel ───────────────────────────────────────────────────────────────

function formatRelativeTime(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const diffMs = now - then;
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHr = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHr / 24);

  if (diffSec < 60) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  if (diffHr < 24) return `${diffHr}h ago`;
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

const containerVariants = {
  hidden: { opacity: 0 },
  show: {
    opacity: 1,
    transition: { staggerChildren: 0.08 },
  },
};

const itemVariants = {
  hidden: { opacity: 0, y: 12 },
  show: { opacity: 1, y: 0, transition: { duration: 0.3, ease: 'easeOut' as const } },
};

export function NotesStatsPanel() {
  const showStats = useNotesStore((s) => s.showStats);
  const setShowStats = useNotesStore((s) => s.setShowStats);
  const notes = useNotesStore((s) => s.notes);
  const folders = useNotesStore((s) => s.folders);
  const tags = useNotesStore((s) => s.tags);

  const [activity, setActivity] = useState<ActivityResponse | null>(null);

  const loadActivity = useCallback(async () => {
    try {
      const res = await statsActivity();
      setActivity(res as ActivityResponse);
    } catch (error) {
      console.error('Failed to load activity stats:', error);
    }
  }, []);

  // Load streak data whenever the sheet opens (deferred to avoid setState-in-effect)
  useEffect(() => {
    if (!showStats) return;
    const timer = setTimeout(() => {
      loadActivity();
    }, 0);
    return () => clearTimeout(timer);
  }, [showStats, loadActivity]);

  const activeNotes = useMemo(() => notes.filter((n) => !n.isTrashed), [notes]);

  const totalWords = useMemo(
    () => activeNotes.reduce((sum, n) => sum + (n.wordCount ?? 0), 0),
    [activeNotes]
  );

  const totalNotes = activeNotes.length;

  const totalChars = useMemo(
    () => activeNotes.reduce((sum, n) => sum + (n.charCount ?? 0), 0),
    [activeNotes]
  );

  const totalTags = tags.length;

  const recentNotes = useMemo(
    () =>
      [...activeNotes]
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        .slice(0, 5),
    [activeNotes]
  );

  const tagDistribution = useMemo(() => {
    const counts: Record<string, { name: string; color: string; count: number }> = {};
    activeNotes.forEach((n) => {
      n.tags?.forEach((t) => {
        if (!counts[t.id]) {
          counts[t.id] = { name: t.name, color: t.color, count: 0 };
        }
        counts[t.id].count++;
      });
    });
    return Object.values(counts).sort((a, b) => b.count - a.count);
  }, [activeNotes]);

  const folderDistribution = useMemo(() => {
    const counts: Record<string, { name: string; color: string; count: number }> = {};
    activeNotes.forEach((n) => {
      if (n.folderId) {
        if (!counts[n.folderId]) {
          const folder = folders.find((f) => f.id === n.folderId);
          counts[n.folderId] = {
            name: folder?.name ?? 'Unknown',
            color: folder?.color ?? '#888',
            count: 0,
          };
        }
        counts[n.folderId].count++;
      }
    });
    return Object.values(counts).sort((a, b) => b.count - a.count);
  }, [activeNotes, folders]);

  const maxTagCount = Math.max(...tagDistribution.map((t) => t.count), 1);
  const maxFolderCount = Math.max(...folderDistribution.map((f) => f.count), 1);

  const summaryCards = [
    { label: 'Total Words', value: totalWords.toLocaleString(), icon: BookOpen, color: 'text-green-600' },
    { label: 'Total Notes', value: totalNotes.toLocaleString(), icon: FileText, color: 'text-blue-600' },
    { label: 'Characters', value: totalChars.toLocaleString(), icon: Type, color: 'text-amber-600' },
    { label: 'Tags', value: totalTags.toLocaleString(), icon: Hash, color: 'text-purple-600' },
  ];

  const streakCards = activity
    ? [
        {
          label: 'Current Streak',
          value: `${activity.currentStreak} day${activity.currentStreak === 1 ? '' : 's'}`,
          icon: Flame,
          color: 'text-orange-500',
        },
        {
          label: 'Longest Streak',
          value: `${activity.longestStreak} day${activity.longestStreak === 1 ? '' : 's'}`,
          icon: Trophy,
          color: 'text-amber-500',
        },
        {
          label: 'Active Days',
          value: activity.activeDays.toLocaleString(),
          icon: CalendarCheck,
          color: 'text-green-600',
        },
      ]
    : [];

  return (
    <Sheet open={showStats} onOpenChange={setShowStats}>
      <SheetContent
        side="right"
        className="w-full gap-0 sm:max-w-md overflow-y-auto odo-scroll"
      >
        <SheetHeader>
          <SheetTitle>Statistics</SheetTitle>
          <SheetDescription>Your writing at a glance</SheetDescription>
        </SheetHeader>

        <div className="px-4 pb-8 space-y-6">
          {/* Summary cards */}
          <motion.div
            className="grid grid-cols-2 gap-3"
            variants={containerVariants}
            initial="hidden"
            animate="show"
          >
            {summaryCards.map((card) => (
              <motion.div
                key={card.label}
                variants={itemVariants}
                className="rounded-xl border bg-card p-4 flex flex-col gap-2"
              >
                <div className="flex items-center gap-2">
                  <card.icon className={`size-4 ${card.color}`} />
                  <span className="text-xs text-muted-foreground font-medium">{card.label}</span>
                </div>
                <span className="text-2xl font-bold tracking-tight">{card.value}</span>
              </motion.div>
            ))}
          </motion.div>

          {/* Writing Streaks */}
          <div>
            <h4 className="text-sm font-semibold mb-3">Writing Streaks</h4>
            <div className="grid grid-cols-3 gap-2">
              {streakCards.length > 0 ? (
                streakCards.map((card) => (
                  <div
                    key={card.label}
                    className="rounded-xl border bg-card p-3 flex flex-col gap-1.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <card.icon className={cn('size-3.5', card.color)} />
                      <span className="text-[10px] text-muted-foreground font-medium leading-tight">
                        {card.label}
                      </span>
                    </div>
                    <span className="text-lg font-bold tracking-tight leading-none">
                      {card.value}
                    </span>
                  </div>
                ))
              ) : (
                <>
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="rounded-xl border bg-card p-3 animate-pulse">
                      <div className="h-3 w-14 rounded bg-muted mb-2" />
                      <div className="h-4 w-10 rounded bg-muted" />
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>

          {/* Activity Heatmap */}
          <div>
            <h4 className="text-sm font-semibold mb-1">Activity Heatmap</h4>
            <p className="text-xs text-muted-foreground mb-3">
              Last 365 days of writing activity
            </p>
            {activity ? (
              <ActivityHeatmap activity={activity} />
            ) : (
              <div className="h-[120px] rounded-xl border bg-card animate-pulse" />
            )}
          </div>

          {/* Tag Distribution */}
          {tagDistribution.length > 0 && (
            <div>
              <h4 className="text-sm font-semibold mb-3">Tag Distribution</h4>
              <div className="space-y-2.5">
                {tagDistribution.map((tag) => (
                  <div key={tag.name} className="flex items-center gap-3">
                    <span
                      className="w-3 h-3 rounded-full shrink-0"
                      style={{ backgroundColor: tag.color }}
                    />
                    <span className="text-sm min-w-[80px] truncate">{tag.name}</span>
                    <div className="flex-1 h-2.5 rounded-full bg-muted overflow-hidden">
                      <motion.div
                        className="h-full rounded-full"
                        style={{ backgroundColor: tag.color }}
                        initial={{ width: 0 }}
                        animate={{ width: `${(tag.count / maxTagCount) * 100}%` }}
                        transition={{ duration: 0.5, ease: 'easeOut' }}
                      />
                    </div>
                    <span className="text-xs text-muted-foreground w-6 text-right">
                      {tag.count}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Folder Distribution */}
          {folderDistribution.length > 0 && (
            <div>
              <h4 className="text-sm font-semibold mb-3">Folder Distribution</h4>
              <div className="space-y-2.5">
                {folderDistribution.map((folder) => (
                  <div key={folder.name} className="flex items-center gap-3">
                    <span
                      className="w-3 h-3 rounded-full shrink-0"
                      style={{ backgroundColor: folder.color }}
                    />
                    <span className="text-sm min-w-[80px] truncate">{folder.name}</span>
                    <div className="flex-1 h-2.5 rounded-full bg-muted overflow-hidden">
                      <motion.div
                        className="h-full rounded-full"
                        style={{ backgroundColor: folder.color }}
                        initial={{ width: 0 }}
                        animate={{ width: `${(folder.count / maxFolderCount) * 100}%` }}
                        transition={{ duration: 0.5, ease: 'easeOut' }}
                      />
                    </div>
                    <span className="text-xs text-muted-foreground w-6 text-right">
                      {folder.count}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Recent Activity */}
          {recentNotes.length > 0 && (
            <div>
              <h4 className="text-sm font-semibold mb-3">Recent Activity</h4>
              <div className="space-y-1">
                {recentNotes.map((note) => (
                  <div
                    key={note.id}
                    className="flex items-center gap-3 py-2 px-2 rounded-lg hover:bg-muted/50 transition-colors"
                  >
                    <Clock className="size-3.5 text-muted-foreground shrink-0" />
                    <span className="text-sm truncate flex-1">{note.title}</span>
                    <span className="text-xs text-muted-foreground shrink-0">
                      {formatRelativeTime(note.updatedAt)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
