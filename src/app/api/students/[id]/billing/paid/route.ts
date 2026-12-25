/**
 * API: POST /api/students/[id]/billing/paid  { undo?: boolean }
 *
 * The teacher received the payment (cash, UPI, approved screenshot): every
 * hour due so far is paid and counting starts again. undo takes back the
 * last one. Teacher / admin.
 */

import { NextRequest } from 'next/server';
import { requireAuth, authErrorResponse } from '@/lib/auth/middleware';
import { markHoursPaid } from '@/lib/billing/hour-billing';
import { z } from 'zod';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
  try {
    await requireAuth(request, ['teacher', 'super_admin']);
    const parsed = z.object({ undo: z.boolean().optional() }).safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return Response.json({ error: 'Invalid request' }, { status: 400 });
    return Response.json(await markHoursPaid(params.id, parsed.data.undo ?? false));
  } catch (error) {
    return authErrorResponse(error);
  }
}
