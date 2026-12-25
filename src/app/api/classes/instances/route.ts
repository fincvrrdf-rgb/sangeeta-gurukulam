/**
 * API: /api/classes/instances
 *
 * GET  — List class instances for a date range (query params: from, to, slotId?)
 * POST — Create a class instance manually (teacher/admin)
 */

import { NextRequest } from 'next/server';
import { requireAuth, authErrorResponse } from '@/lib/auth/middleware';
import { createDoc, getDoc, queryDocs, nowISO } from '@/lib/firebase/firestore';
import { writeAuditLog, extractRequestMeta } from '@/services/audit/log';
import { COLLECTIONS, DEFAULT_BATCH_MEET_LINKS } from '@/domain/constants';
import type { ClassInstance, ClassSlot } from '@/domain/types';
import type { QueryConstraint } from '@/lib/firebase/firestore';
import { z } from 'zod';
import { parseSchedule } from '@/lib/classes/student-schedule';
import { classStudentIds, sameSlotKey, isCancelledClass, startMs, SAME_LESSON_WINDOW_MS } from '@/lib/classes/dedupe';
import { evaluateHourBilling } from '@/lib/billing/hour-billing';
import { loadLinkContext, resolveClassLink } from '@/lib/classes/links';

export const dynamic = 'force-dynamic';

const CreateInstanceSchema = z.object({
  slotId: z.string().min(1),
  scheduledDate: z.string().min(1),
  scheduledStartTime: z.string().min(1),
  scheduledEndTime: z.string().min(1),
});

export async function GET(request: NextRequest) {
  try {
    const auth = await requireAuth(request, ['student', 'teacher', 'super_admin']);

    const { searchParams } = new URL(request.url);
    const from = searchParams.get('from');
    const to = searchParams.get('to');
    const slotId = searchParams.get('slotId');

    if (!from || !to) {
      return Response.json({ error: 'Missing required query params: from, to' }, { status: 400 });
    }

    // Normalise date range: treat bare dates as IST day boundaries
    const fromStr = from.length === 10 ? `${from}T00:00:00+05:30` : from;
    const toStr = to.length === 10 ? `${to}T23:59:59+05:30` : to;

    const constraints: QueryConstraint[] = [
      { type: 'where', field: 'scheduledStartTime', op: '>=', value: fromStr },
      { type: 'where', field: 'scheduledStartTime', op: '<=', value: toStr },
    ];

    if (slotId) {
      constraints.push({ type: 'where', field: 'slotId', op: '==', value: slotId });
    }

    let instances = await queryDocs<ClassInstance>(COLLECTIONS.CLASS_INSTANCES, constraints);

    // Step 1: resolve ALL batchBandId → code BEFORE filtering (needed for fallback match).
    // Also capture each band's stable meetLink — every class of a batch uses ONE link.
    const allBandIds = [...new Set(instances.map((i) => i.batchBandId).filter(Boolean))];
    const batchCodeMap: Record<string, string> = {};
    const batchLinkMap: Record<string, string> = {};
    for (const bandId of allBandIds) {
      const band = await getDoc<Record<string, unknown>>(COLLECTIONS.BATCH_BANDS, bandId);
      if (band) {
        batchCodeMap[bandId] = band.code as string;
        if (band.meetLink) batchLinkMap[bandId] = band.meetLink as string;
      }
    }

    // Step 2: role-based filtering
    if (auth.role === 'teacher') {
      instances = instances.filter((i) => i.teacherId === auth.uid);
    } else if (auth.role === 'student') {
      // getDoc by UID — student profile doc ID always equals user UID
      const studentProfile = await getDoc<Record<string, unknown>>(COLLECTIONS.STUDENT_PROFILES, auth.uid);
      const batchBandId = (studentProfile?.currentBatchBandId as string) || '';

      if (!batchBandId) {
        return Response.json({ success: true, instances: [], noBatch: true });
      }

      // Resolve student's batch code (may not be in batchCodeMap if student has no instances yet)
      const studentBatchCode = batchCodeMap[batchBandId]
        || ((await getDoc<Record<string, unknown>>(COLLECTIONS.BATCH_BANDS, batchBandId))?.code as string | undefined)
        || '';

      const mySchedule = parseSchedule(studentProfile?.classSchedule);
      instances = instances.filter((i) => {
        const raw = i as unknown as Record<string, unknown>;
        const ids = classStudentIds(raw);
        // Own, group and extra classes: only if this student is in it
        if (ids.length) return ids.includes(auth.uid);
        // Batch classes: only for students without their own schedule
        if (mySchedule) return false;
        // Primary match: exact batchBandId
        if (i.batchBandId === batchBandId) return true;
        // Fallback: same batch code (handles re-seeded IDs)
        if (studentBatchCode && batchCodeMap[i.batchBandId] === studentBatchCode) return true;
        return false;
      });
    }

    // Same students at the same start time is one class (e.g. a regular class
    // plus an extra class added for that slot): show it once, preferring the
    // class the teacher added herself
    {
      const bySlot = new Map<string, ClassInstance>();
      const keep: ClassInstance[] = [];
      for (const i of instances) {
        const raw = i as unknown as Record<string, unknown>;
        const slot = isCancelledClass(raw) ? null : sameSlotKey(raw);
        if (!slot) { keep.push(i); continue; }
        const prev = bySlot.get(slot);
        if (!prev) { bySlot.set(slot, i); continue; }
        if ((raw.kind === 'extra') && (prev as unknown as Record<string, unknown>).kind !== 'extra') bySlot.set(slot, i);
      }
      instances = [...keep, ...bySlot.values()];

      // A regular class with a class the teacher added for the same student
      // that day, within a few hours, is the same lesson: show the added one
      const added = instances.filter((i) => {
        const raw = i as unknown as Record<string, unknown>;
        return raw.kind === 'extra' && !isCancelledClass(raw);
      });
      instances = instances.filter((i) => {
        const raw = i as unknown as Record<string, unknown>;
        const ids = classStudentIds(raw);
        if (raw.kind === 'extra' || ids.length !== 1 || isCancelledClass(raw)) return true;
        const date = String(raw.scheduledStartTime ?? '').slice(0, 10);
        return !added.some((e) => {
          const er = e as unknown as Record<string, unknown>;
          return String(er.scheduledStartTime ?? '').slice(0, 10) === date
            && classStudentIds(er).includes(ids[0])
            && Math.abs(startMs(er) - startMs(raw)) <= SAME_LESSON_WINDOW_MS;
        });
      });
    }

    // Step 3: compute enrolled learner count per batch (students + co-learners)
    const enrolledByBatch: Record<string, number> = {};
    if (instances.length > 0) {
      const allProfiles = await queryDocs<Record<string, unknown>>(COLLECTIONS.STUDENT_PROFILES, []);
      for (const p of allProfiles) {
        if (p.isActive === false) continue;
        const bid = p.currentBatchBandId as string;
        if (!bid) continue;
        enrolledByBatch[bid] = (enrolledByBatch[bid] ?? 0) + 1;
        if (p.dependentName) enrolledByBatch[bid] += 1; // co-learner
      }
    }

    // Step 4: attach batch code + meet link + enrolled count to every instance.
    // ONE stable link per batch: the band's stored meetLink (admin-editable) or the
    // batch default. Per-instance googleMeetLink is deliberately ignored so every
    // date of a batch shows the same link students already use.
    const linkCtx = await loadLinkContext();
    instances = instances.map((i) => {
      const raw = i as unknown as Record<string, unknown>;
      const code = batchCodeMap[i.batchBandId] ?? (raw.batchBand as string) ?? '';
      const ids = classStudentIds(raw);
      const link = resolveClassLink(raw, linkCtx)
        || batchLinkMap[i.batchBandId] || DEFAULT_BATCH_MEET_LINKS[code] || null;
      const enrolledCount = ids.length || (enrolledByBatch[i.batchBandId] ?? 0);
      return {
        ...i,
        batchBand: code,
        meetLink: link,
        googleMeetLink: link,
        enrolledCount,
        kind: (raw.kind as string) ?? 'regular',
        isGroup: ids.length > 1,
        groupSize: ids.length,
      };
    });

    // Pay-after-N-hours students: once the hours are used up, the class link
    // is withheld until they upload a payment screenshot
    if (auth.role === 'student') {
      const billing = await evaluateHourBilling(auth.uid);
      if (billing?.linkLocked) {
        instances = instances.map((i) => ({ ...i, meetLink: null, googleMeetLink: null, customMeetLink: null }) as typeof i);
        return Response.json({
          success: true,
          instances,
          paymentLock: { hoursSinceLastPayment: billing.hoursSinceLastPayment, everyHours: billing.everyHours },
        });
      }
    }

    return Response.json({ success: true, instances });
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request, ['teacher', 'super_admin']);
    const body = await request.json();
    const parsed = CreateInstanceSchema.safeParse(body);

    if (!parsed.success) {
      return Response.json({ error: 'Invalid request', details: parsed.error.flatten() }, { status: 400 });
    }

    const { slotId, scheduledDate, scheduledStartTime, scheduledEndTime } = parsed.data;

    // Verify slot exists
    const slot = await getDoc<ClassSlot>(COLLECTIONS.CLASS_SLOTS, slotId);
    if (!slot) {
      return Response.json({ error: 'Class slot not found' }, { status: 404 });
    }

    const instanceId = await createDoc(COLLECTIONS.CLASS_INSTANCES, {
      slotId,
      teacherId: slot.teacherId,
      batchBandId: slot.batchBandId,
      scheduledStartTime,
      scheduledEndTime,
      timezone: slot.timezone,
      status: 'scheduled',
      cancellationReason: null,
      rescheduleTargetInstanceId: null,
      googleMeetLink: null,
      googleCalendarEventId: null,
      lessonPlanItemId: null,
      teachingUnitId: null,
      notifiedCancellation: false,
    });

    const { ipAddress, userAgent } = extractRequestMeta(request);
    await writeAuditLog({
      actorId: auth.uid,
      actorRole: auth.role,
      action: 'CLASS_INSTANCE_CREATED',
      entityType: 'class_instance',
      entityId: instanceId,
      newState: { slotId, scheduledDate, scheduledStartTime, scheduledEndTime },
      ipAddress,
      userAgent,
    });

    return Response.json({ success: true, instanceId });
  } catch (error) {
    return authErrorResponse(error);
  }
}
