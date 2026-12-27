/**
 * API: PATCH/DELETE /api/tasks/[id]
 *
 * PATCH, by the student who owns the task:
 *   { action: 'toggleItem', itemId, checked }   tick a checklist step
 *   { action: 'practised', date?, done }        mark a practice day (today or the last 7 days)
 *   { action: 'complete', done }                finish / reopen a one-off task
 *   { action: 'note', note }                    a note for the teacher
 * PATCH, by a teacher/admin:
 *   { action: 'edit', title?, details?, dueDate?, targetDays?, items? }
 *   { action: 'archive', archived }
 * When a task becomes complete, the teacher who gave it is told.
 * DELETE — teacher/admin.
 */

import { NextRequest } from 'next/server';
import { randomUUID } from 'crypto';
import { requireAuth, authErrorResponse } from '@/lib/auth/middleware';
import { getDoc, updateDoc, deleteDoc, nowISO } from '@/lib/firebase/firestore';
import { COLLECTIONS } from '@/domain/constants';
import { createNotification } from '@/services/notifications/create';
import { toTask, taskProgress, istToday, addDays } from '@/lib/tasks/tasks';
import { z } from 'zod';

export const dynamic = 'force-dynamic';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Body = z.discriminatedUnion('action', [
  z.object({ action: z.literal('toggleItem'), itemId: z.string().min(1), checked: z.boolean() }),
  z.object({ action: z.literal('practised'), date: date.optional(), done: z.boolean() }),
  z.object({ action: z.literal('complete'), done: z.boolean() }),
  z.object({ action: z.literal('note'), note: z.string().max(1000) }),
  z.object({
    action: z.literal('edit'),
    title: z.string().trim().min(1).max(200).optional(),
    details: z.string().max(3000).nullable().optional(),
    dueDate: date.nullable().optional(),
    targetDays: z.number().int().min(1).max(366).optional(),
    items: z.array(z.object({ id: z.string().optional(), text: z.string().trim().min(1).max(300) })).max(40).optional(),
  }),
  z.object({ action: z.literal('archive'), archived: z.boolean() }),
]);

const STUDENT_ACTIONS = new Set(['toggleItem', 'practised', 'complete', 'note']);

export async function PATCH(request: NextRequest, { params }: { params: { id: string } }) {
  try {
    const auth = await requireAuth(request, ['student', 'teacher', 'super_admin']);
    const parsed = Body.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return Response.json({ error: 'Invalid request' }, { status: 400 });
    const raw = await getDoc<Record<string, unknown>>(COLLECTIONS.STUDENT_TASKS, params.id);
    if (!raw) return Response.json({ error: 'Task not found' }, { status: 404 });
    const task = toTask({ ...raw, id: params.id });
    const body = parsed.data;

    const isStudent = auth.role === 'student';
    if (isStudent && (task.studentId !== auth.uid || !STUDENT_ACTIONS.has(body.action))) {
      return Response.json({ error: 'Access denied' }, { status: 403 });
    }
    if (!isStudent && STUDENT_ACTIONS.has(body.action) && body.action !== 'complete') {
      return Response.json({ error: 'Only the student can do that' }, { status: 403 });
    }

    const updates: Record<string, unknown> = { updatedAt: nowISO() };
    const next = { ...task };
    switch (body.action) {
      case 'toggleItem': {
        const set = new Set(task.checkedItemIds);
        if (body.checked) set.add(body.itemId); else set.delete(body.itemId);
        next.checkedItemIds = [...set];
        updates.checkedItemIds = next.checkedItemIds;
        break;
      }
      case 'practised': {
        const today = istToday();
        const day = body.date ?? today;
        if (day > today || day < addDays(today, -7)) {
          return Response.json({ error: 'You can only mark today or the last 7 days' }, { status: 400 });
        }
        const set = new Set(task.practiceLog);
        if (body.done) set.add(day); else set.delete(day);
        next.practiceLog = [...set].sort();
        updates.practiceLog = next.practiceLog;
        break;
      }
      case 'complete':
        next.done = body.done;
        updates.done = body.done;
        break;
      case 'note':
        updates.studentNote = body.note.trim() || null;
        break;
      case 'edit':
        if (body.title !== undefined) updates.title = body.title;
        if (body.details !== undefined) updates.details = body.details?.trim() || null;
        if (body.dueDate !== undefined) updates.dueDate = body.dueDate;
        if (body.targetDays !== undefined && task.kind === 'daily') updates.targetDays = body.targetDays;
        if (body.items !== undefined && task.kind === 'checklist') {
          updates.items = body.items.map((i) => ({ id: i.id || randomUUID().slice(0, 8), text: i.text }));
        }
        break;
      case 'archive':
        updates.archived = body.archived;
        break;
    }

    // Became complete (or reopened)?
    const before = taskProgress(task).complete;
    const after = taskProgress({ ...next, done: next.done }).complete;
    if (after && !before) updates.completedAt = nowISO();
    if (!after && before && body.action !== 'archive' && body.action !== 'note' && body.action !== 'edit') {
      updates.completedAt = null;
      if (task.done && body.action !== 'complete') updates.done = false;
    }

    await updateDoc(COLLECTIONS.STUDENT_TASKS, params.id, updates);

    if (after && !before && isStudent && task.teacherId) {
      const profile = await getDoc<{ fullName?: string }>(COLLECTIONS.STUDENT_PROFILES, task.studentId);
      await createNotification({
        recipientId: task.teacherId,
        type: 'TASK_COMPLETED',
        title: `${profile?.fullName || 'A student'} finished a task`,
        body: task.title,
        referenceType: 'student_task',
        referenceId: params.id,
        actionUrl: '/teacher/tasks',
        actionLabel: 'See tasks',
      }).catch((e) => console.error('[TASK_DONE_NOTIFY]', params.id, e));
    }

    const saved = await getDoc<Record<string, unknown>>(COLLECTIONS.STUDENT_TASKS, params.id);
    return Response.json({ task: toTask({ ...(saved ?? raw), id: params.id }) });
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function DELETE(request: NextRequest, { params }: { params: { id: string } }) {
  try {
    await requireAuth(request, ['teacher', 'super_admin']);
    await deleteDoc(COLLECTIONS.STUDENT_TASKS, params.id);
    return Response.json({ success: true });
  } catch (error) {
    return authErrorResponse(error);
  }
}
