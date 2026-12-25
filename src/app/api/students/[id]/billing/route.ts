/**
 * API: GET/PUT /api/students/[id]/billing
 *
 * Pay-after-N-hours billing (lib/billing/hour-billing.ts).
 * GET — status (hours since last payment, pending, link locked); also sends
 *       the one-time "payment pending" notification when a payment falls due.
 *       Teacher / admin, or the student themself.
 * PUT — { everyHours: number | null, since?: 'YYYY-MM-DD' }: set or turn off.
 *       Changing it starts counting afresh from `since` (the last payment).
 *       Teacher / admin.
 */

import { NextRequest } from 'next/server';
import { requireAuth, authErrorResponse } from '@/lib/auth/middleware';
import { getDoc, updateDoc } from '@/lib/firebase/firestore';
import { COLLECTIONS } from '@/domain/constants';
import { evaluateHourBilling, billingStatus } from '@/lib/billing/hour-billing';
import { z } from 'zod';

export const dynamic = 'force-dynamic';

const istToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export async function GET(request: NextRequest, { params }: { params: { id: string } }) {
  try {
    const auth = await requireAuth(request, ['student', 'teacher', 'super_admin']);
    if (auth.role === 'student' && auth.uid !== params.id) {
      return Response.json({ error: 'Access denied' }, { status: 403 });
    }
    const status = (await evaluateHourBilling(params.id)) ?? (await billingStatus(params.id));
    return Response.json(status);
  } catch (error) {
    return authErrorResponse(error);
  }
}

const Body = z.object({
  everyHours: z.number().positive().max(200).nullable(),
  since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export async function PUT(request: NextRequest, { params }: { params: { id: string } }) {
  try {
    await requireAuth(request, ['teacher', 'super_admin']);
    const parsed = Body.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return Response.json({ error: 'Invalid setting' }, { status: 400 });
    const profile = await getDoc(COLLECTIONS.STUDENT_PROFILES, params.id);
    if (!profile) return Response.json({ error: 'Student not found' }, { status: 404 });

    const { everyHours, since } = parsed.data;
    await updateDoc(COLLECTIONS.STUDENT_PROFILES, params.id, {
      hourBilling: everyHours === null
        ? null
        : { everyHours, since: since ?? istToday(), paidBlocks: 0, proofBlocks: 0, notifiedBlocks: 0, lastPaidAt: null },
    });
    return Response.json((await evaluateHourBilling(params.id)) ?? (await billingStatus(params.id)));
  } catch (error) {
    return authErrorResponse(error);
  }
}
