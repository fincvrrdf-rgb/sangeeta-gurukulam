/**
 * Teacher: give a task to one or more students — a checklist of steps, daily
 * practice for N days, or a one-off — with an optional due date and notes.
 * Used on the Tasks page and on a class row (then linked to that class).
 */

'use client';

import { useState } from 'react';
import type { TaskKind } from '@/lib/tasks/tasks';

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

export function TaskForm({
  students, defaultStudentIds, classInstanceId, classDate, apiFetch, onCreated, onCancel,
}: {
  students: { id: string; name: string }[];
  defaultStudentIds?: string[];
  classInstanceId?: string;
  classDate?: string;
  apiFetch: ApiFetch;
  onCreated: () => void | Promise<void>;
  onCancel?: () => void;
}) {
  const [selected, setSelected] = useState<string[]>(defaultStudentIds ?? (students.length === 1 ? [students[0].id] : []));
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<TaskKind>('daily');
  const [steps, setSteps] = useState('');
  const [days, setDays] = useState('7');
  const [dueDate, setDueDate] = useState('');
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  async function submit() {
    if (!selected.length) return setErr('Pick a student');
    if (!title.trim()) return setErr('Give the task a title');
    const items = steps.split('\n').map((s) => s.trim()).filter(Boolean);
    if (kind === 'checklist' && items.length === 0) return setErr('Add at least one step (one per line)');
    setBusy(true);
    setErr(null);
    try {
      const res = await apiFetch('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          studentIds: selected,
          title: title.trim(),
          details: details.trim() || undefined,
          kind,
          items: kind === 'checklist' ? items : undefined,
          targetDays: kind === 'daily' ? Math.max(1, Math.round(Number(days) || 7)) : undefined,
          dueDate: dueDate || undefined,
          classInstanceId,
          classDate,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? 'Could not save the task');
      setTitle(''); setSteps(''); setDetails(''); setDueDate('');
      await onCreated();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save the task');
    } finally {
      setBusy(false);
    }
  }

  const KINDS: { value: TaskKind; label: string; hint: string }[] = [
    { value: 'daily', label: 'Practise daily', hint: 'They mark each day they practise' },
    { value: 'checklist', label: 'Steps to tick', hint: 'A list they tick off' },
    { value: 'once', label: 'One-off', hint: 'One thing to finish' },
  ];

  return (
    <div className="space-y-3 bg-gray-50 rounded-lg px-3 py-3">
      {students.length > 1 && (
        <div>
          <p className="text-xs font-medium text-gray-600 mb-1.5">For</p>
          <div className="flex flex-wrap gap-1.5">
            {students.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => toggle(s.id)}
                aria-pressed={selected.includes(s.id)}
                className={`text-xs px-2.5 py-1 rounded-lg border ${
                  selected.includes(s.id) ? 'bg-teal-600 text-white border-teal-600' : 'bg-white border-gray-300 text-gray-600'
                }`}
              >
                {s.name}
              </button>
            ))}
          </div>
        </div>
      )}
      <label className="block text-xs text-gray-600">
        Task
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200}
          placeholder="e.g. Sarali varisai 1–5 in three speeds" className="input text-sm py-1.5 px-2 mt-1 w-full" />
      </label>
      <div className="flex flex-wrap gap-1.5">
        {KINDS.map((k) => (
          <button
            key={k.value}
            type="button"
            onClick={() => setKind(k.value)}
            title={k.hint}
            className={`text-xs px-2.5 py-1 rounded-lg border ${
              kind === k.value ? 'bg-teal-600 text-white border-teal-600' : 'bg-white border-gray-300 text-gray-600'
            }`}
          >
            {k.label}
          </button>
        ))}
      </div>
      {kind === 'checklist' && (
        <label className="block text-xs text-gray-600">
          Steps (one per line)
          <textarea value={steps} onChange={(e) => setSteps(e.target.value)} rows={4}
            placeholder={'Learn the pallavi\nLearn the anupallavi\nSing it with the tanpura'}
            className="input text-sm py-1.5 px-2 mt-1 w-full resize-y" />
        </label>
      )}
      <div className="flex items-end gap-3 flex-wrap">
        {kind === 'daily' && (
          <label className="text-xs text-gray-600">
            Days to practise
            <input type="number" min={1} max={366} value={days} onChange={(e) => setDays(e.target.value)}
              className="input text-sm py-1 px-2 w-20 mt-1 block" />
          </label>
        )}
        <label className="text-xs text-gray-600">
          Due date (optional)
          <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="input text-sm py-1 px-2 mt-1 block" />
        </label>
      </div>
      <label className="block text-xs text-gray-600">
        Notes, lyrics or instructions (optional)
        <textarea value={details} onChange={(e) => setDetails(e.target.value)} rows={3} maxLength={3000}
          className="input text-sm py-1.5 px-2 mt-1 w-full resize-y" />
      </label>
      <div className="flex items-center gap-2">
        <button onClick={submit} disabled={busy} className="btn-primary text-xs px-3 py-1.5">
          {busy ? 'Saving…' : 'Give task'}
        </button>
        {onCancel && <button onClick={onCancel} className="text-xs text-gray-500">Cancel</button>}
        {err && <span className="text-xs text-red-600">{err}</span>}
      </div>
    </div>
  );
}
