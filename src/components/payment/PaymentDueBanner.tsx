/**
 * Student home: pay-after-N-hours status. "Payment pending" (with the upload
 * button) once the hours are used up; "screenshot received" while the
 * teacher reviews it; otherwise a quiet count of hours since the last payment.
 */

'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useAuthContext } from '@/components/layout/AuthProvider';

interface Billing {
  enabled: boolean;
  everyHours: number | null;
  hoursSinceLastPayment: number;
  pending: boolean;
  awaitingReview: boolean;
  linkLocked: boolean;
}

export function PaymentDueBanner() {
  const { user, apiFetch } = useAuthContext();
  const [b, setB] = useState<Billing | null>(null);

  useEffect(() => {
    if (!user) return;
    apiFetch(`/api/students/${user.uid}/billing`)
      .then((r) => (r.ok ? r.json() : null))
      .then(setB)
      .catch(() => setB(null));
  }, [user, apiFetch]);

  if (!b?.enabled) return null;

  if (b.pending && b.linkLocked) {
    return (
      <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 space-y-2">
        <p className="font-semibold text-amber-900 text-sm">💰 Payment pending</p>
        <p className="text-sm text-amber-800">
          You have completed <strong>{b.hoursSinceLastPayment} hours</strong> of classes since your last payment
          (payment is due every {b.everyHours} hours). Please make your payment and upload the screenshot —
          your class link will appear again as soon as it is uploaded.
        </p>
        <Link href="/student/payment/upload" className="btn-primary text-xs px-3 py-1.5 inline-block">
          Upload payment screenshot
        </Link>
      </div>
    );
  }
  if (b.awaitingReview) {
    return (
      <div className="rounded-xl border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-900">
        ✅ Payment screenshot received — your teacher will confirm it. Your class link is available.
      </div>
    );
  }
  return (
    <p className="text-xs text-gray-500">
      💰 Classes since your last payment: <strong>{b.hoursSinceLastPayment}</strong> of {b.everyHours} hours
    </p>
  );
}
