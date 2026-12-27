/**
 * Custom tasks the teacher gives a student, and "what I taught" class notes.
 * Pure helpers shared by the server and both pages (no Firebase here).
 *
 * A task is one of:
 *  - checklist: a list of steps the student ticks off
 *  - daily:     practise every day — the student marks each day; done after targetDays days
 *  - once:      a single thing to finish
 */

export type TaskKind = 'checklist' | 'daily' | 'once';

export interface TaskItem {
  id: string;
  text: string;
}

export interface StudentTask {
  id: string;
  studentId: string;
  teacherId: string;
  title: string;
  details: string | null;
  kind: TaskKind;
  items: TaskItem[];
  targetDays: number | null;
  dueDate: string | null;          // YYYY-MM-DD
  classInstanceId: string | null;  // the class it was given in, if any
  classDate: string | null;
  checkedItemIds: string[];
  practiceLog: string[];           // YYYY-MM-DD days the student practised
  done: boolean;
  completedAt: string | null;
  studentNote: string | null;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ClassNote {
  id: string;                      // = classInstanceId
  classInstanceId: string;
  studentIds: string[];
  date: string;                    // YYYY-MM-DD
  taught: string;
  teacherId: string;
  updatedAt: string;
}

export function istToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86_400_000);
}

export interface TaskProgress {
  done: number;
  total: number;
  pct: number;
  complete: boolean;
}

export function taskProgress(t: Pick<StudentTask, 'kind' | 'items' | 'checkedItemIds' | 'targetDays' | 'practiceLog' | 'done'>): TaskProgress {
  let done: number;
  let total: number;
  if (t.kind === 'checklist' && t.items.length > 0) {
    const ids = new Set(t.items.map((i) => i.id));
    done = new Set(t.checkedItemIds.filter((id) => ids.has(id))).size;
    total = t.items.length;
  } else if (t.kind === 'daily') {
    done = new Set(t.practiceLog).size;
    total = Math.max(1, t.targetDays ?? 7);
  } else {
    done = t.done ? 1 : 0;
    total = 1;
  }
  const complete = t.done || done >= total;
  return { done: Math.min(done, total), total, pct: complete ? 100 : Math.round((Math.min(done, total) / total) * 100), complete };
}

/** Days in a row (ending today, or yesterday if today isn't marked yet) with practice or a finished task. */
export function practiceStreak(tasks: StudentTask[], today: string): number {
  const days = new Set<string>();
  for (const t of tasks) {
    t.practiceLog.forEach((d) => days.add(d));
    if (t.completedAt) days.add(t.completedAt.slice(0, 10));
  }
  let day = days.has(today) ? today : addDays(today, -1);
  let streak = 0;
  while (days.has(day)) {
    streak++;
    day = addDays(day, -1);
  }
  return streak;
}

export function dueLabel(dueDate: string | null, today: string, complete: boolean): { text: string; tone: 'muted' | 'ok' | 'soon' | 'late' } | null {
  if (!dueDate) return null;
  if (complete) return { text: 'Done', tone: 'ok' };
  const d = daysBetween(today, dueDate);
  if (d < 0) return { text: `${-d} day${d === -1 ? '' : 's'} overdue`, tone: 'late' };
  if (d === 0) return { text: 'Due today', tone: 'soon' };
  if (d === 1) return { text: 'Due tomorrow', tone: 'soon' };
  if (d <= 3) return { text: `Due in ${d} days`, tone: 'soon' };
  return { text: `Due ${new Date(`${dueDate}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`, tone: 'muted' };
}

/** Normalise a stored task document. */
export function toTask(raw: Record<string, unknown> & { id: string }): StudentTask {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  const kind = raw.kind === 'daily' || raw.kind === 'checklist' ? raw.kind : 'once';
  return {
    id: raw.id,
    studentId: String(raw.studentId ?? ''),
    teacherId: String(raw.teacherId ?? ''),
    title: String(raw.title ?? 'Task'),
    details: str(raw.details),
    kind,
    items: Array.isArray(raw.items)
      ? (raw.items as Record<string, unknown>[]).map((i) => ({ id: String(i.id), text: String(i.text ?? '') })).filter((i) => i.text)
      : [],
    targetDays: typeof raw.targetDays === 'number' ? raw.targetDays : null,
    dueDate: str(raw.dueDate),
    classInstanceId: str(raw.classInstanceId),
    classDate: str(raw.classDate),
    checkedItemIds: arr(raw.checkedItemIds),
    practiceLog: arr(raw.practiceLog),
    done: raw.done === true,
    completedAt: str(raw.completedAt),
    studentNote: str(raw.studentNote),
    archived: raw.archived === true,
    createdAt: String(raw.createdAt ?? ''),
    updatedAt: String(raw.updatedAt ?? raw.createdAt ?? ''),
  };
}
