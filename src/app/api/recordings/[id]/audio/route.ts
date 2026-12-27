/**
 * API: GET /api/recordings/[id]/audio
 *
 * The recording's audio bytes, served through our server. Used by the
 * teacher's "Re-run AI check": the browser can't read the file straight from
 * Storage (no CORS on the bucket), but it can read it from here. Practice
 * recordings are small (64 kbps, ≤ 5 minutes ≈ 2.5 MB). Teacher / admin, or
 * the student who made it.
 */

import { NextRequest } from 'next/server';
import { requireAuth, authErrorResponse } from '@/lib/auth/middleware';
import { getDoc } from '@/lib/firebase/firestore';
import { adminStorage } from '@/lib/firebase/admin';
import { COLLECTIONS } from '@/domain/constants';

export const dynamic = 'force-dynamic';

const MAX_BYTES = 4 * 1024 * 1024; // response size limit on our host

export async function GET(request: NextRequest, { params }: { params: { id: string } }) {
  try {
    const auth = await requireAuth(request, ['student', 'teacher', 'super_admin']);
    const rec = await getDoc<Record<string, unknown>>(COLLECTIONS.PRACTICE_RECORDINGS, params.id);
    if (!rec) return Response.json({ error: 'Recording not found' }, { status: 404 });
    if (auth.role === 'student' && rec.studentId !== auth.uid) {
      return Response.json({ error: 'Access denied' }, { status: 403 });
    }
    const path = rec.storagePath as string | undefined;
    if (!path || rec.storageProvider === 'supabase') {
      return Response.json({ error: 'This recording is not stored where it can be checked.' }, { status: 404 });
    }
    const file = adminStorage.bucket().file(path);
    const [meta] = await file.getMetadata();
    if (Number(meta.size ?? 0) > MAX_BYTES) {
      return Response.json({ error: 'This recording is too long to re-check here.' }, { status: 413 });
    }
    const [bytes] = await file.download();
    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': (rec.mimeType as string) || (meta.contentType as string) || 'audio/webm',
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    if (error instanceof Error && !('statusCode' in error)) {
      console.error('[RECORDING_AUDIO]', params.id, error);
      return Response.json({ error: 'Could not read the recording.' }, { status: 500 });
    }
    return authErrorResponse(error);
  }
}
