/**
 * Student — My Tasks (/student/tasks)
 *
 * The tasks the teacher gave, made interactive: tick checklist steps, mark
 * practice days on a little calendar, finish one-off tasks. At the top: an
 * overall progress ring, the practice streak and this week's practice days.
 * Below: what was taught in each class, with the tasks given that day.
 */

'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuthContext } from '@/components/layout/AuthProvider';
import { DueChip, PracticeDots, ProgressBar, ProgressRing } from '@/components/tasks/TaskVisuals';
import {
  addDays, istToday, practiceStreak, taskProgress, type ClassNote, type StudentTask,
} from '@/lib/tasks/tasks';

function formatDate(d: string | null): string {
  if (!d) return '';
  return new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

export default function StudentTasksPage() {
  const { user, apiFetch } = useAuthContext();
  const [tasks, setTasks] = useState<StudentTask[]>([]);
  const [notes, setNotes] = useState<ClassNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [celebrate, setCelebrate] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  const today = istToday();

  const load = useCallback(async () => {
    try {
      const [t, n] = await Promise.all([
        apiFetch('/api/tasks').then(async (r) => {
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error ?? `Could not load your tasks (${r.status})`);
          return d;
        }),
        apiFetch('/api/class-notes').then((r) => (r.ok ? r.json() : { notes: [] })),
      ]);
      setTasks(t.tasks ?? []);
      setNotes(n.notes ?? []);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load your tasks.');
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => { if (user) load(); }, [user, load]);

  async function act(task: StudentTask, body: Record<string, unknown>) {
    setBusyId(task.id);
    const wasComplete = taskProgress(task).complete;
    try {
      const res = await apiFetch(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? 'Could not save');
      const updated: StudentTask = data.task;
      setTasks((prev) => prev.map((t) => (t.id === task.id ? updated : t)));
      if (!wasComplete && taskProgress(updated).complete) {
        setCelebrate(updated.title);
        setTimeout(() => setCelebrate(null), 3500);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusyId(null);
    }
  }

  const open = tasks.filter((t) => !taskProgress(t).complete);
  const done = tasks.filter((t) => taskProgress(t).complete);
  const overall = open.length
    ? Math.round(open.reduce((s, t) => s + taskProgress(t).pct, 0) / open.length)
    : tasks.length ? 100 : 0;
  const streak = practiceStreak(tasks, today);
  const weekAgo = addDays(today, -6);
  const doneThisWeek = done.filter((t) => (t.completedAt ?? '').slice(0, 10) >= weekAgo).length;
  const allPractice = useMemo(() => [...new Set(tasks.flatMap((t) => t.practiceLog))], [tasks]);
  const tasksByClass = useMemo(() => {
    const m = new Map<string, StudentTask[]>();
    for (const t of tasks) if (t.classInstanceId) m.set(t.classInstanceId, [...(m.get(t.classInstanceId) ?? []), t]);
    return m;
  }, [tasks]);

  return (
    <div className="max-w-2xl mx-auto px-4 py-8 space-y-6">
      <div>
        <h1 className="font-heading text-2xl font-bold text-charcoal">My Tasks</h1>
        <p className="text-sm text-gray-500 mt-1">What your teacher has set for you, and what you learnt in class.</p>
      </div>

      {celebrate && (
        <div className="card border-green-300 bg-green-50 text-green-800 text-sm font-semibold text-center animate-pulse">
          🎉 Well done — “{celebrate}” is complete!
        </div>
      )}
      {error && <div className="card border-red-300 bg-red-50 text-red-800 text-sm">{error}</div>}

      {loading ? (
        <div className="card animate-pulse h-32" />
      ) : (
        <>
          {/* Overview */}
          <div className="card flex items-center gap-5 flex-wrap">
            <ProgressRing pct={overall} size={80} />
            <div className="flex-1 min-w-[180px] space-y-1">
              <p className="text-sm text-charcoal">
                <strong>{open.length}</strong> task{open.length === 1 ? '' : 's'} to do ·{' '}
                <strong>{doneThisWeek}</strong> finished this week
              </p>
              <p className="text-sm text-charcoal">
                {streak > 0 ? <>🔥 <strong>{streak}-day</strong> practice streak</> : 'Practise today to start a streak 🔥'}
              </p>
              <div>
                <p className="text-[11px] text-gray-400 mb-1">Practice this week</p>
                <PracticeDots log={allPractice} today={today} days={7} />
              </div>
            </div>
          </div>

          {/* Open tasks */}
          {open.length === 0 ? (
            <div className="card text-center py-10 text-gray-500">
              <p className="text-3xl mb-2">🌟</p>
              <p className="font-medium text-charcoal">Nothing to do right now</p>
              <p className="text-sm">New tasks from your teacher will appear here.</p>
            </div>
          ) : (
            <div className="space-y-4">
              {open.map((t) => (
                <TaskCard key={t.id} task={t} today={today} busy={busyId === t.id} onAct={(b) => act(t, b)} />
              ))}
            </div>
          )}

          {/* What I learnt in class */}
          {notes.length > 0 && (
            <div className="card space-y-3">
              <h2 className="section-title text-base">📖 What you learnt in class</h2>
              <ol className="relative border-l-2 border-teal-100 ml-2 space-y-4">
                {notes.map((n) => (
                  <li key={n.id} className="pl-4 relative">
                    <span className="absolute -left-[7px] top-1 w-3 h-3 rounded-full bg-teal-500" />
                    <p className="text-xs font-semibold text-teal-700">{formatDate(n.date)}</p>
                    <p className="text-sm text-charcoal whitespace-pre-wrap">{n.taught}</p>
                    {(tasksByClass.get(n.classInstanceId) ?? []).length > 0 && (
                      <p className="text-xs text-gray-500 mt-1">
                        Tasks from this class: {(tasksByClass.get(n.classInstanceId) ?? []).map((t) => t.title).join(', ')}
                      </p>
                    )}
                  </li>
                ))}
              </ol>
            </div>
          )}

          {/* Done */}
          {done.length > 0 && (
            <div className="card space-y-2">
              <button onClick={() => setShowDone((v) => !v)} className="text-sm font-semibold text-charcoal w-full text-left">
                ✅ Completed ({done.length}) <span className="text-gray-400 font-normal">{showDone ? '▲' : '▼'}</span>
              </button>
              {showDone && (
                <ul className="divide-y divide-gray-100">
                  {done.map((t) => (
                    <li key={t.id} className="py-2 flex items-center justify-between gap-3">
                      <span className="text-sm text-gray-600 line-through">{t.title}</span>
                      <span className="text-xs text-gray-400">{t.completedAt ? formatDate(t.completedAt.slice(0, 10)) : ''}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function TaskCard({
  task, today, busy, onAct,
}: {
  task: StudentTask;
  today: string;
  busy: boolean;
  onAct: (body: Record<string, unknown>) => void;
}) {
  const p = taskProgress(task);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState(task.studentNote ?? '');
  const practisedToday = task.practiceLog.includes(today);
  const label = task.kind === 'checklist' ? `${p.done}/${p.total} steps`
    : task.kind === 'daily' ? `${p.done}/${p.total} days` : p.complete ? 'Done' : 'Not done yet';

  return (
    <div className="card space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-semibold text-charcoal">{task.title}</p>
          {task.classDate && <p className="text-xs text-gray-400">From your class on {formatDate(task.classDate)}</p>}
        </div>
        <DueChip dueDate={task.dueDate} today={today} complete={p.complete} />
      </div>

      {task.details && <p className="text-sm text-gray-600 whitespace-pre-wrap">{task.details}</p>}

      <div className="space-y-1">
        <div className="flex justify-between text-[11px] text-gray-500">
          <span>{label}</span>
          <span>{p.pct}%</span>
        </div>
        <ProgressBar pct={p.pct} />
      </div>

      {task.kind === 'checklist' && (
        <ul className="space-y-1.5">
          {task.items.map((i) => {
            const checked = task.checkedItemIds.includes(i.id);
            return (
              <li key={i.id}>
                <label className="flex items-start gap-2 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy}
                    onChange={(e) => onAct({ action: 'toggleItem', itemId: i.id, checked: e.target.checked })}
                    className="mt-0.5 h-4 w-4 accent-teal-600"
                  />
                  <span className={checked ? 'line-through text-gray-400' : 'text-charcoal'}>{i.text}</span>
                </label>
              </li>
            );
          })}
        </ul>
      )}

      {task.kind === 'daily' && (
        <div className="space-y-2">
          <button
            onClick={() => onAct({ action: 'practised', done: !practisedToday })}
            disabled={busy}
            className={practisedToday
              ? 'w-full text-sm font-semibold rounded-lg py-2 bg-teal-50 text-teal-700 border border-teal-300'
              : 'btn-primary w-full text-sm'}
          >
            {practisedToday ? '✓ Practised today (tap to undo)' : 'I practised today'}
          </button>
          <div>
            <p className="text-[11px] text-gray-400 mb-1">Last 2 weeks — tap a day this week if you forgot to mark it</p>
            <PracticeDots
              log={task.practiceLog}
              today={today}
              busy={busy}
              onToggle={(date, d) => onAct({ action: 'practised', date, done: d })}
            />
          </div>
        </div>
      )}

      {task.kind === 'once' && (
        <button onClick={() => onAct({ action: 'complete', done: true })} disabled={busy} className="btn-primary w-full text-sm">
          ✓ Mark as done
        </button>
      )}

      <div>
        <button onClick={() => setNoteOpen((v) => !v)} className="text-xs text-teal-700 font-medium">
          {noteOpen ? 'Close' : task.studentNote ? '✎ Your note to your teacher' : '+ Note to your teacher'}
        </button>
        {noteOpen && (
          <div className="mt-1 flex gap-2">
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={1000}
              placeholder="e.g. I found the 3rd line difficult"
              className="input text-sm py-1.5 px-2 flex-1"
            />
            <button
              onClick={() => { onAct({ action: 'note', note }); setNoteOpen(false); }}
              disabled={busy}
              className="btn-secondary text-xs px-3"
            >
              Save
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
