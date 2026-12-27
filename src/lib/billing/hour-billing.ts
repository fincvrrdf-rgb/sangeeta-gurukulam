/**
 * lib/billing/hour-billing.ts — SERVER-ONLY
 *
 * Pay-after-N-hours billing for a student (e.g. Akshayini pays after every
 * 4 hours of class). Settings live on the student profile:
 *
 *   hourBilling: {
 *     everyHours,       // hours of class per payment
 *     since,            // count classes from this date (YYYY-MM-DD)
 *     paidBlocks,       // payments the teacher has received / approved
 *     proofBlocks,      // payments covered by an uploaded screenshot (pending review)
 *     notifiedBlocks,   // payments the student was already told about
 *   }
 *
 * Hours taught = attended/late classes since `since` that have finished (or
 * whose minutes the teacher entered): the minutes the teacher entered, else
 * the class length — the same count as the teacher's attendance tables.
 * blocksDue = floor(hours / everyHours). Payment is pending while blocksDue >
 * paidBlocks; the class link is withheld while blocksDue exceeds both
 * paidBlocks and proofBlocks (no screenshot uploaded yet).
 */

import { getDoc, queryDocs, updateDoc, nowISO } from '@/lib/firebase/firestore';
import { COLLECTIONS } from '@/domain/constants';
import { createNotification } from '@/services/notifications/create';
import { classStudentIds } from '@/lib/classes/dedupe';
import { parseSchedule } from '@/lib/classes/student-schedule';
import { whatsAppLink, firstName } from '@/lib/whatsapp';

type Doc = Record<string, unknown> & { id: string };

export interface HourBilling {
  everyHours: number;
  since: string;
  paidBlocks: number;
  proofBlocks: number;
  notifiedBlocks: number;
}

export interface BillingStatus {
  enabled: boolean;
  everyHours: number | null;
  since: string | null;
  hoursTaught: number;          // since `since`
  hoursSinceLastPayment: number;
  blocksDue: number;
  paidBlocks: number;
  pending: boolean;             // payment due, not yet received
  awaitingReview: boolean;      // screenshot uploaded, not yet approved
  linkLocked: boolean;          // pending and no screenshot uploaded
}

const PRESENT = new Set(['attended', 'late']);
const round1 = (n: number) => Math.round(n * 10) / 10;

export function parseHourBilling(raw: unknown): HourBilling | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const everyHours = Number(r.everyHours);
  if (!Number.isFinite(everyHours) || everyHours <= 0) return null;
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
  return {
    everyHours,
    since: typeof r.since === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.since) ? r.since : '1970-01-01',
    paidBlocks: n(r.paidBlocks),
    proofBlocks: n(r.proofBlocks),
    notifiedBlocks: n(r.notifiedBlocks),
  };
}

/** Minutes of class the student has taken since `since` (finished classes). */
export async function minutesTaught(studentId: string, since: string, profile: Record<string, unknown> | null): Promise<number> {
  const records = (await queryDocs<Doc>(COLLECTIONS.ATTENDANCE_RECORDS, [
    { type: 'where', field: 'studentId', op: '==', value: studentId },
  ])).filter((r) => PRESENT.has(String(r.status)) && !r.isDependentRecord && r.classInstanceId);

  const instanceIds = [...new Set(records.map((r) => String(r.classInstanceId)))];
  const instances = new Map<string, Doc>();
  await Promise.all(instanceIds.map(async (id) => {
    const inst = await getDoc<Record<string, unknown>>(COLLECTIONS.CLASS_INSTANCES, id);
    if (inst) instances.set(id, { ...inst, id });
  }));

  const schedule = parseSchedule(profile?.classSchedule);
  const now = Date.now();
  // One lesson per day + start time, even if it has several copies/records
  const byLesson = new Map<string, number>();
  for (const r of records) {
    const inst = instances.get(String(r.classInstanceId));
    if (!inst) continue;
    const startIso = String(inst.scheduledStartTime ?? '');
    const date = startIso.slice(0, 10);
    if (!date || date < since) continue;
    const start = new Date(startIso).getTime();
    const end = new Date(String(inst.scheduledEndTime ?? '')).getTime();
    const entered = typeof r.durationMinutes === 'number' ? (r.durationMinutes as number) : null;
    // Only finished classes count, unless the teacher entered the minutes
    if (entered === null && !(end <= now)) continue;
    if (entered === null && String(inst.status ?? '').includes('cancel')) continue;
    let minutes = entered;
    if (minutes === null) {
      const own = classStudentIds(inst).length === 0 && schedule ? schedule.durationMinutes : null;
      minutes = own ?? (Number.isFinite(end - start) ? Math.max(0, Math.round((end - start) / 60000)) : 0);
    }
    const key = `${date}|${Math.floor(start / 60000)}`;
    byLesson.set(key, Math.max(byLesson.get(key) ?? 0, minutes));
  }
  return [...byLesson.values()].reduce((a, b) => a + b, 0);
}

function statusFrom(b: HourBilling | null, minutes: number): BillingStatus {
  if (!b) {
    return {
      enabled: false, everyHours: null, since: null, hoursTaught: 0, hoursSinceLastPayment: 0,
      blocksDue: 0, paidBlocks: 0, pending: false, awaitingReview: false, linkLocked: false,
    };
  }
  const hours = minutes / 60;
  const blocksDue = Math.floor(hours / b.everyHours + 1e-9);
  const pending = blocksDue > b.paidBlocks;
  const covered = Math.max(b.paidBlocks, b.proofBlocks);
  return {
    enabled: true,
    everyHours: b.everyHours,
    since: b.since,
    hoursTaught: round1(hours),
    hoursSinceLastPayment: round1(Math.max(0, hours - b.paidBlocks * b.everyHours)),
    blocksDue,
    paidBlocks: b.paidBlocks,
    pending,
    awaitingReview: pending && b.proofBlocks > b.paidBlocks,
    linkLocked: blocksDue > covered,
  };
}

/** Current billing status for a student (no side effects). */
export async function billingStatus(studentId: string, profile?: Record<string, unknown> | null): Promise<BillingStatus> {
  const p = profile ? await applyDec6Payment(studentId, profile) : await loadProfile(studentId);
  const b = parseHourBilling(p?.hourBilling);
  if (!b) return statusFrom(null, 0);
  return statusFrom(b, await minutesTaught(studentId, b.since, p));
}

/**
 * Status, plus — the first time a payment becomes due — a "payment pending"
 * notification to the student and to the teachers (with a WhatsApp link).
 * Never throws.
 */
export async function evaluateHourBilling(studentId: string): Promise<BillingStatus | null> {
  try {
    const profile = await loadProfile(studentId);
    const b = parseHourBilling(profile?.hourBilling);
    if (!b || profile?.isActive === false || profile?.deletedAt) return statusFrom(null, 0);
    const status = statusFrom(b, await minutesTaught(studentId, b.since, profile));
    if (status.pending && status.blocksDue > b.notifiedBlocks) {
      await updateDoc(COLLECTIONS.STUDENT_PROFILES, studentId, {
        'hourBilling.notifiedBlocks': status.blocksDue,
      });
      const name = (profile?.fullName as string) || 'Your student';
      const hrs = status.hoursSinceLastPayment;
      await createNotification({
        recipientId: studentId,
        type: 'PAYMENT_DUE',
        title: 'Payment pending',
        body: `You have completed ${hrs} hours of classes since your last payment (payment is due every ${b.everyHours} hours). ` +
          'Please make your payment and upload the payment screenshot — your class link will appear again once it is uploaded.',
        actionUrl: '/student/payment/upload',
        actionLabel: 'Upload payment screenshot',
      }).catch(() => '');
      const teachers = await queryDocs<Doc>(COLLECTIONS.USERS, [
        { type: 'where', field: 'role', op: 'in', value: ['teacher', 'super_admin'] },
      ]);
      const wa = whatsAppLink(
        (profile?.phone as string) ?? null,
        `Namaste ${firstName(name)}, you have completed ${hrs} hours of classes, so your payment is now due. ` +
          'Please pay and upload the screenshot in Sangeeta Gurukulam. Thank you!',
      );
      await Promise.all(teachers.filter((t) => t.isActive !== false).map((t) => createNotification({
        recipientId: t.id,
        type: 'PAYMENT_DUE',
        title: `${name}: payment pending`,
        body: `${name} has completed ${hrs} hours since the last payment (due every ${b.everyHours} hours). ` +
          'Their class link is hidden until they upload a payment screenshot.',
        actionUrl: wa,
        actionLabel: wa ? `Message ${firstName(name)} on WhatsApp` : null,
      }).catch(() => '')));
    }
    return status;
  } catch (err) {
    console.error('[HOUR_BILLING]', studentId, err);
    return null;
  }
}

/** Teacher received the payment (cash/UPI/approved screenshot): all due hours are paid. */
export async function markHoursPaid(studentId: string, undo = false): Promise<BillingStatus> {
  const profile = await loadProfile(studentId);
  const b = parseHourBilling(profile?.hourBilling);
  if (!b) return statusFrom(null, 0);
  const status = statusFrom(b, await minutesTaught(studentId, b.since, profile));
  const paidBlocks = undo ? Math.max(0, b.paidBlocks - 1) : Math.max(b.paidBlocks, status.blocksDue);
  await updateDoc(COLLECTIONS.STUDENT_PROFILES, studentId, {
    'hourBilling.paidBlocks': paidBlocks,
    'hourBilling.proofBlocks': undo ? Math.min(b.proofBlocks, paidBlocks) : Math.max(b.proofBlocks, paidBlocks),
    'hourBilling.notifiedBlocks': undo ? Math.min(b.notifiedBlocks, paidBlocks) : Math.max(b.notifiedBlocks, paidBlocks),
    'hourBilling.lastPaidAt': undo ? (profile?.hourBilling as Record<string, unknown>)?.lastPaidAt ?? null : nowISO(),
  });
  return statusFrom({ ...b, paidBlocks, proofBlocks: Math.max(b.proofBlocks, paidBlocks) }, status.hoursTaught * 60);
}

/** Student uploaded a payment screenshot: unlock the class link for what's due now. */
export async function recordProofUploaded(studentId: string): Promise<void> {
  const profile = await loadProfile(studentId);
  const b = parseHourBilling(profile?.hourBilling);
  if (!b) return;
  const status = statusFrom(b, await minutesTaught(studentId, b.since, profile));
  if (status.blocksDue > b.proofBlocks) {
    await updateDoc(COLLECTIONS.STUDENT_PROFILES, studentId, { 'hourBilling.proofBlocks': status.blocksDue });
  }
}

/** Teacher reviewed a screenshot: approved = paid; rejected = link locked again. */
export async function recordProofReviewed(studentId: string, approved: boolean): Promise<void> {
  const profile = await loadProfile(studentId);
  const b = parseHourBilling(profile?.hourBilling);
  if (!b) return;
  if (approved) {
    const paidBlocks = Math.max(b.paidBlocks, b.proofBlocks);
    await updateDoc(COLLECTIONS.STUDENT_PROFILES, studentId, {
      'hourBilling.paidBlocks': paidBlocks,
      'hourBilling.notifiedBlocks': Math.max(b.notifiedBlocks, paidBlocks),
      'hourBilling.lastPaidAt': nowISO(),
    });
  } else {
    await updateDoc(COLLECTIONS.STUDENT_PROFILES, studentId, { 'hourBilling.proofBlocks': b.paidBlocks });
  }
}

/**
 * One-time defaults the teacher asked for (Nov 2026): Akshayini pays after
 * every 4 hours, Divya after every 8. Both paid on 6 Dec 2026, so counting
 * starts then. Applied only
 * to a student with no payment setting yet, and only once (hourBillingSeeded),
 * so anything the teacher sets later is never overwritten.
 */
const DEFAULT_HOUR_BILLING: { match: RegExp; everyHours: number }[] = [
  { match: /akshayini/i, everyHours: 4 },
  { match: /divya/i, everyHours: 8 },
];
const DEFAULT_SINCE = '2026-12-06';

export async function seedDefaultHourBilling(profiles: Doc[]): Promise<void> {
  for (const p of profiles) {
    if (p.hourBilling) await applyDec6Payment(p.id, p);
    if (p.hourBilling || p.hourBillingSeeded || p.isActive === false || p.deletedAt) continue;
    const rule = DEFAULT_HOUR_BILLING.find((r) => r.match.test(String(p.fullName ?? '')));
    if (!rule) continue;
    await updateDoc(COLLECTIONS.STUDENT_PROFILES, p.id, {
      hourBilling: { everyHours: rule.everyHours, since: DEFAULT_SINCE, paidBlocks: 0, proofBlocks: 0, notifiedBlocks: 0, lastPaidAt: null },
      hourBillingSeeded: true,
    }).catch((e) => console.error('[HOUR_BILLING_SEED]', p.id, e));
  }
}

/** Nightly: seed defaults, then send any newly due "payment pending" notices. */
export async function evaluateAllHourBilling(profiles: Doc[]): Promise<void> {
  await seedDefaultHourBilling(profiles);
  const fresh = await queryDocs<Doc>(COLLECTIONS.STUDENT_PROFILES, []);
  for (const p of fresh) {
    if (p.hourBilling && p.isActive !== false && !p.deletedAt) await evaluateHourBilling(p.id);
  }
}

/**
 * Both students paid on 6 Dec 2026 (Divya for 8 hours, Akshayini for 4).
 * Profiles that still carry the first default (counting from 1 Nov) move to
 * counting from 6 Dec with nothing outstanding — once only, and never for a
 * setting the teacher has changed.
 */
async function applyDec6Payment(id: string, profile: Record<string, unknown>): Promise<Record<string, unknown>> {
  const hb = profile.hourBilling as Record<string, unknown> | null | undefined;
  if (!hb || hb.since !== '2026-11-01' || profile.hourBillingDec6Applied) return profile;
  if (!DEFAULT_HOUR_BILLING.some((r) => r.match.test(String(profile.fullName ?? '')))) return profile;
  const next = { ...hb, since: DEFAULT_SINCE, paidBlocks: 0, proofBlocks: 0, notifiedBlocks: 0, lastPaidAt: '2026-12-06T00:00:00+05:30' };
  await updateDoc(COLLECTIONS.STUDENT_PROFILES, id, { hourBilling: next, hourBillingDec6Applied: true })
    .catch((e) => console.error('[HOUR_BILLING_DEC6]', id, e));
  return { ...profile, hourBilling: next, hourBillingDec6Applied: true };
}

async function loadProfile(studentId: string): Promise<Record<string, unknown> | null> {
  const p = await getDoc<Record<string, unknown>>(COLLECTIONS.STUDENT_PROFILES, studentId);
  return p ? applyDec6Payment(studentId, p) : null;
}
