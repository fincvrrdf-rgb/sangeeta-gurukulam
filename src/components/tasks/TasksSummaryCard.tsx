/** Student home: open tasks, the next one due and the practice streak. */

'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useAuthContext } from '@/components/layout/AuthProvider';
import { DueChip, ProgressRing } from '@/components/tasks/TaskVisuals';
import { istToday, practiceStreak, taskProgress, type StudentTask } from '@/lib/tasks/tasks';

export function TasksSummaryCard() {
  const { user, apiFetch } = useAuthContext();
  const [tasks, setTasks] = useState<StudentTask[] | null>(null);

  useEffect(() => {
    if (!user) return;
    apiFetch('/api/tasks')
      .then((r) => (r.ok ? r.json() : { tasks: [] }))
      .then((d) => setTasks(d.tasks ?? []))
      .catch(() => setTasks([]));
  }, [user, apiFetch]);

  if (!tasks || tasks.length === 0) return null;
  const today = istToday();
  const open = tasks.filter((t) => !taskProgress(t).complete);
  const next = open.find((t) => t.dueDate) ?? open[0];
  const pct = open.length ? Math.round(open.reduce((s, t) => s + taskProgress(t).pct, 0) / open.length) : 100;
  const streak = practiceStreak(tasks, today);

  return (
    <Link href="/student/tasks" className="card flex items-center gap-4 hover:border-teal-300 transition-colors">
      <ProgressRing pct={pct} size={56} />
      <div className="flex-1 min-w-0 space-y-0.5">
        <p className="text-sm font-semibold text-charcoal">
          📋 {open.length ? `${open.length} task${open.length === 1 ? '' : 's'} to do` : 'All tasks done 🎉'}
        </p>
        {next && (
          <p className="text-xs text-gray-500 flex items-center gap-2 min-w-0">
            <span className="truncate">Next: {next.title}</span>
            <DueChip dueDate={next.dueDate} today={today} complete={false} />
          </p>
        )}
        {streak > 0 && <p className="text-xs text-gray-500">🔥 {streak}-day practice streak</p>}
      </div>
      <span className="text-teal-600 text-sm">→</span>
    </Link>
  );
}
