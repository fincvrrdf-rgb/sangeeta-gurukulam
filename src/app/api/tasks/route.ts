/**
 * API: GET/POST /api/tasks
 *
 * Custom tasks the teacher gives students (lib/tasks/tasks.ts).
 * GET  — student: their own tasks. Teacher/admin: all, or ?studentId=.
 *        Archived tasks only with ?archived=1.
 * POST — teacher/admin: { studentIds, title, details?, kind, items?,
 *        targetDays?, dueDate?, classInstanceId?, classDate? } creates the task
 *        for each student and tells them.
 */

import { NextRequest } from 'next/server';
import { randomUUID } from 'crypto';
import { requireAuth, authErrorResponse } from '@/lib/auth/middleware';
import { createDoc, getDoc, queryDocs, nowISO } from '@/lib/firebase/firestore';
import { COLLECTIONS } from '@/domain/constants';
import { createNotification } from '@/services/notifications/create';
import { toTask, taskProgress } from '@/lib/tasks/tasks';
import { z } from 'zod';

export const dynamic = 'force-dynamic';

type Doc = Record<string, unknown> & { id: string };

export async function GET(request: NextRequest) {
  try {
    const auth = await requireAuth(request, ['student', 'teacher', 'super_admin']);
    const params = new URL(request.url).searchParams;
    const studentId = auth.role === 'student' ? auth.uid : params.get('studentId');
    const raw = await queryDocs<Doc>(
      COLLECTIONS.STUDENT_TASKS,
      studentId ? [{ type: 'where', field: 'studentId', op: '==', value: studentId }] : [],
    );
    const includeArchived = params.get('archived') === '1';
    const tasks = raw.map(toTask).filter((t) => includeArchived || !t.archived);
    // Open tasks first (soonest due first), then finished ones (latest first)
    tasks.sort((a, b) => {
      const ca = taskProgress(a).complete;
      const cb = taskProgress(b).complete;
      if (ca !== cb) return ca ? 1 : -1;
      if (!ca) return (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || b.createdAt.localeCompare(a.createdAt);
      return (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt);
    });
    return Response.json({ tasks });
  } catch (error) {
    return authErrorResponse(error);
  }
}

const CreateSchema = z.object({
  studentIds: z.array(z.string().min(1)).min(1).max(30),
  title: z.string().trim().min(1).max(200),
  details: z.string().max(3000).optional(),
  kind: z.enum(['checklist', 'daily', 'once']),
  items: z.array(z.string().trim().min(1).max(300)).max(40).optional(),
  targetDays: z.number().int().min(1).max(366).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  classInstanceId: z.string().max(200).optional(),
  classDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request, ['teacher', 'super_admin']);
    const parsed = CreateSchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return Response.json({ error: 'Please give the task a title', details: parsed.error.flatten() }, { status: 400 });
    }
    const d = parsed.data;
    const items = (d.items ?? []).map((text) => ({ id: randomUUID().slice(0, 8), text }));
    const kind = d.kind === 'checklist' && items.length === 0 ? 'once' : d.kind;

    const ids: string[] = [];
    for (const studentId of [...new Set(d.studentIds)]) {
      const profile = await getDoc<Record<string, unknown>>(COLLECTIONS.STUDENT_PROFILES, studentId);
      if (!profile) continue;
      const id = await createDoc(COLLECTIONS.STUDENT_TASKS, {
        studentId,
        teacherId: auth.uid,
        title: d.title,
        details: d.details?.trim() || null,
        kind,
        items: kind === 'checklist' ? items : [],
        targetDays: kind === 'daily' ? d.targetDays ?? 7 : null,
        dueDate: d.dueDate ?? null,
        classInstanceId: d.classInstanceId ?? null,
        classDate: d.classDate ?? null,
        checkedItemIds: [],
        practiceLog: [],
        done: false,
        completedAt: null,
        studentNote: null,
        archived: false,
        updatedAt: nowISO(),
      });
      ids.push(id);
      await createNotification({
        recipientId: studentId,
        type: 'TASK_ASSIGNED',
        title: 'New task from your teacher',
        body: d.title + (d.dueDate ? ` — due ${d.dueDate}` : ''),
        referenceType: 'student_task',
        referenceId: id,
        actionUrl: '/student/tasks',
        actionLabel: 'Open my tasks',
      }).catch((e) => console.error('[TASK_NOTIFY]', id, e));
    }
    if (ids.length === 0) return Response.json({ error: 'Student not found' }, { status: 404 });
    return Response.json({ success: true, ids });
  } catch (error) {
    return authErrorResponse(error);
  }
}
