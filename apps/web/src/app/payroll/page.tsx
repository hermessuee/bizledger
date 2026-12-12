'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { Wallet, FileCheck2, Landmark } from 'lucide-react';

export default function PayrollPage() {
  const { business, hasPermission } = useAuth();
  const [tab, setTab] = useState<'runs' | 'components' | 'statutory' | 'reports'>('runs');
  const [runs, setRuns] = useState<any[]>([]);
  const [components, setComponents] = useState<any[]>([]);
  const [remittances, setRemittances] = useState<any[]>([]);
  const [register, setRegister] = useState<any[]>([]);
  const [periodYm, setPeriodYm] = useState(new Date().toISOString().slice(0, 7));
  const [compCode, setCompCode] = useState('');
  const [compName, setCompName] = useState('');
  const [compFormula, setCompFormula] = useState('');
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadAll = async (bizId?: string) => {
    const activeBiz = bizId ?? business?.id;
    const [rRes, cRes, sRes, repRes] = await Promise.allSettled([
      api.get('/api/v1/hr/payroll/runs'),
      hasPermission('payroll_prepare', 'view') ? api.get('/api/v1/hr/salary-components') : Promise.resolve({ components: [] }),
      api.get('/api/v1/hr/statutory/remittances'),
      hasPermission('hr_reports', 'view') ? api.get('/api/v1/hr/reports/register') : Promise.resolve({ rows: [] }),
    ]);
    if (activeBiz && business?.id && activeBiz !== business.id) return;
    if (rRes.status === 'fulfilled') setRuns(rRes.value.runs || []);
    if (cRes.status === 'fulfilled') setComponents(cRes.value.components || []);
    if (sRes.status === 'fulfilled') setRemittances(sRes.value.remittances || []);
    if (repRes.status === 'fulfilled') setRegister(repRes.value.rows || []);
  };

  useEffect(() => {
    setRuns([]); setComponents([]); setRemittances([]); setRegister([]);
    loadAll(business?.id);
  }, [business?.id]);

  const prepareDraft = async () => {
    try {
      await api.post('/api/v1/hr/payroll/runs', { periodYm });
      setMsg({ type: 'ok', text: `Payroll draft created for ${periodYm}.` });
      await loadAll();
    } catch (err: any) { setMsg({ type: 'err', text: err?.message || 'Failed' }); }
  };

  const approveRun = async (id: string) => {
    try { await api.post(`/api/v1/hr/payroll/runs/${id}/approve`, {}); await loadAll(); }
    catch (err: any) { setMsg({ type: 'err', text: err?.message || 'Approve failed' }); }
  };

  const postRun = async (id: string) => {
    try { await api.post(`/api/v1/hr/payroll/runs/${id}/post`, {}); setMsg({ type: 'ok', text: 'Posted to Salary Payable (2060) & Statutory Liabilities.' }); await loadAll(); }
    catch (err: any) { setMsg({ type: 'err', text: err?.message || 'Post failed' }); }
  };

  const payRun = async (id: string) => {
    try { await api.post(`/api/v1/hr/payroll/runs/${id}/pay`, {}); setMsg({ type: 'ok', text: 'Salary paid cleanly from Bank.' }); await loadAll(); }
    catch (err: any) { setMsg({ type: 'err', text: err?.message || 'Pay failed' }); }
  };

  const addComponent = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/hr/salary-components', { code: compCode, name: compName, formula: compFormula || undefined });
      setCompCode(''); setCompName(''); setCompFormula('');
      await loadAll();
    } catch (err: any) { setMsg({ type: 'err', text: err?.message || 'Component invalid' }); }
  };

  const payChallan = async (id: string) => {
    try { await api.post(`/api/v1/hr/statutory/remittances/${id}/pay`, {}); await loadAll(); }
    catch (err: any) { setMsg({ type: 'err', text: err?.message || 'Challan payment failed' }); }
  };

  return (
    <AppShell currentMenu="payroll_prepare">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2"><Wallet className="w-6 h-6 text-emerald-600" /> Payroll, Salary Payable & Indian Statutory</h1>
            <p className="text-sm text-slate-500">Draft → Maker-Checker Approval → Post to 2060 Payable → Bank Payment & EPF/ESI/PT/TDS Remittance</p>
          </div>
          <div className="flex gap-1.5">
            {([['runs', 'Payroll Runs'], ['components', 'Salary Components'], ['statutory', 'Statutory Challans'], ['reports', 'Salary Register']] as const).map(([t, l]) => (
              <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-xs font-medium ${tab === t ? 'bg-emerald-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>{l}</button>
            ))}
          </div>
        </div>

        {msg && <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>{msg.text}</div>}

        {tab === 'runs' && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-center">
              <input type="month" value={periodYm} onChange={(e) => setPeriodYm(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
              <button onClick={prepareDraft} className="bg-emerald-600 text-white rounded-lg px-4 py-2 text-sm font-medium">1. Prepare Payroll Draft</button>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
              {runs.map((pr) => (
                <div key={pr.id} className="py-3 border-b border-slate-100 text-sm flex flex-wrap justify-between items-center gap-2">
                  <div>
                    <span className="font-semibold">{pr.periodYm}</span> • Status: <span className="uppercase text-xs px-2 py-0.5 rounded bg-slate-100">{pr.status}</span> • Payment: <span className="uppercase text-xs px-2 py-0.5 rounded bg-indigo-50 text-indigo-800">{pr.paymentState}</span>
                    <div className="text-xs text-slate-500 mt-1">Gross: {formatPaise(pr.totalGross)} | Deductions: {formatPaise(pr.totalDeductions)} | Net Payable: {formatPaise(pr.totalNet)} | Paid: {formatPaise(pr.paidAmount || 0)} | Employer Cost: {formatPaise(pr.employerCost || 0)}</div>
                  </div>
                  <div className="flex gap-2">
                    {pr.status === 'draft' && pr.approvalStatus !== 'approved' && <button onClick={() => approveRun(pr.id)} className="px-3 py-1 bg-sky-600 text-white rounded text-xs">2. Approve</button>}
                    {pr.status === 'draft' && pr.approvalStatus === 'approved' && <button onClick={() => postRun(pr.id)} className="px-3 py-1 bg-indigo-600 text-white rounded text-xs">3. Post to Payable</button>}
                    {pr.status === 'posted' && pr.paymentState !== 'paid' && <button onClick={() => payRun(pr.id)} className="px-3 py-1 bg-emerald-600 text-white rounded text-xs">4. Disburse Salary</button>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'components' && (
          <div className="space-y-4">
            <form onSubmit={addComponent} className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3">
              <input value={compCode} onChange={(e) => setCompCode(e.target.value)} placeholder="Code (e.g. SPECIAL)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
              <input value={compName} onChange={(e) => setCompName(e.target.value)} placeholder="Component Name" className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1" required />
              <input value={compFormula} onChange={(e) => setCompFormula(e.target.value)} placeholder="Formula (e.g. BASIC * 0.1)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1" />
              <button type="submit" className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-medium">Add Component</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {components.map((c) => <div key={c.id} className="py-2 border-b border-slate-100 text-sm flex justify-between"><span>{c.code} — {c.name} ({c.category})</span><span className="font-mono text-xs">{c.formula || formatPaise(c.fixedAmount)}</span></div>)}
            </div>
          </div>
        )}

        {tab === 'statutory' && (
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <h2 className="font-semibold text-sm mb-3 flex items-center gap-1"><Landmark className="w-4 h-4 text-indigo-600" /> EPF / ESIC / PT / TDS Liabilities & Challans</h2>
            {remittances.map((r) => (
              <div key={r.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                <span>{r.periodYm} • <strong>{r.statutoryType.toUpperCase()}</strong> • Due {r.dueDate} • {formatPaise(r.amountDue)}</span>
                {r.status === 'due' ? <button onClick={() => payChallan(r.id)} className="px-3 py-1 bg-indigo-600 text-white rounded text-xs">Record Remittance</button> : <span className="text-xs text-emerald-700 font-medium">Paid ({r.challanNo})</span>}
              </div>
            ))}
          </div>
        )}

        {tab === 'reports' && (
          <div className="bg-white rounded-xl border border-slate-200 p-4">
            <h2 className="font-semibold text-sm mb-2 flex items-center gap-1"><FileCheck2 className="w-4 h-4 text-slate-600" /> Employee Salary Register</h2>
            {register.map((row, idx) => (
              <div key={idx} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                <span>{row.periodYm} • {row.empCode} {row.name}</span>
                <span>Gross: {formatPaise(row.gross)} | Net: {formatPaise(row.net)} ({row.paymentState})</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </AppShell>
  );
}
