/**
 * Classes — /teacher/classes
 *
 * Top: upcoming classes (each student's own, group and extra classes) with
 * Join (records the teacher's join time), Copy / WhatsApp share of the class
 * details, and "+ Add class" for an extra class or a group of students.
 * Below: one attendance table per student, filled in automatically when the
 * student clicks Join and editable inline, with their Meet link and schedule.
 */

'use client';

import { useEffect, useState } from 'react';
import { useAuthContext } from '@/components/layout/AuthProvider';
import { DAY_LABELS, describeSchedule, type StudentSchedule } from '@/lib/classes/student-schedule';
import { mergeSameLessons } from '@/lib/classes/merge-lessons';
import { TaskForm } from '@/components/tasks/TaskForm';

interface StudentAttendance {
  studentId: string;
  name: string;
  status: string | null;
  joinedAt: string | null;
  lateByMinutes: number;
  durationMinutes: number | null;
  scheduledMinutes: number | null;
  start: string | null;
  end: string | null;
  viaLink: boolean;
  notes: string;
  recordInstanceId: string;
}

interface StudentInfo {
  studentId: string;
  name: string;
  batch: string;
  schedule: StudentSchedule | null;
  meetLink: string | null;
  effectiveLink: string | null;
  batchBandId: string;
  phone: string;
  guardianName: string;
  billingRegion: string;
}

interface BatchOption {
  id: string;
  code: string;
}

interface ClassJoins {
  key: string;
  instanceId: string;
  copyIds?: string[];
  kind: 'regular' | 'extra';
  isGroup: boolean;
  batch: string;
  date: string;
  start: string;
  end: string;
  upcoming: boolean;
  cancelled: boolean;
  cancellationReason: string | null;
  meetLink: string | null;
  note: string | null;
  movedFrom: string | null;
  teacherJoinedAt: string | null;
  enrolled: number;
  students: StudentAttendance[];
}

const BATCH_COLORS: Record<string, string> = {
  A: 'bg-amber-100 text-amber-800',
  B: 'bg-orange-100 text-orange-800',
  C: 'bg-teal-100 text-teal-800',
  D: 'bg-purple-100 text-purple-800',
};

const DEFAULT_SCHEDULE = [
  { batchBandCode: 'A', dayOfWeek: [1, 3], start: '05:30', end: '06:30' },
  { batchBandCode: 'B', dayOfWeek: [1, 3], start: '16:30', end: '17:30' },
  { batchBandCode: 'C', dayOfWeek: [2, 4], start: '05:30', end: '06:30' },
  { batchBandCode: 'D', dayOfWeek: [2, 4], start: '16:30', end: '17:30' },
] as const;

function istTime(iso: string): string {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('en-IN', {
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
  });
}

function formatDay(date: string): string {
  const fmt = (offset: number) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + offset * 86_400_000));
  if (date === fmt(0)) return 'Today';
  if (date === fmt(-1)) return 'Yesterday';
  return new Date(date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short' });
}

const STATUS_OPTIONS: { value: string; label: string }[] = [
  { value: 'attended', label: 'Attended' },
  { value: 'late', label: 'Late' },
  { value: 'absent', label: 'Absent' },
  { value: 'notified_absence', label: 'Excused' },
  { value: 'teacher_cancelled', label: 'Cancelled' },
];

const PRESENT = new Set(['attended', 'late']);

/** "3 min after you" / "2 min before you" / "same time as you" */
function relativeToTeacher(studentAt: string, teacherAt: string): string {
  const diff = Math.round((new Date(studentAt).getTime() - new Date(teacherAt).getTime()) / 60000);
  if (diff === 0) return 'same time as you';
  return diff > 0 ? `${diff} min after you` : `${-diff} min before you`;
}

function classLengthMinutes(c: ClassJoins): number {
  const ms = new Date(c.end).getTime() - new Date(c.start).getTime();
  return ms > 0 ? Math.round(ms / 60000) : 60;
}

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

function StudentRow({
  cls,
  student,
  apiFetch,
  onSaved,
  onClassChanged,
}: {
  cls: ClassJoins;
  student: StudentAttendance;
  apiFetch: ApiFetch;
  onSaved: (updated: StudentAttendance) => void;
  onClassChanged: () => Promise<void>;
}) {
  const [editingClass, setEditingClass] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [status, setStatus] = useState(student.status ?? '');
  const [minutes, setMinutes] = useState(student.durationMinutes != null ? String(student.durationMinutes) : '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const dirty =
    status !== (student.status ?? '') ||
    minutes !== (student.durationMinutes != null ? String(student.durationMinutes) : '');

  async function save() {
    // Entering minutes without a status means they attended
    const finalStatus = status || (minutes ? 'attended' : '');
    if (!finalStatus) return;
    setSaving(true);
    setErr(null);
    try {
      // A scheduled day with no class yet: create it first
      let classInstanceId = student.recordInstanceId;
      if (!classInstanceId) {
        const er = await apiFetch('/api/classes/ensure', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ studentId: student.studentId, date: cls.date }),
        });
        const ej = await er.json().catch(() => ({}));
        if (!er.ok || !ej.instanceId) throw new Error(ej.error ?? 'Could not create the class');
        classInstanceId = ej.instanceId as string;
      }
      const res = await apiFetch('/api/attendance/mark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          studentId: student.studentId,
          classInstanceId,
          status: finalStatus,
          lateByMinutes: finalStatus === 'late' ? student.lateByMinutes : 0,
          durationMinutes: minutes === '' ? null : Math.max(0, Math.round(Number(minutes))),
          notes: student.notes,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? 'Could not save');
      setStatus(finalStatus);
      onSaved({
        ...student,
        status: finalStatus,
        durationMinutes: minutes === '' ? null : Math.max(0, Math.round(Number(minutes))),
        viaLink: false,
        recordInstanceId: classInstanceId,
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
    <tr className="align-middle">
      <td className="px-3 py-2 whitespace-nowrap">
        <p className="text-sm text-charcoal">
          {formatDay(cls.date)}
          {cls.kind === 'extra' && <span className="ml-1.5 badge badge-info">{cls.isGroup ? 'Group' : 'Extra'}</span>}
        </p>
        <p className="text-xs text-gray-400">{istTime(student.start ?? cls.start)} – {istTime(student.end ?? cls.end)}</p>
        {cls.movedFrom && <p className="text-[11px] text-gray-400">moved from {formatDay(cls.movedFrom)}</p>}
        <button
          onClick={() => setEditingClass((v) => !v)}
          className="mt-1 text-[11px] font-medium text-teal-700 border border-teal-300 rounded-md px-1.5 py-0.5 hover:bg-teal-50"
        >
          {editingClass ? 'Close' : '✎ Change date / time'}
        </button>
        <button
          onClick={() => setNotesOpen((v) => !v)}
          className="mt-1 ml-1 text-[11px] font-medium text-indigo-700 border border-indigo-300 rounded-md px-1.5 py-0.5 hover:bg-indigo-50"
        >
          {notesOpen ? 'Close' : '📝 Taught & tasks'}
        </button>
      </td>
      <td className="px-3 py-2 whitespace-nowrap text-sm text-gray-600 tabular-nums">
        {cls.teacherJoinedAt ? istTime(cls.teacherJoinedAt) : <span className="text-gray-300">—</span>}
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        {student.joinedAt ? (
          <>
            <p className="text-sm text-gray-600 tabular-nums">{istTime(student.joinedAt)}</p>
            {cls.teacherJoinedAt && (
              <p className="text-[11px] text-gray-400">{relativeToTeacher(student.joinedAt, cls.teacherJoinedAt)}</p>
            )}
          </>
        ) : student.status === null ? (
          <span className="text-xs text-orange-600">Not recorded</span>
        ) : (
          <span className="text-xs text-gray-400">Marked by you</span>
        )}
      </td>
      <td className="px-3 py-2">
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="input text-xs py-1 px-2 w-28"
          aria-label={`Attendance for ${student.name}`}
        >
          <option value="">—</option>
          {status && !STATUS_OPTIONS.some((o) => o.value === status) && (
            <option value={status}>{status.replace(/_/g, ' ')}</option>
          )}
          {STATUS_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </td>
      <td className="px-3 py-2">
        <div className="flex items-center gap-1">
          <input
            type="number"
            min={0}
            max={600}
            inputMode="numeric"
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
            placeholder={String(student.scheduledMinutes ?? classLengthMinutes(cls))}
            className="input text-xs py-1 px-2 w-16"
            aria-label={`Minutes taught to ${student.name}`}
          />
          <span className="text-xs text-gray-400">min</span>
        </div>
      </td>
      <td className="px-3 py-2 text-right">
        <button
          onClick={save}
          disabled={!dirty || saving || (!status && !minutes)}
          className="text-xs font-semibold px-2.5 py-1 rounded-lg border border-teal-400 text-teal-700 hover:bg-teal-50 disabled:opacity-30 disabled:cursor-default"
        >
          {saving ? '…' : 'Save'}
        </button>
        {err && <p className="text-[11px] text-red-600 mt-0.5">{err}</p>}
      </td>
    </tr>
    {notesOpen && (
      <tr>
        <td colSpan={6} className="px-3 pb-3">
          <ClassNotesEditor cls={cls} student={student} apiFetch={apiFetch} />
        </td>
      </tr>
    )}
    {editingClass && (
      <tr>
        <td colSpan={6} className="px-3 pb-3">
          <ClassEditor
            cls={cls}
            student={student}
            apiFetch={apiFetch}
            onSaved={async () => {
              setEditingClass(false);
              await onClassChanged();
            }}
          />
        </td>
      </tr>
    )}
    </>
  );
}

/** "What I taught today" for a class, plus tasks given in that class. */
function ClassNotesEditor({ cls, student, apiFetch }: { cls: ClassJoins; student: StudentAttendance; apiFetch: ApiFetch }) {
  const [instanceId, setInstanceId] = useState(student.recordInstanceId || cls.instanceId || '');
  const [taught, setTaught] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [taskAdded, setTaskAdded] = useState(0);
  const studentIds = cls.students.length ? cls.students.map((st) => st.studentId) : [student.studentId];

  useEffect(() => {
    if (!instanceId) { setLoaded(true); return; }
    apiFetch(`/api/class-notes?classInstanceId=${encodeURIComponent(instanceId)}`)
      .then((r) => (r.ok ? r.json() : { notes: [] }))
      .then((d) => { setTaught(d.notes?.[0]?.taught ?? ''); setLoaded(true); })
      .catch(() => setLoaded(true));
  }, [instanceId, apiFetch]);

  async function ensureInstance(): Promise<string> {
    if (instanceId) return instanceId;
    const er = await apiFetch('/api/classes/ensure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: student.studentId, date: cls.date }),
    });
    const ej = await er.json().catch(() => ({}));
    if (!er.ok || !ej.instanceId) throw new Error(ej.error ?? 'Could not create the class');
    setInstanceId(ej.instanceId);
    return ej.instanceId as string;
  }

  async function save() {
    setSaving(true);
    setMsg(null);
    try {
      const id = await ensureInstance();
      const res = await apiFetch('/api/class-notes', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ classInstanceId: id, studentIds, date: cls.date, taught }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? 'Could not save');
      setMsg({ ok: true, text: taught.trim() ? 'Saved — the student can see it in My Tasks.' : 'Note removed.' });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Could not save' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3 bg-indigo-50/40 border border-indigo-100 rounded-lg px-3 py-3">
      <label className="block text-xs font-medium text-gray-700">
        What I taught in this class ({formatDay(cls.date)})
        <textarea
          value={taught}
          onChange={(e) => setTaught(e.target.value)}
          disabled={!loaded}
          rows={3}
          maxLength={4000}
          placeholder="e.g. Started Geetham 1 (Sri Gananatha) — pallavi and first charanam; corrected Ri in Mayamalavagowla"
          className="input text-sm py-1.5 px-2 mt-1 w-full resize-y"
        />
      </label>
      <div className="flex items-center gap-2">
        <button onClick={save} disabled={saving || !loaded} className="btn-primary text-xs px-3 py-1.5">
          {saving ? 'Saving…' : 'Save note'}
        </button>
        {msg && <span className={`text-xs ${msg.ok ? 'text-green-700' : 'text-red-600'}`}>{msg.text}</span>}
      </div>
      <div className="pt-1 border-t border-indigo-100">
        <p className="text-xs font-medium text-gray-700 mb-1.5">
          Give a task from this class{taskAdded ? ` · ${taskAdded} added ✓` : ''}
        </p>
        {instanceId ? (
          <TaskForm
            students={cls.students.map((st) => ({ id: st.studentId, name: st.name }))}
            defaultStudentIds={[student.studentId]}
            classInstanceId={instanceId}
            classDate={cls.date}
            apiFetch={apiFetch}
            onCreated={() => setTaskAdded((n) => n + 1)}
          />
        ) : (
          <p className="text-xs text-gray-500">Save a note first to give tasks for this class.</p>
        )}
      </div>
    </div>
  );
}

/** Change the day / time / length of a class (e.g. it was taken on a different day). */
function ClassEditor({
  cls,
  student,
  apiFetch,
  onSaved,
}: {
  cls: ClassJoins;
  student: StudentAttendance;
  apiFetch: ApiFetch;
  onSaved: () => Promise<void>;
}) {
  const startIso = student.start ?? cls.start;
  const endIso = student.end ?? cls.end;
  const hhmm = (iso: string) =>
    new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
  const [date, setDate] = useState(cls.date);
  const [start, setStart] = useState(startIso ? hhmm(startIso) : '05:00');
  const [minutes, setMinutes] = useState(
    String(Math.max(5, Math.round((new Date(endIso).getTime() - new Date(startIso).getTime()) / 60000)) || 30),
  );
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setErr(null);
    try {
      // A scheduled day with no class yet: create it first
      let instanceId = student.recordInstanceId || cls.instanceId;
      if (!instanceId) {
        const er = await apiFetch('/api/classes/ensure', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ studentId: student.studentId, date: cls.date }),
        });
        const ej = await er.json().catch(() => ({}));
        if (!er.ok || !ej.instanceId) throw new Error(ej.error ?? 'Could not create the class');
        instanceId = ej.instanceId as string;
      }
      const [h, m] = start.split(':').map(Number);
      const endTotal = Math.min(h * 60 + m + Math.max(5, Math.round(Number(minutes) || 30)), 23 * 60 + 59);
      const end = `${String(Math.floor(endTotal / 60)).padStart(2, '0')}:${String(endTotal % 60).padStart(2, '0')}`;
      const res = await apiFetch(`/api/classes/instances/${instanceId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scheduledStartTime: `${date}T${start}:00+05:30`,
          scheduledEndTime: `${date}T${end}:00+05:30`,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? 'Could not update the class');
      // Other copies of this same class would stay behind at the old time
      for (const id of cls.copyIds ?? []) {
        if (id === instanceId) continue;
        await apiFetch(`/api/classes/instances/${id}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'Duplicate of a class that was moved' }),
        });
      }
      await onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not update the class');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex items-end gap-3 flex-wrap bg-gray-50 rounded-lg px-3 py-2">
      <label className="text-xs text-gray-600">
        Day taken
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="input text-sm py-1 px-2 mt-1 block" />
      </label>
      <label className="text-xs text-gray-600">
        Start
        <input type="time" value={start} onChange={(e) => setStart(e.target.value)} className="input text-sm py-1 px-2 w-28 mt-1 block" />
      </label>
      <label className="text-xs text-gray-600">
        Length (min)
        <input type="number" min={5} max={300} value={minutes} onChange={(e) => setMinutes(e.target.value)} className="input text-sm py-1 px-2 w-20 mt-1 block" />
      </label>
      <button onClick={save} disabled={saving} className="btn-primary text-xs px-3 py-1.5">
        {saving ? 'Saving…' : 'Save class'}
      </button>
      {cls.isGroup && <p className="text-[11px] text-gray-500 w-full">This changes the class for everyone in the group.</p>}
      {err && <p className="text-xs text-red-600 w-full">{err}</p>}
    </div>
  );
}

const fmtMinutes = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60 ? `${m % 60}m` : ''}`.trim() : `${m}m`);

interface StudentSheet {
  studentId: string;
  name: string;
  batch: string;
  schedule: StudentSchedule | null;
  meetLink: string | null;
  effectiveLink: string | null;
  info: StudentInfo | null;
  rows: { cls: ClassJoins; student: StudentAttendance }[];
}

function StudentTable({
  sheet,
  batches,
  apiFetch,
  onStudentSaved,
  onScheduleSaved,
}: {
  sheet: StudentSheet;
  batches: BatchOption[];
  apiFetch: ApiFetch;
  onStudentSaved: (classKey: string, updated: StudentAttendance) => void;
  onScheduleSaved: () => Promise<void>;
}) {
  const present = sheet.rows.filter((r) => r.student.status && PRESENT.has(r.student.status));
  const minutes = present.reduce((sum, r) => sum + (r.student.durationMinutes ?? r.student.scheduledMinutes ?? 0), 0);
  const untimed = present.filter((r) => r.student.durationMinutes == null && r.student.scheduledMinutes == null).length;
  const [editing, setEditing] = useState(false);
  const [editingStudent, setEditingStudent] = useState(false);
  const unrecorded = sheet.rows.filter((r) => r.student.status === null).length;
  const held = sheet.rows.filter((r) => r.student.status !== 'teacher_cancelled').length;
  const cancelledCount = sheet.rows.length - held;

  return (
    <div className="card p-0 overflow-hidden">
      <div className="px-4 py-3 flex items-center justify-between gap-3 flex-wrap border-b border-gray-100">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <h3 className="font-semibold text-charcoal">{sheet.name}</h3>
            <span className={`badge ${BATCH_COLORS[sheet.batch] ?? 'badge-neutral'}`}>Batch {sheet.batch}</span>
            {sheet.info && (
              <button onClick={() => setEditingStudent((v) => !v)} className="text-xs text-teal-600 hover:text-teal-800 font-medium">
                {editingStudent ? 'Close' : 'Edit / delete student'}
              </button>
            )}
          </div>
          <p className="text-xs text-gray-500">
            {sheet.schedule ? describeSchedule(sheet.schedule) : 'Batch schedule'}{' '}
            <button onClick={() => setEditing((v) => !v)} className="text-teal-600 hover:text-teal-800 font-medium ml-1">
              {editing ? 'Close' : 'Edit schedule'}
            </button>
          </p>
          <MeetLinkLine sheet={sheet} apiFetch={apiFetch} onSaved={onScheduleSaved} />
          {/* Remounts (refreshes) when attendance or minutes change */}
          <PaymentLine key={`${sheet.studentId}|${present.length}|${minutes}`} studentId={sheet.studentId} apiFetch={apiFetch} />
        </div>
        <p className="text-sm text-charcoal">
          <span className="font-semibold">{present.length}</span>
          <span className="text-gray-400"> / {held} classes · </span>
          <span className="font-semibold">{fmtMinutes(minutes)}</span>
          <span className="text-gray-400"> taught</span>
          {untimed > 0 && <span className="block text-[11px] text-gray-400 text-right">{untimed} without minutes</span>}
          {unrecorded > 0 && <span className="block text-[11px] text-orange-600 text-right">{unrecorded} not recorded</span>}
          {cancelledCount > 0 && <span className="block text-[11px] text-gray-400 text-right">{cancelledCount} cancelled</span>}
        </p>
      </div>
      {editingStudent && sheet.info && (
        <StudentEditor
          info={sheet.info}
          batches={batches}
          apiFetch={apiFetch}
          onDone={async () => {
            setEditingStudent(false);
            await onScheduleSaved();
          }}
        />
      )}
      {editing && (
        <ScheduleEditor
          studentId={sheet.studentId}
          initial={sheet.schedule}
          apiFetch={apiFetch}
          onSaved={async () => {
            setEditing(false);
            await onScheduleSaved();
          }}
        />
      )}
      {sheet.rows.length === 0 ? (
        <p className="px-4 py-6 text-sm text-gray-400 text-center">No classes in this period.</p>
      ) : (
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-xs text-gray-500 text-left bg-gray-50">
              <th className="px-3 py-2 font-medium">Class</th>
              <th className="px-3 py-2 font-medium">You joined</th>
              <th className="px-3 py-2 font-medium">Student joined</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Minutes</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {sheet.rows.map(({ cls, student }) => (
              <StudentRow
                key={`${cls.key}|${student.status}|${student.durationMinutes}`}
                cls={cls}
                student={student}
                apiFetch={apiFetch}
                onSaved={(u) => onStudentSaved(cls.key, u)}
                onClassChanged={onScheduleSaved}
              />
            ))}
          </tbody>
        </table>
      </div>
      )}
    </div>
  );
}

function StudentEditor({
  info,
  batches,
  apiFetch,
  onDone,
}: {
  info: StudentInfo;
  batches: BatchOption[];
  apiFetch: ApiFetch;
  onDone: () => Promise<void>;
}) {
  const [name, setName] = useState(info.name);
  const [phone, setPhone] = useState(info.phone);
  const [guardian, setGuardian] = useState(info.guardianName);
  const [region, setRegion] = useState(info.billingRegion === 'abroad' ? 'abroad' : 'india');
  const [batchId, setBatchId] = useState(info.batchBandId);
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    if (!name.trim()) { setErr('Name is required'); return; }
    setBusy('save');
    setErr(null);
    try {
      const res = await apiFetch(`/api/admin/students/${info.studentId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: name.trim(),
          phone: phone.trim(),
          guardianName: guardian.trim(),
          billingRegion: region,
          ...(batchId && batchId !== info.batchBandId ? { currentBatchBandId: batchId } : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? 'Could not save');
      await onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!confirm(`Delete ${info.name}? They will no longer be able to log in and their classes stop. Past attendance is kept.`)) return;
    setBusy('delete');
    setErr(null);
    try {
      const res = await apiFetch(`/api/admin/students/${info.studentId}`, { method: 'DELETE' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? 'Could not delete');
      await onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not delete');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="px-4 py-3 bg-gray-50 border-b border-gray-100 space-y-3">
      <div className="flex items-end gap-3 flex-wrap">
        <label className="text-xs text-gray-600">
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} className="input text-sm py-1 px-2 mt-1 block w-48" />
        </label>
        <label className="text-xs text-gray-600">
          WhatsApp number
          <input value={phone} onChange={(e) => setPhone(e.target.value)} type="tel" placeholder="+91 98765 43210" className="input text-sm py-1 px-2 mt-1 block w-44" />
        </label>
        <label className="text-xs text-gray-600">
          Guardian
          <input value={guardian} onChange={(e) => setGuardian(e.target.value)} className="input text-sm py-1 px-2 mt-1 block w-40" />
        </label>
        <label className="text-xs text-gray-600">
          Billing
          <select value={region} onChange={(e) => setRegion(e.target.value)} className="input text-sm py-1 px-2 mt-1 block w-28">
            <option value="india">India</option>
            <option value="abroad">Abroad</option>
          </select>
        </label>
        {batches.length > 0 && (
          <label className="text-xs text-gray-600">
            Batch
            <select value={batchId} onChange={(e) => setBatchId(e.target.value)} className="input text-sm py-1 px-2 mt-1 block w-24">
              {batches.map((b) => (
                <option key={b.id} value={b.id}>{b.code}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      <div className="flex items-center gap-3">
        <button onClick={save} disabled={busy !== null} className="btn-primary text-xs px-3 py-1.5">
          {busy === 'save' ? 'Saving…' : 'Save details'}
        </button>
        <button onClick={remove} disabled={busy !== null} className="text-xs text-red-600 hover:text-red-800 font-medium">
          {busy === 'delete' ? 'Deleting…' : 'Delete student'}
        </button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
    </div>
  );
}

interface BillingInfo {
  enabled: boolean;
  everyHours: number | null;
  since: string | null;
  hoursSinceLastPayment: number;
  paidBlocks: number;
  pending: boolean;
  awaitingReview: boolean;
  linkLocked: boolean;
}

/** Pay-after-N-hours for one student: hours since last payment, pending state, controls. */
function PaymentLine({ studentId, apiFetch }: { studentId: string; apiFetch: ApiFetch }) {
  const [info, setInfo] = useState<BillingInfo | null>(null);
  const [editing, setEditing] = useState(false);
  const [hours, setHours] = useState('');
  const [since, setSince] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    apiFetch(`/api/students/${studentId}/billing`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: BillingInfo | null) => {
        setInfo(d);
        if (d?.everyHours) setHours(String(d.everyHours));
        if (d?.since) setSince(d.since);
      })
      .catch(() => setInfo(null));
  }, [studentId, apiFetch]);

  async function call(url: string, method: string, body: unknown) {
    setBusy(true);
    setErr(null);
    try {
      const res = await apiFetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? 'Could not save');
      setInfo(json);
      setEditing(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  }

  if (!info) return null;
  return (
    <div className="text-xs text-gray-600 space-y-1">
      <p className="flex items-center gap-2 flex-wrap">
        <span>💰</span>
        {info.enabled ? (
          <>
            <span>
              Pay every <strong>{info.everyHours} h</strong> · <strong>{info.hoursSinceLastPayment} h</strong> since last payment
            </span>
            {info.pending && info.linkLocked && <span className="badge badge-error">Payment pending · class link hidden</span>}
            {info.awaitingReview && <span className="badge badge-warning">Screenshot uploaded · check Payments</span>}
            {info.pending && (
              <button
                onClick={() => call(`/api/students/${studentId}/billing/paid`, 'POST', {})}
                disabled={busy}
                className="text-teal-700 font-semibold hover:text-teal-900"
              >
                ✓ Payment received
              </button>
            )}
            {!info.pending && info.paidBlocks > 0 && (
              <button
                onClick={() => confirm('Undo the last payment?') && call(`/api/students/${studentId}/billing/paid`, 'POST', { undo: true })}
                disabled={busy}
                className="text-gray-400 hover:text-gray-600"
              >
                Undo last payment
              </button>
            )}
          </>
        ) : (
          <span className="text-gray-400">Monthly payment</span>
        )}
        <button onClick={() => setEditing((v) => !v)} className="text-teal-600 hover:text-teal-800 font-medium">
          {editing ? 'Close' : info.enabled ? 'Change' : 'Pay after hours'}
        </button>
      </p>
      {editing && (
        <div className="flex items-end gap-3 flex-wrap bg-gray-50 rounded-lg px-3 py-2">
          <label className="text-xs text-gray-600">
            Payment due every (hours)
            <input type="number" min={0.5} step={0.5} value={hours} onChange={(e) => setHours(e.target.value)}
              className="input text-sm py-1 px-2 w-24 mt-1 block" />
          </label>
          <label className="text-xs text-gray-600">
            Count classes from (last payment)
            <input type="date" value={since} onChange={(e) => setSince(e.target.value)} className="input text-sm py-1 px-2 mt-1 block" />
          </label>
          <button
            onClick={() => call(`/api/students/${studentId}/billing`, 'PUT', { everyHours: Number(hours), ...(since ? { since } : {}) })}
            disabled={busy || !(Number(hours) > 0)}
            className="btn-primary text-xs px-3 py-1.5"
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
          {info.enabled && (
            <button onClick={() => call(`/api/students/${studentId}/billing`, 'PUT', { everyHours: null })} disabled={busy}
              className="text-xs text-red-500 hover:text-red-700">
              Turn off
            </button>
          )}
          <p className="w-full text-[11px] text-gray-400">
            Hours are the minutes you enter on each class (or the class length), for classes marked attended or late.
            When they reach this number the student is told payment is pending and their class link is hidden until they upload a payment screenshot.
          </p>
        </div>
      )}
      {err && <p className="text-xs text-red-600">{err}</p>}
    </div>
  );
}

function MeetLinkLine({
  sheet,
  apiFetch,
  onSaved,
}: {
  sheet: StudentSheet;
  apiFetch: ApiFetch;
  onSaved: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(sheet.meetLink ?? '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setErr(null);
    try {
      const res = await apiFetch(`/api/students/${sheet.studentId}/meet-link`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meetLink: value }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? 'Could not save link');
      setEditing(false);
      await onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save link');
    } finally {
      setSaving(false);
    }
  }

  if (!editing) {
    return (
      <p className="text-xs text-gray-500">
        Link:{' '}
        {sheet.effectiveLink ? (
          <a href={sheet.effectiveLink} target="_blank" rel="noopener noreferrer" className="text-gray-600 hover:underline">
            {sheet.effectiveLink.replace('https://', '')}
          </a>
        ) : (
          <span className="italic">none</span>
        )}
        {!sheet.meetLink && sheet.effectiveLink && <span className="text-gray-400"> (batch link)</span>}
        <button onClick={() => setEditing(true)} className="text-teal-600 hover:text-teal-800 font-medium ml-2">
          {sheet.meetLink ? 'Change' : 'Set own link'}
        </button>
      </p>
    );
  }
  return (
    <div className="flex items-center gap-1.5 flex-wrap pt-1">
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="meet.google.com/abc-defg-hij"
        className="input text-xs py-1 px-2 w-60"
        aria-label={`Meet link for ${sheet.name}`}
      />
      <button onClick={save} disabled={saving} className="text-xs font-semibold px-2.5 py-1 rounded-lg border border-teal-400 text-teal-700 hover:bg-teal-50">
        {saving ? '…' : 'Save'}
      </button>
      <button onClick={() => setEditing(false)} className="text-xs text-gray-500">Cancel</button>
      <a href="https://meet.new" target="_blank" rel="noopener noreferrer" className="text-xs text-teal-600 hover:underline">
        Create a new Meet room ↗
      </a>
      {err && <p className="text-xs text-red-600 w-full">{err}</p>}
    </div>
  );
}

/** Text to send students: names, day, time, link, and where to join so attendance is recorded. */
function classDetailsText(c: ClassJoins): string {
  const names = c.students.map((s) => s.name).join(' & ');
  const day = new Date(c.date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short' });
  const lines = [
    `${c.isGroup ? 'Group class' : c.kind === 'extra' ? 'Extra class' : 'Class'}${names ? ` — ${names}` : ''}`,
    `${day}, ${istTime(c.start)} – ${istTime(c.end)} IST`,
  ];
  if (c.note) lines.push(c.note);
  if (typeof window !== 'undefined') {
    lines.push(`Join from the app so your attendance is recorded: ${window.location.origin}/student/class/join`);
  }
  if (c.meetLink) lines.push(`Meet link: ${c.meetLink}`);
  return lines.join('\n');
}

function UpcomingClasses({
  classes,
  today,
  apiFetch,
  onTeacherJoin,
  onChanged,
}: {
  classes: ClassJoins[];
  today: string;
  apiFetch: ApiFetch;
  onTeacherJoin: (c: ClassJoins) => void;
  onChanged: () => Promise<void>;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const upcoming = classes
    .filter((c) => c.date >= today && !c.cancelled && c.students.length > 0)
    .sort((a, b) => a.start.localeCompare(b.start));

  async function copy(c: ClassJoins) {
    try {
      await navigator.clipboard.writeText(classDetailsText(c));
      setCopied(c.key);
      setTimeout(() => setCopied(null), 2000);
    } catch { /* clipboard unavailable */ }
  }

  async function cancel(c: ClassJoins) {
    if (!confirm('Cancel this class?')) return;
    setBusy(c.key);
    try {
      // A duplicated slot has several copies: cancel them all so none reappears
      const ids = c.copyIds?.length ? c.copyIds : [c.instanceId];
      for (const id of ids) {
        await apiFetch(`/api/classes/instances/${id}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'Cancelled by teacher' }),
        });
      }
      await onChanged();
    } finally {
      setBusy(null);
    }
  }

  if (upcoming.length === 0) {
    return <p className="px-4 py-5 text-sm text-gray-400 text-center">No classes in the next 7 days.</p>;
  }
  return (
    <ul className="divide-y divide-gray-100">
      {upcoming.map((c) => (
        <li key={c.key} className="px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <p className="text-sm text-charcoal">
              <span className="font-semibold">{formatDay(c.date)}</span>{' '}
              <span className="text-gray-500">{istTime(c.start)} – {istTime(c.end)}</span>
              {c.kind === 'extra' && <span className="ml-1.5 badge badge-info">{c.isGroup ? 'Group' : 'Extra'}</span>}
            </p>
            <p className="text-xs text-gray-500 truncate">
              {c.students.map((s) => s.name).join(', ') || `Batch ${c.batch}`}
              {c.meetLink && <span className="text-gray-400"> · {c.meetLink.replace('https://', '')}</span>}
              {c.teacherJoinedAt && <span className="text-teal-700"> · you joined {istTime(c.teacherJoinedAt)}</span>}
            </p>
          </div>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            {c.date === today && c.meetLink && (
              <button
                onClick={() => onTeacherJoin(c)}
                className="text-xs font-semibold text-teal-700 border border-teal-400 rounded-lg px-2.5 py-1 hover:bg-teal-50"
              >
                📹 Join
              </button>
            )}
            <button
              onClick={() => copy(c)}
              className="text-xs text-gray-600 border border-gray-300 rounded-lg px-2.5 py-1 hover:bg-gray-50"
            >
              {copied === c.key ? '✓ Copied' : 'Copy details'}
            </button>
            <a
              href={`https://wa.me/?text=${encodeURIComponent(classDetailsText(c))}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-green-700 border border-green-300 rounded-lg px-2.5 py-1 hover:bg-green-50"
            >
              WhatsApp
            </a>
            <button
              onClick={() => setEditing((k) => (k === c.key ? null : c.key))}
              className="text-xs text-teal-700 border border-teal-300 rounded-lg px-2.5 py-1 hover:bg-teal-50"
            >
              {editing === c.key ? 'Close' : '✎ Change date / time'}
            </button>
            {(c.instanceId || (c.copyIds?.length ?? 0) > 0) && (
              <button
                onClick={() => cancel(c)}
                disabled={busy === c.key}
                className="text-xs text-red-500 hover:text-red-700 px-1"
              >
                {busy === c.key ? '…' : 'Cancel'}
              </button>
            )}
          </div>
          {editing === c.key && c.students[0] && (
            <div className="w-full">
              <ClassEditor
                cls={c}
                student={c.students[0]}
                apiFetch={apiFetch}
                onSaved={async () => {
                  setEditing(null);
                  await onChanged();
                }}
              />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function AddClassForm({
  students,
  today,
  apiFetch,
  onCreated,
  onClose,
}: {
  students: StudentInfo[];
  today: string;
  apiFetch: ApiFetch;
  onCreated: () => Promise<void>;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<string[]>(students.length === 1 ? [students[0].studentId] : []);
  const [date, setDate] = useState(today);
  const [startTime, setStartTime] = useState('05:00');
  const [minutes, setMinutes] = useState('30');
  const [link, setLink] = useState('');
  const [linkTouched, setLinkTouched] = useState(false);
  const [replaces, setReplaces] = useState(false);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      const first = students.find((s) => s.studentId === next[0]);
      if (!linkTouched) setLink(first?.effectiveLink ?? '');
      if (first?.schedule && prev.length === 0) setMinutes(String(first.schedule.durationMinutes));
      setReplaces(next.length > 1);
      return next;
    });
  }

  async function submit() {
    if (selected.length === 0) { setErr('Pick at least one student'); return; }
    setSaving(true);
    setErr(null);
    try {
      const res = await apiFetch('/api/classes/extra', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          studentIds: selected,
          date,
          startTime,
          durationMinutes: Math.max(5, Math.round(Number(minutes) || 30)),
          meetLink: link || undefined,
          replacesRegular: replaces,
          note: note || undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? 'Could not add class');
      await onCreated();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not add class');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="px-4 py-3 bg-gray-50 border-b border-gray-100 space-y-3">
      <div>
        <p className="text-[11px] text-gray-500 mb-2">
          Took a class on a different day? Add it with that date here, then mark attendance and minutes in the student&apos;s table below.
          To move an existing class, use <strong>✎ Change date / time</strong> on its row.
        </p>
        <p className="text-xs font-medium text-gray-600 mb-1.5">Students (pick two or more for a group class)</p>
        <div className="flex flex-wrap gap-1.5">
          {students.map((s) => (
            <button
              key={s.studentId}
              type="button"
              onClick={() => toggle(s.studentId)}
              aria-pressed={selected.includes(s.studentId)}
              className={`text-xs px-2.5 py-1 rounded-lg border ${
                selected.includes(s.studentId) ? 'bg-teal-600 text-white border-teal-600' : 'bg-white border-gray-300 text-gray-600 hover:bg-gray-100'
              }`}
            >
              {s.name}
            </button>
          ))}
        </div>
      </div>
      <div className="flex items-end gap-3 flex-wrap">
        <label className="text-xs text-gray-600">
          Date (past days too)
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="input text-sm py-1 px-2 mt-1 block" />
        </label>
        <label className="text-xs text-gray-600">
          Start
          <input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} className="input text-sm py-1 px-2 w-28 mt-1 block" />
        </label>
        <label className="text-xs text-gray-600">
          Minutes
          <input type="number" min={5} max={300} value={minutes} onChange={(e) => setMinutes(e.target.value)} className="input text-sm py-1 px-2 w-20 mt-1 block" />
        </label>
      </div>
      <label className="text-xs text-gray-600 block">
        Meet link {selected.length > 1 ? '(shared by the group)' : ''}
        <input
          value={link}
          onChange={(e) => { setLink(e.target.value); setLinkTouched(true); }}
          placeholder="meet.google.com/abc-defg-hij"
          className="input text-sm py-1 px-2 mt-1 block w-full max-w-sm"
        />
      </label>
      <label className="text-xs text-gray-600 block">
        Note (optional)
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} className="input text-sm py-1 px-2 mt-1 block w-full max-w-sm" />
      </label>
      <label className="text-xs text-gray-600 flex items-center gap-2">
        <input type="checkbox" checked={replaces} onChange={(e) => setReplaces(e.target.checked)} />
        Replaces their regular class that day
      </label>
      <div className="flex items-center gap-2">
        <button onClick={submit} disabled={saving} className="btn-primary text-xs px-3 py-1.5">
          {saving ? 'Adding…' : selected.length > 1 ? 'Add group class' : 'Add class'}
        </button>
        <button onClick={onClose} className="text-xs text-gray-500">Cancel</button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
    </div>
  );
}

function ScheduleEditor({
  studentId,
  initial,
  apiFetch,
  onSaved,
}: {
  studentId: string;
  initial: StudentSchedule | null;
  apiFetch: ApiFetch;
  onSaved: () => Promise<void>;
}) {
  const [days, setDays] = useState<number[]>(initial?.days ?? []);
  const [minutes, setMinutes] = useState(String(initial?.durationMinutes ?? 60));
  const [startTime, setStartTime] = useState(initial?.startTime ?? '');
  // Per-day start times; empty = use the usual start time
  const [dayTimes, setDayTimes] = useState<Record<string, string>>(initial?.dayTimes ?? {});
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const toggle = (d: number) => setDays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d].sort()));

  async function save() {
    setSaving(true);
    setErr(null);
    try {
      const res = await apiFetch(`/api/students/${studentId}/schedule`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          days,
          durationMinutes: Math.max(5, Math.round(Number(minutes) || 60)),
          startTime: startTime || null,
          dayTimes: Object.fromEntries(
            Object.entries(dayTimes).filter(([d, t]) => t && t !== startTime && days.includes(Number(d))),
          ),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? 'Could not save schedule');
      // Create the upcoming classes for the new days right away
      await apiFetch('/api/classes/instances/auto-generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ daysAhead: 14 }),
      });
      await onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save schedule');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="px-4 py-3 bg-gray-50 border-b border-gray-100 space-y-3">
      <div>
        <p className="text-xs font-medium text-gray-600 mb-1.5">Class days</p>
        <div className="flex flex-wrap gap-1.5">
          {[1, 2, 3, 4, 5, 6, 0].map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => toggle(d)}
              aria-pressed={days.includes(d)}
              className={`text-xs px-2.5 py-1 rounded-lg border ${
                days.includes(d) ? 'bg-teal-600 text-white border-teal-600' : 'bg-white border-gray-300 text-gray-600 hover:bg-gray-100'
              }`}
            >
              {DAY_LABELS[d]}
            </button>
          ))}
        </div>
      </div>
      {days.length > 0 && (
        <div>
          <p className="text-xs font-medium text-gray-600 mb-1.5">Different time on some days? (leave blank to use the usual time)</p>
          <div className="flex flex-wrap gap-3">
            {days.map((d) => (
              <label key={d} className="text-xs text-gray-600 flex items-center gap-1.5">
                {DAY_LABELS[d]}
                <input
                  type="time"
                  value={dayTimes[String(d)] ?? ''}
                  onChange={(e) => setDayTimes((prev) => ({ ...prev, [String(d)]: e.target.value }))}
                  className="input text-sm py-1 px-2 w-28"
                  aria-label={`Start time on ${DAY_LABELS[d]}`}
                />
              </label>
            ))}
          </div>
        </div>
      )}
      <div className="flex items-end gap-3 flex-wrap">
        <label className="text-xs text-gray-600">
          Minutes per class
          <input
            type="number"
            min={5}
            max={300}
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
            className="input text-sm py-1 px-2 w-20 mt-1 block"
          />
        </label>
        <label className="text-xs text-gray-600">
          Usual start time
          <input
            type="time"
            value={startTime}
            onChange={(e) => setStartTime(e.target.value)}
            className="input text-sm py-1 px-2 w-32 mt-1 block"
          />
        </label>
        <button onClick={save} disabled={saving} className="btn-primary text-xs px-3 py-1.5">
          {saving ? 'Saving…' : days.length ? 'Save schedule' : 'Use batch schedule'}
        </button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
    </div>
  );
}

export default function ClassesPage() {
  const { user, apiFetch } = useAuthContext();
  const [classes, setClasses] = useState<ClassJoins[]>([]);
  const [studentList, setStudentList] = useState<StudentInfo[]>([]);
  const [dupAccounts, setDupAccounts] = useState<
    { name: string; accounts: { studentId: string; email: string; lastSignIn: string | null }[] }[]
  >([]);
  const [batches, setBatches] = useState<BatchOption[]>([]);
  const [hasSlots, setHasSlots] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [today, setToday] = useState(() => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()));
  const [adding, setAdding] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [batchFilter, setBatchFilter] = useState<string>('all');
  const [days, setDays] = useState(14);

  function load(period = days) {
    return Promise.all([
      apiFetch(`/api/attendance/joins?days=${period}&ahead=7`).then((r) => r.json()),
      apiFetch('/api/classes/slots').then((r) => r.json()).catch(() => ({ slots: [] })),
      apiFetch('/api/admin/batches').then((r) => r.json()).catch(() => ({ batches: [] })),
    ])
      .then(([joinData, slotData, batchData]) => {
        setBatches(
          ((batchData.batches ?? []) as Record<string, unknown>[])
            .filter((b) => b.isActive !== false)
            .map((b) => ({ id: String(b.id), code: String(b.code ?? '') }))
            .sort((a, b) => a.code.localeCompare(b.code)),
        );
        if (joinData.error) throw new Error(joinData.error);
        if (joinData.today) setToday(joinData.today);
        // Same day, same time, same student = one lesson, however many copies exist
        setClasses(mergeSameLessons<StudentAttendance, ClassJoins>(joinData.classes ?? []));
        setStudentList(joinData.students ?? []);
        setDupAccounts(joinData.duplicateAccounts ?? []);
        setHasSlots((slotData.slots ?? []).length > 0 || (joinData.classes ?? []).length > 0);
      })
      .catch((err) => setError(err.message ?? 'Failed to load classes.'))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    if (!user) return;
    setLoading(true);
    load(days);
  }, [user, days]); // eslint-disable-line react-hooks/exhaustive-deps

  function handleStudentSaved(classKey: string, updated: StudentAttendance) {
    setClasses((prev) =>
      prev.map((c) =>
        c.key !== classKey
          ? c
          : { ...c, students: c.students.map((s) => (s.studentId === updated.studentId ? updated : s)) },
      ),
    );
  }

  /** Open the class's Meet link, then record the teacher's join time on it. */
  async function teacherJoin(c: ClassJoins) {
    if (c.meetLink) window.open(c.meetLink, '_blank', 'noopener,noreferrer');
    try {
      const res = await apiFetch('/api/classes/teacher-join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: c.instanceId }),
      });
      const json = await res.json();
      if (json.recorded && json.teacherJoinedAt) {
        setClasses((prev) =>
          prev.map((x) => (x.key === c.key ? { ...x, teacherJoinedAt: x.teacherJoinedAt ?? json.teacherJoinedAt } : x)),
        );
      }
    } catch { /* non-blocking */ }
  }

  async function handleSetupSchedule() {
    if (!confirm('Create the default 4-batch schedule (A/B Mon–Wed, C/D Tue–Thu)?')) return;
    setSettingUp(true);
    try {
      for (const batch of DEFAULT_SCHEDULE) {
        for (const day of batch.dayOfWeek) {
          await apiFetch('/api/classes/slots', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              batchBandCode: batch.batchBandCode,
              dayOfWeek: day,
              startTimeIST: batch.start,
              endTimeIST: batch.end,
              slotType: 'regular',
            }),
          });
        }
      }
      await apiFetch('/api/classes/instances/auto-generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ daysAhead: 14 }),
      });
      await load();
    } catch {
      setError('Some of the schedule could not be created. Please try again.');
    } finally {
      setSettingUp(false);
    }
  }

  const visible = classes.filter((c) => batchFilter === 'all' || c.batch === batchFilter);
  const batchesWithClasses = [...new Set(classes.map((c) => c.batch))].sort();

  // One sheet per student: their classes, newest first (classes already sorted)
  const sheetMap = new Map<string, StudentSheet>();
  for (const st of studentList) {
    if (batchFilter !== 'all' && st.batch !== batchFilter) continue;
    sheetMap.set(st.studentId, {
      studentId: st.studentId,
      name: st.name,
      batch: st.batch,
      schedule: st.schedule,
      meetLink: st.meetLink,
      effectiveLink: st.effectiveLink,
      info: st,
      rows: [],
    });
  }
  for (const c of visible) {
    // Cancelled classes stay (shown as Cancelled); ones replaced by a group/extra class don't
    if (c.upcoming || c.cancellationReason === 'replaced_by_group_or_extra') continue;
    for (const st of c.students) {
      const sheet = sheetMap.get(st.studentId) ?? {
        studentId: st.studentId,
        name: st.name,
        batch: c.batch,
        schedule: null,
        meetLink: null,
        effectiveLink: null,
        info: null,
        rows: [],
      };
      sheet.rows.push({ cls: c, student: st });
      sheetMap.set(st.studentId, sheet);
    }
  }
  const sheets = [...sheetMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="max-w-3xl mx-auto px-4 py-8 space-y-5">
      <h1 className="font-heading text-2xl font-bold text-charcoal">Classes</h1>

      {error && <div className="card border-red-300 bg-red-50 text-red-800 text-sm">{error}</div>}

      {dupAccounts.length > 0 && (
        <div className="card border-amber-300 bg-amber-50 text-sm text-amber-900 space-y-1.5">
          <p className="font-semibold">Some students have two accounts, so their classes are made twice</p>
          {dupAccounts.map((d) => (
            <p key={d.name}>
              <strong>{d.name}</strong>:{' '}
              {d.accounts.map((a) => `${a.email || 'no email'} (${a.lastSignIn ? `last signed in ${new Date(a.lastSignIn).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}` : 'never signed in'})`).join(' · ')}
            </p>
          ))}
          <p className="text-xs">Delete the account the student doesn&apos;t use in Admin → Students. Until then each class is shown once here.</p>
        </div>
      )}

      {/* Upcoming classes: join, share details, add extra / group classes */}
      <div className="card p-0 overflow-hidden">
        <div className="px-4 py-2.5 flex items-center justify-between gap-3 border-b border-gray-100">
          <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Upcoming classes</h2>
          <button
            onClick={() => setAdding((v) => !v)}
            className="text-xs font-semibold text-teal-700 border border-teal-400 rounded-lg px-2.5 py-1 hover:bg-teal-50"
          >
            {adding ? 'Close' : '+ Add class'}
          </button>
        </div>
        {adding && (
          <AddClassForm
            students={studentList}
            today={today}
            apiFetch={apiFetch}
            onCreated={() => load(days)}
            onClose={() => setAdding(false)}
          />
        )}
        {loading ? (
          <p className="px-4 py-5 text-sm text-gray-400">Loading…</p>
        ) : (
          <UpcomingClasses
            classes={classes}
            today={today}
            apiFetch={apiFetch}
            onTeacherJoin={teacherJoin}
            onChanged={() => load(days)}
          />
        )}
      </div>

      {/* First-time setup */}
      {!loading && !hasSlots && (
        <div className="card border-saffron-300 bg-saffron-50 space-y-3">
          <p className="font-semibold text-charcoal">No weekly schedule yet</p>
          <div className="text-sm space-y-1 text-gray-700">
            <p><strong>Batch A</strong> — Mon, Wed · 5:30–6:30 AM</p>
            <p><strong>Batch B</strong> — Mon, Wed · 4:30–5:30 PM</p>
            <p><strong>Batch C</strong> — Tue, Thu · 5:30–6:30 AM</p>
            <p><strong>Batch D</strong> — Tue, Thu · 4:30–5:30 PM</p>
          </div>
          <button onClick={handleSetupSchedule} disabled={settingUp} className="btn-primary text-sm">
            {settingUp ? 'Setting up…' : 'Create Default Schedule'}
          </button>
        </div>
      )}

      {/* Attendance — from Join clicks, editable */}
      <div className="space-y-3">
        <div className="flex items-end justify-between gap-3 flex-wrap">
          <div>
            <h2 className="font-heading text-lg font-semibold text-charcoal">Attendance</h2>
            <p className="text-xs text-gray-500">
              One table per student. Filled in automatically when you and the student click Join; change anything and press Save, and add the minutes you taught.
            </p>
          </div>
          <div className="flex gap-1.5 flex-wrap">
            <select
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
              className="input text-xs py-1 px-2 w-auto"
              aria-label="Period"
            >
              <option value={14}>Last 14 days</option>
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
            </select>
            {batchesWithClasses.length > 1 &&
              ['all', ...batchesWithClasses].map((b) => (
                <button
                  key={b}
                  onClick={() => setBatchFilter(b)}
                  className={`text-xs px-2.5 py-1 rounded-lg border ${
                    batchFilter === b ? 'bg-charcoal text-white border-charcoal' : 'border-gray-300 text-gray-600 hover:bg-gray-50'
                  }`}
                >
                  {b === 'all' ? 'All' : b}
                </button>
              ))}
          </div>
        </div>

        {loading &&
          Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="card animate-pulse space-y-2">
              <div className="h-4 w-48 bg-gray-200 rounded" />
              <div className="h-3 w-32 bg-gray-100 rounded" />
            </div>
          ))}

        {!loading && sheets.length === 0 && (
          <div className="card text-center py-10 text-sm text-gray-500">No classes in this period.</div>
        )}

        {!loading &&
          sheets.map((sheet) => (
            <StudentTable
              key={sheet.studentId}
              sheet={sheet}
              batches={batches}
              apiFetch={apiFetch}
              onStudentSaved={handleStudentSaved}
              onScheduleSaved={() => load(days)}
            />
          ))}
      </div>
    </div>
  );
}
