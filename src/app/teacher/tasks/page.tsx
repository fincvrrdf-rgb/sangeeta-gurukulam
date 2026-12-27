/**
 * Teacher — Tasks (/teacher/tasks)
 *
 * Give students custom tasks and follow their progress: per student, an
 * overall progress ring and practice streak, each task's progress, practice
 * days and the student's note, plus the latest "what I taught" class notes.
 */

'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useAuthContext } from '@/components/layout/AuthProvider';
import { TaskForm } from '@/components/tasks/TaskForm';
import { DueChip, PracticeDots, ProgressBar, ProgressRing } from '@/components/tasks/TaskVisuals';
import { istToday, practiceStreak, taskProgress, type ClassNote, type StudentTask } from '@/lib/tasks/tasks';

interface StudentOption { id: string; name: string }

function formatDate(d: string): string {
  return new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

export default function TeacherTasksPage() {
  const { user, apiFetch } = useAuthContext();
  const [students, setStudents] = useState<StudentOption[]>([]);
  const [tasks, setTasks] = useState<StudentTask[]>([]);
  const [notes, setNotes] = useState<ClassNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const today = istToday();

  const load = useCallback(async () => {
    try {
      const [s, t, n] = await Promise.all([
        apiFetch('/api/students').then((r) => r.json()),
        apiFetch('/api/tasks').then(async (r) => {
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error ?? `Could not load tasks (${r.status})`);
          return d;
        }),
        apiFetch('/api/class-notes').then((r) => (r.ok ? r.json() : { notes: [] })),
      ]);
      setStudents(((s.students ?? []) as { id: string; name: string }[])
        .filter((x) => !x.id.endsWith('_dependent'))
        .map((x) => ({ id: x.id, name: x.name })));
      setTasks(t.tasks ?? []);
      setNotes(n.notes ?? []);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load tasks.');
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => { if (user) load(); }, [user, load]);

  async function archive(t: StudentTask) {
    await apiFetch(`/api/tasks/${t.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'archive', archived: true }),
    });
    await load();
  }
  async function remove(t: StudentTask) {
    if (!confirm(`Delete “${t.title}”?`)) return;
    await apiFetch(`/api/tasks/${t.id}`, { method: 'DELETE' });
    await load();
  }

  return (
    <div className="max-w-3xl mx-auto px-4 py-8 space-y-6">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="font-heading text-2xl font-bold text-charcoal">Tasks</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            Give custom tasks and see each student&apos;s progress. To note what you taught, use{' '}
            <Link href="/teacher/classes" className="text-teal-700 underline">📝 Taught &amp; tasks</Link> on a class.
          </p>
        </div>
        <button onClick={() => setAdding((v) => !v)} className="btn-primary text-sm">
          {adding ? 'Close' : '+ Give a task'}
        </button>
      </div>

      {error && <div className="card border-red-300 bg-red-50 text-red-800 text-sm">{error}</div>}
      {adding && (
        <TaskForm
          students={students}
          apiFetch={apiFetch}
          onCreated={async () => { setAdding(false); await load(); }}
          onCancel={() => setAdding(false)}
        />
      )}

      {loading ? (
        <div className="card animate-pulse h-32" />
      ) : students.length === 0 ? (
        <div className="card text-sm text-gray-500 text-center py-10">No students yet.</div>
      ) : (
        students.map((s) => {
          const mine = tasks.filter((t) => t.studentId === s.id);
          const open = mine.filter((t) => !taskProgress(t).complete);
          const done = mine.filter((t) => taskProgress(t).complete);
          const pct = open.length ? Math.round(open.reduce((a, t) => a + taskProgress(t).pct, 0) / open.length) : mine.length ? 100 : 0;
          const streak = practiceStreak(mine, today);
          const myNotes = notes.filter((n) => n.studentIds.includes(s.id)).slice(0, 3);
          return (
            <div key={s.id} className="card p-0 overflow-hidden">
              <div className="px-4 py-3 flex items-center gap-4 border-b border-gray-100">
                <ProgressRing pct={pct} size={52} />
                <div className="flex-1 min-w-0">
                  <h3 className="font-semibold text-charcoal">{s.name}</h3>
                  <p className="text-xs text-gray-500">
                    {open.length} open · {done.length} done{streak > 0 ? ` · 🔥 ${streak}-day streak` : ''}
                  </p>
                </div>
              </div>
              {mine.length === 0 ? (
                <p className="px-4 py-4 text-sm text-gray-400">No tasks yet.</p>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {[...open, ...done].map((t) => {
                    const p = taskProgress(t);
                    return (
                      <li key={t.id} className="px-4 py-3 space-y-2">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className={`text-sm font-medium ${p.complete ? 'text-gray-400 line-through' : 'text-charcoal'}`}>{t.title}</p>
                            <p className="text-[11px] text-gray-400">
                              {t.kind === 'daily' ? `Practise ${t.targetDays ?? 7} days` : t.kind === 'checklist' ? `${t.items.length} steps` : 'One-off'}
                              {t.classDate ? ` · from class on ${formatDate(t.classDate)}` : ''}
                            </p>
                          </div>
                          <div className="flex items-center gap-2 flex-shrink-0">
                            <DueChip dueDate={t.dueDate} today={today} complete={p.complete} />
                            <button onClick={() => archive(t)} className="text-[11px] text-gray-400 hover:text-gray-600">Hide</button>
                            <button onClick={() => remove(t)} className="text-[11px] text-red-400 hover:text-red-600">Delete</button>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <div className="flex-1"><ProgressBar pct={p.pct} /></div>
                          <span className="text-[11px] text-gray-500 w-16 text-right">
                            {t.kind === 'checklist' ? `${p.done}/${p.total}` : t.kind === 'daily' ? `${p.done}/${p.total} d` : p.complete ? 'Done' : '—'}
                          </span>
                        </div>
                        {t.kind === 'daily' && <PracticeDots log={t.practiceLog} today={today} />}
                        {t.kind === 'checklist' && (
                          <ul className="text-xs text-gray-600 space-y-0.5">
                            {t.items.map((i) => (
                              <li key={i.id}>{t.checkedItemIds.includes(i.id) ? '✅' : '⬜'} {i.text}</li>
                            ))}
                          </ul>
                        )}
                        {t.studentNote && (
                          <p className="text-xs bg-amber-50 border border-amber-200 rounded-md px-2 py-1 text-amber-900">
                            💬 {t.studentNote}
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {myNotes.length > 0 && (
                <div className="px-4 py-3 bg-gray-50 border-t border-gray-100 space-y-1">
                  <p className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide">What you taught</p>
                  {myNotes.map((n) => (
                    <p key={n.id} className="text-xs text-gray-600">
                      <span className="font-semibold">{formatDate(n.date)}:</span> {n.taught}
                    </p>
                  ))}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
