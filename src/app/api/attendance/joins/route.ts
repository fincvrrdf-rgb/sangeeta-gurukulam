/**
 * API: GET /api/attendance/joins?days=14&ahead=7
 *
 * Classes from `days` ago through `ahead` days from now, for the teacher's
 * Classes page. Each class is one of:
 *  - a student's own regular class (from their schedule)
 *  - an extra or group class (one link shared by its students)
 *  - a batch class (students without a schedule of their own)
 * Duplicate copies are merged. For each student in a class: the automatic
 * record from clicking Join (POST /api/attendance/auto) or the teacher's
 * manual entry — which wins — plus minutes taught.
 * Teacher / admin only.
 */

import { NextRequest } from 'next/server';
import { requireAuth, authErrorResponse } from '@/lib/auth/middleware';
import { queryDocs } from '@/lib/firebase/firestore';
import { adminAuth } from '@/lib/firebase/admin';
import { seedDefaultHourBilling } from '@/lib/billing/hour-billing';
import { COLLECTIONS } from '@/domain/constants';
import { loadBandCodes, batchKey, classKey, classStudentIds, sameSlotKey, isCancelledClass, startMs, SAME_LESSON_WINDOW_MS } from '@/lib/classes/dedupe';
import { parseSchedule, startFor, addMinutesHHMM, type StudentSchedule } from '@/lib/classes/student-schedule';
import { loadLinkContext, resolveClassLink } from '@/lib/classes/links';

export const dynamic = 'force-dynamic';

type Doc = Record<string, unknown> & { id: string };

export interface StudentInfo {
  studentId: string;
  name: string;
  batch: string;
  schedule: StudentSchedule | null;
  meetLink: string | null;        // personal link (null = uses batch link)
  effectiveLink: string | null;   // what their own classes use
  batchBandId: string;
  phone: string;
  guardianName: string;
  billingRegion: string;
}

export interface StudentAttendance {
  studentId: string;
  name: string;
  status: string | null;           // null = nothing recorded yet
  joinedAt: string | null;         // when the Join link was clicked
  lateByMinutes: number;
  durationMinutes: number | null;  // minutes entered by the teacher
  scheduledMinutes: number | null; // the class length (used when none entered)
  start: string | null;            // kept for compatibility: class start/end
  end: string | null;
  viaLink: boolean;                // recorded by the Join click (not edited by teacher)
  notes: string;
  recordInstanceId: string;        // class copy the record lives on (edit target)
}

export interface ClassJoins {
  key: string;
  instanceId: string;
  copyIds: string[];               // every live copy (cancel them all together)
  kind: 'regular' | 'extra';
  isGroup: boolean;
  batch: string;
  date: string;                    // YYYY-MM-DD (IST)
  start: string;                   // ISO
  end: string;
  upcoming: boolean;               // later than today
  cancelled: boolean;
  cancellationReason: string | null;
  meetLink: string | null;
  note: string | null;
  movedFrom: string | null;        // original date if the teacher moved this class
  teacherJoinedAt: string | null;
  enrolled: number;
  students: StudentAttendance[];
}

function istDate(offsetDays: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(Date.now() + offsetDays * 86_400_000));
}

const STATUS_RANK: Record<string, number> = { attended: 3, late: 2, notified_absence: 1, absent: 0, no_show: 0 };
const isAuto = (r: Doc) => String(r.markedBy ?? '').startsWith('auto_');
const minutesBetween = (a: string, b: string) =>
  Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60000));

export async function GET(request: NextRequest) {
  try {
    await requireAuth(request, ['teacher', 'super_admin']);

    const params = new URL(request.url).searchParams;
    const days = Math.min(Math.max(Number(params.get('days')) || 14, 1), 120);
    const ahead = Math.min(Math.max(Number(params.get('ahead') ?? 7), 0), 30);
    const from = istDate(-days);
    const today = istDate(0);
    const to = istDate(ahead);

    const [bandCodes, instances, profiles] = await Promise.all([
      loadBandCodes(),
      queryDocs<Doc>(COLLECTIONS.CLASS_INSTANCES, [
        { type: 'where', field: 'scheduledStartTime', op: '>=', value: `${from}T00:00:00+05:30` },
        { type: 'where', field: 'scheduledStartTime', op: '<=', value: `${to}T23:59:59+05:30` },
      ]),
      queryDocs<Doc>(COLLECTIONS.STUDENT_PROFILES, []),
    ]);
    const linkCtx = await loadLinkContext(profiles);
    // Pay-after-N-hours defaults for this teacher's students (one time only)
    await seedDefaultHourBilling(profiles);

    // Active students
    const studentsByBatch = new Map<string, string[]>();
    const scheduleById = new Map<string, StudentSchedule | null>();
    const nameById = new Map<string, string>();
    const joinedOn = new Map<string, string>(); // studentId → first day they count from
    const studentInfo: StudentInfo[] = [];
    const deletedIds = new Set(profiles.filter((p) => p.deletedAt).map((p) => p.id));
    // Deactivated students have no classes from today on (past ones stay as history)
    const inactiveIds = new Set(profiles.filter((p) => p.isActive === false).map((p) => p.id));
    for (const p of profiles) {
      const name = (p.fullName as string) || 'Student';
      nameById.set(p.id, name);
      if (p.isActive === false || !p.currentBatchBandId) continue;
      const code = batchKey(bandCodes, p.currentBatchBandId);
      studentsByBatch.set(code, [...(studentsByBatch.get(code) ?? []), p.id]);
      const schedule = parseSchedule(p.classSchedule);
      scheduleById.set(p.id, schedule);
      joinedOn.set(p.id, String(p.createdAt ?? p.onboardedAt ?? '').slice(0, 10));
      studentInfo.push({
        studentId: p.id,
        name,
        batch: code,
        schedule,
        meetLink: (p.meetLink as string) || null,
        effectiveLink: resolveClassLink({ studentIds: [p.id], batchBandId: p.currentBatchBandId }, linkCtx),
        batchBandId: String(p.currentBatchBandId),
        phone: (p.phone as string) ?? '',
        guardianName: (p.guardianName as string) ?? '',
        billingRegion: (p.billingRegion as string) ?? 'india',
      });
    }

    // Merge duplicate copies of the same class: same identity (classKey), or the
    // same students at the same start time (e.g. a regular class plus an extra
    // class the teacher added for that same slot)
    const parent = new Map<string, string>();
    const find = (k: string): string => {
      let r = k;
      while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
      parent.set(k, r);
      return r;
    };
    const union = (a: string, b: string) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };
    const slotOwner = new Map<string, string>();
    for (const inst of instances) {
      if (!String(inst.scheduledStartTime ?? '').slice(0, 10)) continue;
      const key = classKey(bandCodes, inst);
      find(key);
      const slot = isCancelledClass(inst) ? null : sameSlotKey(inst);
      if (!slot) continue;
      const owner = slotOwner.get(slot);
      if (owner) union(owner, key);
      else slotOwner.set(slot, key);
    }
    // A class the teacher added (extra / group) on a day a student also has
    // their regular class, starting within a few hours of it, is that lesson
    // — and two added classes for the same students that day likewise
    const addedOnDay = new Map<string, Doc[]>(); // studentId|date → live added classes
    for (const inst of instances) {
      if (inst.kind !== 'extra' || isCancelledClass(inst)) continue;
      const date = String(inst.scheduledStartTime ?? '').slice(0, 10);
      for (const sid of classStudentIds(inst)) {
        addedOnDay.set(`${sid}|${date}`, [...(addedOnDay.get(`${sid}|${date}`) ?? []), inst]);
      }
    }
    const near = (a: Doc, b: Doc) => Math.abs(startMs(a) - startMs(b)) <= SAME_LESSON_WINDOW_MS;
    const sameSet = (a: Doc, b: Doc) => [...classStudentIds(a)].sort().join(',') === [...classStudentIds(b)].sort().join(',');
    for (const inst of instances) {
      if (isCancelledClass(inst)) continue;
      const ids = classStudentIds(inst);
      if (!ids.length) continue;
      const date = String(inst.scheduledStartTime ?? '').slice(0, 10);
      if (inst.kind !== 'extra') {
        if (ids.length !== 1) continue;
        const match = (addedOnDay.get(`${ids[0]}|${date}`) ?? []).find((e) => near(e, inst));
        if (match) union(classKey(bandCodes, match), classKey(bandCodes, inst));
      } else {
        const match = (addedOnDay.get(`${ids[0]}|${date}`) ?? []).find((e) => e !== inst && sameSet(e, inst) && near(e, inst));
        if (match) union(classKey(bandCodes, match), classKey(bandCodes, inst));
      }
    }

    const groups = new Map<string, Doc[]>();
    for (const inst of instances) {
      if (!String(inst.scheduledStartTime ?? '').slice(0, 10)) continue;
      const key = find(classKey(bandCodes, inst));
      groups.set(key, [...(groups.get(key) ?? []), inst]);
    }

    // Who has their own (non-batch) class on a date — they're not on that day's batch class
    const ownClassOn = new Set<string>();
    for (const inst of instances) {
      const date = String(inst.scheduledStartTime ?? '').slice(0, 10);
      for (const id of classStudentIds(inst)) ownClassOn.add(`${id}|${date}`);
    }

    // Attendance for all those instances ('in' takes at most 30 values)
    const ids = instances.map((i) => i.id);
    const records: Doc[] = [];
    for (let i = 0; i < ids.length; i += 30) {
      records.push(...(await queryDocs<Doc>(COLLECTIONS.ATTENDANCE_RECORDS, [
        { type: 'where', field: 'classInstanceId', op: 'in', value: ids.slice(i, i + 30) },
      ])));
    }
    const recordsByInstance = new Map<string, Doc[]>();
    for (const r of records) {
      const id = String(r.classInstanceId);
      recordsByInstance.set(id, [...(recordsByInstance.get(id) ?? []), r]);
    }

    const classes: ClassJoins[] = [];
    for (const [key, group] of groups) {
      const live = group.filter((i) => !isCancelledClass(i));
      // Copies cancelled only because another class took their place (a
      // replacing extra/group class, or a duplicate) aren't separate classes
      if (!live.length && group.every((i) => /^(replaced_by_group_or_extra|duplicate)/i.test(String(i.cancellationReason ?? '')))) {
        continue;
      }
      // The class the teacher added herself (extra) wins over the generated copy
      const main = [...(live.length ? live : group)].sort((a, b) =>
        Number(b.kind === 'extra') - Number(a.kind === 'extra') ||
        String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')),
      )[0];
      const date = String(main.scheduledStartTime).slice(0, 10);
      const batch = batchKey(bandCodes, main.batchBandId);
      const mainDate = String(main.scheduledStartTime ?? '').slice(0, 10);
      const participants = classStudentIds(main).filter(
        (sid) => !deletedIds.has(sid) && !(mainDate >= today && inactiveIds.has(sid)),
      );
      if (classStudentIds(main).length && !participants.length) continue; // only deleted students
      const start = String(main.scheduledStartTime ?? '');
      const end = String(main.scheduledEndTime ?? '');

      // One record per student across all copies; a teacher's manual entry wins
      const best = new Map<string, Doc>();
      for (const inst of group) {
        for (const r of recordsByInstance.get(inst.id) ?? []) {
          if (r.isDependentRecord) continue;
          const sid = String(r.studentId);
          const prev = best.get(sid);
          const better =
            !prev ||
            (isAuto(prev) && !isAuto(r)) ||
            (isAuto(prev) === isAuto(r) &&
              (STATUS_RANK[String(r.status)] ?? 0) > (STATUS_RANK[String(prev.status)] ?? 0));
          if (better) best.set(sid, r);
        }
      }

      // Who is in this class
      let rosterIds: string[];
      if (participants.length) {
        rosterIds = participants;
      } else {
        // A moved class counts for the day it was originally scheduled on
        const dow = new Date(`${(main.movedFrom as string) || date}T00:00:00Z`).getUTCDay();
        rosterIds = (studentsByBatch.get(batch) ?? []).filter((sid) => {
          if (ownClassOn.has(`${sid}|${date}`)) return false;
          const sched = scheduleById.get(sid);
          return !sched || sched.days.includes(dow);
        });
      }
      const roster = new Set(rosterIds);
      // Someone with a record on a shared batch class is shown too — except a
      // student with their own schedule on a day that isn't one of their days
      const classDow = new Date(`${(main.movedFrom as string) || date}T00:00:00Z`).getUTCDay();
      for (const sid of best.keys()) {
        if (deletedIds.has(sid) || (mainDate >= today && inactiveIds.has(sid))) continue;
        const sched = scheduleById.get(sid);
        if (!participants.length && sched && !sched.days.includes(classDow)) continue;
        roster.add(sid);
      }

      const classMinutes = minutesBetween(start, end);
      // On a shared batch class, a scheduled student's row shows their own time
      const ownTimes = (sid: string): { start: string | null; end: string | null } => {
        const sched = scheduleById.get(sid);
        const own = !participants.length && sched ? startFor(sched, new Date(`${date}T00:00:00Z`).getUTCDay()) : null;
        return own && sched
          ? { start: `${date}T${own}:00+05:30`, end: `${date}T${addMinutesHHMM(own, sched.durationMinutes)}:00+05:30` }
          : { start: null, end: null };
      };
      const students: StudentAttendance[] = [...roster]
        .map((studentId) => {
          const r = best.get(studentId);
          return {
            studentId,
            name: nameById.get(studentId) ?? 'Student',
            // A class the teacher cancelled reads as cancelled unless marked otherwise
            status: r ? String(r.status) : live.length === 0 ? 'teacher_cancelled' : null,
            joinedAt: r && isAuto(r) ? ((r.markedAt as string) ?? null) : ((r?.joinedAt as string) ?? null),
            lateByMinutes: Number(r?.lateByMinutes) || 0,
            durationMinutes: typeof r?.durationMinutes === 'number' ? (r.durationMinutes as number) : null,
            scheduledMinutes: participants.length ? classMinutes : (scheduleById.get(studentId)?.durationMinutes ?? null),
            ...ownTimes(studentId),
            viaLink: !!r && isAuto(r),
            notes: (r?.notes as string) ?? '',
            recordInstanceId: r ? String(r.classInstanceId) : main.id,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      classes.push({
        key,
        instanceId: main.id,
        copyIds: (live.length ? live : [main]).map((i) => i.id),
        kind: main.kind === 'extra' ? 'extra' : 'regular',
        isGroup: participants.length > 1,
        batch,
        date,
        start,
        end,
        upcoming: date > today,
        cancelled: live.length === 0,
        cancellationReason: live.length === 0 ? ((main.cancellationReason as string) ?? null) : null,
        meetLink: resolveClassLink(main, linkCtx),
        note: (main.note as string) ?? null,
        movedFrom: (main.movedFrom as string) ?? null,
        teacherJoinedAt:
          group.map((i) => i.teacherJoinedAt as string | undefined).filter(Boolean).sort()[0] ?? null,
        enrolled: rosterIds.length,
        students,
      });
    }

    // Scheduled days with no class yet (e.g. before the schedule was set): list
    // them so the teacher can mark them; saving creates the class
    // (POST /api/classes/ensure).
    const covered = new Set<string>();
    for (const c of classes) for (const st of c.students) covered.add(`${st.studentId}|${c.date}`);
    // A class moved to another day covers its original day too
    for (const inst of instances) {
      if (!inst.movedFrom) continue;
      for (const sid of classStudentIds(inst)) covered.add(`${sid}|${inst.movedFrom}`);
    }
    for (const info of studentInfo) {
      const sched = info.schedule;
      if (!sched) continue;
      const startDay = [from, joinedOn.get(info.studentId) ?? ''].sort()[1] || from;
      for (let d = new Date(`${startDay}T00:00:00Z`); ; d = new Date(d.getTime() + 86_400_000)) {
        const date = d.toISOString().slice(0, 10);
        if (date > today) break;
        const dow = d.getUTCDay();
        if (!sched.days.includes(dow) || covered.has(`${info.studentId}|${date}`)) continue;
        const time = startFor(sched, dow) ?? '05:30';
        const start = `${date}T${time}:00+05:30`;
        const end = `${date}T${addMinutesHHMM(time, sched.durationMinutes)}:00+05:30`;
        classes.push({
          key: `virtual:${info.studentId}|${date}`,
          instanceId: '',
          copyIds: [],
          kind: 'regular',
          isGroup: false,
          batch: info.batch,
          date,
          start,
          end,
          upcoming: false,
          cancelled: false,
          cancellationReason: null,
          meetLink: info.effectiveLink,
          note: null,
          movedFrom: null,
          teacherJoinedAt: null,
          enrolled: 1,
          students: [{
            studentId: info.studentId,
            name: info.name,
            status: null,
            joinedAt: null,
            lateByMinutes: 0,
            durationMinutes: null,
            scheduledMinutes: sched.durationMinutes,
            start: null,
            end: null,
            viaLink: false,
            notes: '',
            recordInstanceId: '',
          }],
        });
      }
    }

    // One lesson per student per slot, even when a student has two accounts
    // with the same name (e.g. added by the teacher with one email, signed in
    // with another): both accounts get classes, which looked like duplicates.
    const lessons = mergeSameLesson(classes);

    // Tell the teacher which students have more than one active account
    const byName = new Map<string, StudentInfo[]>();
    for (const info of studentInfo) {
      const k = normName(info.name);
      byName.set(k, [...(byName.get(k) ?? []), info]);
    }
    const duplicateAccounts: { name: string; accounts: { studentId: string; email: string; lastSignIn: string | null }[] }[] = [];
    for (const infos of byName.values()) {
      if (infos.length < 2) continue;
      const accounts = await Promise.all(infos.map(async (info) => {
        try {
          const u = await adminAuth.getUser(info.studentId);
          return { studentId: info.studentId, email: u.email ?? '', lastSignIn: u.metadata.lastSignInTime ?? null };
        } catch {
          return { studentId: info.studentId, email: '', lastSignIn: null };
        }
      }));
      duplicateAccounts.push({ name: infos[0].name, accounts });
    }

    lessons.sort((a, b) => b.start.localeCompare(a.start));
    studentInfo.sort((a, b) => a.name.localeCompare(b.name));
    return Response.json({ success: true, today, classes: lessons, students: studentInfo, duplicateAccounts });
  } catch (error) {
    return authErrorResponse(error);
  }
}

const normName = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Classes on the same day at the same start time for the same student name(s)
 * are one lesson: merge them. The real class wins over a placeholder for a
 * scheduled day, then the one the teacher joined or added herself; each
 * student keeps whichever entry has attendance recorded.
 */
function mergeSameLesson(classes: ClassJoins[]): ClassJoins[] {
  const rank = (c: ClassJoins) =>
    (c.instanceId ? 4 : 0) + (c.teacherJoinedAt ? 2 : 0) + (c.kind === 'extra' ? 1 : 0);
  const byLesson = new Map<string, ClassJoins[]>();
  const out: ClassJoins[] = [];
  for (const c of classes) {
    if (c.cancelled || c.students.length === 0) { out.push(c); continue; }
    const names = [...new Set(c.students.map((st) => normName(st.name)))].sort().join('|');
    const k = `${c.date}|${new Date(c.start).getTime()}|${names}`;
    const list = byLesson.get(k);
    if (list) list.push(c);
    else { byLesson.set(k, [c]); out.push(c); }
  }
  return out.map((c) => {
    if (c.cancelled || c.students.length === 0) return c;
    const names = [...new Set(c.students.map((st) => normName(st.name)))].sort().join('|');
    const copies = byLesson.get(`${c.date}|${new Date(c.start).getTime()}|${names}`) ?? [c];
    if (copies.length === 1) return c;
    const winner = [...copies].sort((a, b) => rank(b) - rank(a))[0];
    const students = new Map<string, StudentAttendance>();
    for (const copy of [winner, ...copies.filter((x) => x !== winner)]) {
      for (const st of copy.students) {
        const k = normName(st.name);
        const prev = students.get(k);
        if (!prev || (prev.status === null && st.status !== null) || (prev.viaLink && st.status !== null && !st.viaLink)) {
          students.set(k, st);
        }
      }
    }
    const joined = copies.map((x) => x.teacherJoinedAt).filter((x): x is string => !!x).sort()[0] ?? null;
    return {
      ...winner,
      key: c.key,
      copyIds: [...new Set(copies.flatMap((x) => x.copyIds))],
      meetLink: winner.meetLink ?? copies.find((x) => x.meetLink)?.meetLink ?? null,
      teacherJoinedAt: joined,
      enrolled: Math.max(...copies.map((x) => x.enrolled)),
      students: [...students.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  });
}
