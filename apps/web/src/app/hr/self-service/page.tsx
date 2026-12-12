'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { UserCheck } from 'lucide-react';

export default function EssPage() {
  const { business } = useAuth();
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    setErr(null);
    api.get('/api/v1/hr/ess/me').then(setData).catch((e: any) => setErr(e?.message || 'ESS profile not linked to your user'));
  }, [business?.id]);

  return (
    <AppShell currentMenu="hr_ess">
      <div className="space-y-6">
        <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2"><UserCheck className="w-6 h-6 text-indigo-600" /> Employee Self-Service (ESS)</h1>
        {err && <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-800">{err}</div>}
        {data && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 text-sm">
              <div className="font-semibold">{data.employee?.empCode} — {data.employee?.name}</div>
              <div className="text-slate-600">Department: {data.employee?.department} | Leave Balance: {data.employee?.leaveBalance}d | Tax Regime: {String(data.employee?.taxRegime || 'new').toUpperCase()}</div>
            </div>
            <div className="bg-white p-4 rounded-xl border border-slate-200 text-sm">
              <h2 className="font-semibold mb-2">My Payslips</h2>
              {(data.payslips || []).map((p: any) => (
                <div key={p.runId} className="py-1.5 border-b border-slate-100 flex justify-between">
                  <span>{p.periodYm}</span>
                  <span>Gross: {formatPaise(p.slip?.gross || 0)} | Net: {formatPaise(p.slip?.net || 0)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
