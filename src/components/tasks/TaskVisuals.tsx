/**
 * Small visual pieces for tasks, shared by the student and teacher pages:
 * progress ring, progress bar, due-date chip and a practice-day calendar.
 */

'use client';

import { addDays, dueLabel } from '@/lib/tasks/tasks';

export function ProgressRing({ pct, size = 64, label }: { pct: number; size?: number; label?: string }) {
  const stroke = Math.max(5, Math.round(size / 10));
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <div className="relative inline-flex items-center justify-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#e5e7eb" strokeWidth={stroke} />
        <circle
          cx={size / 2} cy={size / 2} r={r} fill="none"
          stroke={clamped >= 100 ? '#16a34a' : '#0d9488'} strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - clamped / 100)}
          style={{ transition: 'stroke-dashoffset 0.5s ease' }}
        />
      </svg>
      <span className="absolute text-xs font-bold text-charcoal">{label ?? `${clamped}%`}</span>
    </div>
  );
}

export function ProgressBar({ pct }: { pct: number }) {
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <div className="w-full h-2 bg-gray-100 rounded-full overflow-hidden">
      <div
        className={`h-full rounded-full ${clamped >= 100 ? 'bg-green-500' : 'bg-teal-500'}`}
        style={{ width: `${clamped}%`, transition: 'width 0.4s ease' }}
      />
    </div>
  );
}

const TONE: Record<string, string> = {
  muted: 'bg-gray-100 text-gray-600',
  ok: 'bg-green-100 text-green-700',
  soon: 'bg-amber-100 text-amber-800',
  late: 'bg-red-100 text-red-700',
};

export function DueChip({ dueDate, today, complete }: { dueDate: string | null; today: string; complete: boolean }) {
  const d = dueLabel(dueDate, today, complete);
  if (!d) return null;
  return <span className={`text-[11px] font-semibold rounded-full px-2 py-0.5 ${TONE[d.tone]}`}>{d.text}</span>;
}

/**
 * The last `days` days as dots: filled when practised. Days within the last
 * week can be tapped to mark/unmark (when onToggle is given).
 */
export function PracticeDots({
  log, today, days = 14, onToggle, busy,
}: {
  log: string[];
  today: string;
  days?: number;
  onToggle?: (date: string, done: boolean) => void;
  busy?: boolean;
}) {
  const set = new Set(log);
  const list = Array.from({ length: days }, (_, i) => addDays(today, i - days + 1));
  const weekAgo = addDays(today, -7);
  return (
    <div className="flex items-end gap-1 flex-wrap">
      {list.map((d) => {
        const done = set.has(d);
        const editable = !!onToggle && d >= weekAgo;
        const dow = new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'narrow', timeZone: 'UTC' });
        return (
          <button
            key={d}
            type="button"
            disabled={!editable || busy}
            onClick={() => onToggle?.(d, !done)}
            title={`${d}${done ? ' — practised' : ''}`}
            className="flex flex-col items-center gap-0.5 disabled:cursor-default"
          >
            <span
              className={`block w-5 h-5 rounded-md border ${
                done ? 'bg-teal-500 border-teal-500' : 'bg-white border-gray-200'
              } ${d === today ? 'ring-2 ring-offset-1 ring-teal-300' : ''} ${editable && !busy ? 'hover:border-teal-400' : ''}`}
            />
            <span className="text-[9px] text-gray-400">{dow}</span>
          </button>
        );
      })}
    </div>
  );
}
