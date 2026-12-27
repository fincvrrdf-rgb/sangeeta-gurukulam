/**
 * API: GET/PUT /api/class-notes
 *
 * "What I taught today" — one note per class, shared by its students.
 * GET — student: notes for their classes. Teacher/admin: ?studentId= or
 *       ?classInstanceId=.
 * PUT — teacher/admin: { classInstanceId, studentIds, date, taught }. An empty
 *       note removes it. Students are told the first time a note is added.
 */

import { NextRequest } from 'next/server';
import { requireAuth, authErrorResponse } from '@/lib/auth/middleware';
import { deleteDoc, getDoc, queryDocs, setDoc, nowISO } from '@/lib/firebase/firestore';
import { COLLECTIONS } from '@/domain/constants';
import { createNotification } from '@/services/notifications/create';
import type { ClassNote } from '@/lib/tasks/tasks';
import { z } from 'zod';

export const dynamic = 'force-dynamic';

type Doc = Record<string, unknown> & { id: string };

const toNote = (d: Doc): ClassNote => ({
  id: d.id,
  classInstanceId: String(d.classInstanceId ?? d.id),
  studentIds: Array.isArray(d.studentIds) ? d.studentIds.map(String) : [],
  date: String(d.date ?? ''),
  taught: String(d.taught ?? ''),
  teacherId: String(d.teacherId ?? ''),
  updatedAt: String(d.updatedAt ?? ''),
});

export async function GET(request: NextRequest) {
  try {
    const auth = await requireAuth(request, ['student', 'teacher', 'super_admin']);
    const params = new URL(request.url).searchParams;
    const classInstanceId = params.get('classInstanceId');
    if (classInstanceId && auth.role !== 'student') {
      const d = await getDoc<Record<string, unknown>>(COLLECTIONS.CLASS_NOTES, classInstanceId);
      return Response.json({ notes: d ? [toNote({ ...d, id: classInstanceId })] : [] });
    }
    const studentId = auth.role === 'student' ? auth.uid : params.get('studentId');
    const raw = await queryDocs<Doc>(
      COLLECTIONS.CLASS_NOTES,
      studentId ? [{ type: 'where', field: 'studentIds', op: 'array-contains', value: studentId }] : [],
    );
    const notes = raw.map(toNote).filter((n) => n.taught).sort((a, b) => b.date.localeCompare(a.date));
    return Response.json({ notes });
  } catch (error) {
    return authErrorResponse(error);
  }
}

const Body = z.object({
  classInstanceId: z.string().min(1).max(200),
  studentIds: z.array(z.string().min(1)).min(1).max(30),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  taught: z.string().max(4000),
});

export async function PUT(request: NextRequest) {
  try {
    const auth = await requireAuth(request, ['teacher', 'super_admin']);
    const parsed = Body.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return Response.json({ error: 'Invalid note' }, { status: 400 });
    const { classInstanceId, studentIds, date, taught } = parsed.data;
    const text = taught.trim();
    const existing = await getDoc<Record<string, unknown>>(COLLECTIONS.CLASS_NOTES, classInstanceId);

    if (!text) {
      if (existing) await deleteDoc(COLLECTIONS.CLASS_NOTES, classInstanceId);
      return Response.json({ note: null });
    }
    await setDoc(COLLECTIONS.CLASS_NOTES, classInstanceId, {
      classInstanceId,
      studentIds: [...new Set(studentIds)],
      date,
      taught: text,
      teacherId: auth.uid,
      createdAt: (existing?.createdAt as string) ?? nowISO(),
    });
    if (!existing?.taught) {
      await Promise.all([...new Set(studentIds)].map((sid) => createNotification({
        recipientId: sid,
        type: 'CLASS_NOTE_ADDED',
        title: 'Notes from your class',
        body: `What you learnt on ${date}: ${text.slice(0, 160)}${text.length > 160 ? '…' : ''}`,
        referenceType: 'class_note',
        referenceId: classInstanceId,
        actionUrl: '/student/tasks',
        actionLabel: 'Open my tasks',
      }).catch(() => '')));
    }
    const saved = await getDoc<Record<string, unknown>>(COLLECTIONS.CLASS_NOTES, classInstanceId);
    return Response.json({ note: saved ? toNote({ ...saved, id: classInstanceId }) : null });
  } catch (error) {
    return authErrorResponse(error);
  }
}
