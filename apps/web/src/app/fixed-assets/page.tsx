'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { Building, ArrowLeftRight, Play, CheckCircle2 } from 'lucide-react';

export default function FixedAssetsFinancePage() {
  const { business } = useAuth();
  const [tab, setTab] = useState<'assets' | 'contra' | 'cost_centres' | 'budgets' | 'recurring' | 'expenses'>('assets');
  const [assets, setAssets] = useState<any[]>([]);
  const [costCentres, setCostCentres] = useState<any[]>([]);
  const [ccPnl, setCcPnl] = useState<any[]>([]);
  const [budgets, setBudgets] = useState<any[]>([]);
  const [templates, setTemplates] = useState<any[]>([]);
  const [claims, setClaims] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Forms
  const [assetName, setAssetName] = useState('');
  const [assetCost, setAssetCost] = useState('');
  const [lifeMonths, setLifeMonths] = useState('60');
  const [depPeriodYm, setDepPeriodYm] = useState(new Date().toISOString().slice(0, 7));

  const [fromAcc, setFromAcc] = useState('');
  const [toAcc, setToAcc] = useState('');
  const [contraAmt, setContraAmt] = useState('');

  const [ccCode, setCcCode] = useState('');
  const [ccName, setCcName] = useState('');

  const [expDate, setExpDate] = useState(new Date().toISOString().split('T')[0]);
  const [expCat, setExpCat] = useState('Travel');
  const [expDesc, setExpDesc] = useState('');
  const [expAmt, setExpAmt] = useState('');

  const [tplName, setTplName] = useState('');
  const [tplAmt, setTplAmt] = useState('');

  const [bAccId, setBAccId] = useState('');
  const [bAmt, setBAmt] = useState('');

  const loadAll = async () => {
    try {
      const [fa, cc, ccp, bg, rec, cl, acc] = await Promise.all([
        api.get('/api/v1/finance-gst/fixed-assets'),
        api.get('/api/v1/finance-gst/cost-centres'),
        api.get('/api/v1/finance-gst/cost-centres/pnl'),
        api.get('/api/v1/finance-gst/budgets'),
        api.get('/api/v1/finance-gst/recurring'),
        api.get('/api/v1/finance-gst/expense-claims'),
        api.get('/api/v1/accounts'),
      ]);
      setAssets(fa.assets || []);
      setCostCentres(cc.costCentres || []);
      setCcPnl(ccp.rows || []);
      setBudgets(bg.budgets || []);
      setTemplates(rec.templates || []);
      setClaims(cl.claims || []);
      const accs = acc.accounts || [];
      setAccounts(accs);
      if (accs[0] && (!fromAcc || !accs.some((a: any) => a.id === fromAcc))) setFromAcc(accs[0].id);
      const fromObj = accs.find((a: any) => a.id === fromAcc) || accs[0];
      const sameBizAccs = fromObj ? accs.filter((a: any) => a.businessId === fromObj.businessId && a.id !== fromObj.id) : accs;
      if (sameBizAccs[0] && (!toAcc || !sameBizAccs.some((a: any) => a.id === toAcc))) setToAcc(sameBizAccs[0].id);
      if (accs[0] && (!bAccId || !accs.some((a: any) => a.id === bAccId))) setBAccId(accs[0].id);
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to load finance & fixed assets' });
    }
  };

  useEffect(() => { loadAll(); }, [business?.id]);

  const addAsset = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/finance-gst/fixed-assets', { name: assetName, cost: Math.round(Number(assetCost) * 100), usefulLifeMonths: Number(lifeMonths) });
      setAssetName(''); setAssetCost('');
      setMsg({ type: 'ok', text: 'Fixed asset registered.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error' }); }
  };

  const runDep = async () => {
    try {
      const res = await api.post('/api/v1/finance-gst/fixed-assets/run-depreciation', { periodYm: depPeriodYm });
      setMsg({ type: 'ok', text: `Depreciation run (${res.periodYm}): ${res.processedCount} asset(s), Total ${formatPaise(res.totalDepreciation || 0)}` });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Depreciation error' }); }
  };

  const postContra = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/finance-gst/contra', { fromAccountId: fromAcc, toAccountId: toAcc, amount: Math.round(Number(contraAmt) * 100) });
      setContraAmt('');
      setMsg({ type: 'ok', text: 'Contra voucher posted to GL.' });
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Contra failed' }); }
  };

  const addCostCentre = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/finance-gst/cost-centres', { code: ccCode, name: ccName });
      setCcCode(''); setCcName('');
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Failed' }); }
  };

  const addBudget = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/finance-gst/budgets', { accountId: bAccId, periodYm: depPeriodYm, amount: Math.round(Number(bAmt) * 100) });
      setBAmt('');
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Failed' }); }
  };

  const addRecurring = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/finance-gst/recurring', { name: tplName, amount: Math.round(Number(tplAmt) * 100) });
      setTplName(''); setTplAmt('');
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Failed' }); }
  };

  const runRecurring = async (id: string) => {
    try {
      await api.post(`/api/v1/finance-gst/recurring/${id}/run`, {});
      setMsg({ type: 'ok', text: 'Recurring schedule executed & journal posted.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Execution skipped/failed' }); }
  };

  const addClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/finance-gst/expense-claims', {
        claimDate: expDate,
        category: expCat,
        description: expDesc,
        amount: Math.round(Number(expAmt) * 100),
      });
      setExpDesc(''); setExpAmt('');
      setMsg({ type: 'ok', text: `Expense claim submitted for ${expDate}.` });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Failed' }); }
  };

  const approveClaim = async (id: string) => {
    try {
      await api.post(`/api/v1/finance-gst/expense-claims/${id}/approve`, {});
      setMsg({ type: 'ok', text: 'Expense claim approved & posted to GL.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Approval blocked' }); }
  };

  return (
    <AppShell currentMenu="fixed_assets">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2"><Building className="w-6 h-6 text-amber-600" /> Fixed Assets, Cost Centres & Advanced Finance</h1>
            <p className="text-sm text-slate-500">Contra vouchers, Fixed Asset Depreciation, Cost Centre P&L, Budgets, Recurring Schedules & Expense Claims</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {([['assets', 'Fixed Assets'], ['contra', 'Contra'], ['cost_centres', 'Cost Centres'], ['budgets', 'Budgets'], ['recurring', 'Recurring'], ['expenses', 'Expense Claims']] as const).map(([t, l]) => (
              <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-xs font-medium ${tab === t ? 'bg-amber-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>{l}</button>
            ))}
          </div>
        </div>

        {msg && <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>{msg.text}</div>}

        {tab === 'assets' && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-end justify-between">
              <form onSubmit={addAsset} className="flex flex-wrap gap-2 items-end">
                <input value={assetName} onChange={(e) => setAssetName(e.target.value)} placeholder="Asset Name" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
                <input type="number" step="0.01" value={assetCost} onChange={(e) => setAssetCost(e.target.value)} placeholder="Cost (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-32" required />
                <input type="number" value={lifeMonths} onChange={(e) => setLifeMonths(e.target.value)} placeholder="Life (mo)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-24" required />
                <button type="submit" className="bg-amber-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Add Asset</button>
              </form>
              <div className="flex gap-2 items-center">
                <input type="month" value={depPeriodYm} onChange={(e) => setDepPeriodYm(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" />
                <button onClick={runDep} className="bg-slate-900 text-white rounded-lg px-3 py-2 text-sm font-medium flex items-center gap-1"><Play className="w-4 h-4" /> Run Depreciation</button>
              </div>
            </div>
            <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-xs uppercase text-slate-600">
                  <tr><th className="px-4 py-2 text-left">Code</th><th className="px-4 py-2 text-left">Asset</th><th className="px-4 py-2 text-right">Cost</th><th className="px-4 py-2 text-right">Acc. Dep</th><th className="px-4 py-2 text-right">NBV</th><th className="px-4 py-2 text-left">Last Run</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {assets.map((a) => (
                    <tr key={a.id}><td className="px-4 py-2 font-mono">{a.code}</td><td className="px-4 py-2">{a.name}</td><td className="px-4 py-2 text-right">{formatPaise(a.cost)}</td><td className="px-4 py-2 text-right">{formatPaise(a.accumulatedDep)}</td><td className="px-4 py-2 text-right font-semibold">{formatPaise(a.netBookValue)}</td><td className="px-4 py-2">{a.lastDepYm || '-'}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'contra' && (
          <form onSubmit={postContra} className="bg-white p-5 rounded-xl border border-slate-200 max-w-2xl space-y-4">
            <h2 className="font-semibold text-slate-800 flex items-center gap-2"><ArrowLeftRight className="w-4 h-4 text-amber-600" /> Record Contra Voucher (Cash / Bank Transfer)</h2>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <select value={fromAcc} onChange={(e) => setFromAcc(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm">{accounts.map((a) => <option key={a.id} value={a.id}>From: {a.code} {a.name}</option>)}</select>
              <select value={toAcc} onChange={(e) => setToAcc(e.target.value)} className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm">{accounts.map((a) => <option key={a.id} value={a.id}>To: {a.code} {a.name}</option>)}</select>
              <input type="number" step="0.01" value={contraAmt} onChange={(e) => setContraAmt(e.target.value)} placeholder="Amount (Rs)" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
            </div>
            <button type="submit" className="bg-amber-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Post Contra Journal</button>
          </form>
        )}

        {tab === 'cost_centres' && (
          <div className="space-y-4">
            <form onSubmit={addCostCentre} className="bg-white p-4 rounded-xl border border-slate-200 flex gap-3">
              <input value={ccCode} onChange={(e) => setCcCode(e.target.value)} placeholder="Code (CC-SOUTH)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
              <input value={ccName} onChange={(e) => setCcName(e.target.value)} placeholder="Cost Centre Name" className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1" required />
              <button type="submit" className="bg-amber-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Add Cost Centre</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {ccPnl.map((r) => (
                <div key={r.costCentreId} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span className="font-medium">{r.code} — {r.name}</span>
                  <span>Income: {formatPaise(r.income)} | Expense: {formatPaise(r.expense)} | Net: {formatPaise(r.netProfit)}</span>
                </div>
              ))}
              {ccPnl.length === 0 && costCentres.length === 0 && <p className="text-sm text-slate-500">No cost centres yet.</p>}
            </div>
          </div>
        )}

        {tab === 'budgets' && (
          <div className="space-y-4">
            <form onSubmit={addBudget} className="bg-white p-4 rounded-xl border border-slate-200 flex gap-3">
              <select value={bAccId} onChange={(e) => setBAccId(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1">{accounts.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select>
              <input type="number" step="0.01" value={bAmt} onChange={(e) => setBAmt(e.target.value)} placeholder="Budget Amount (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
              <button type="submit" className="bg-amber-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Set Budget</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {budgets.map((b) => (
                <div key={b.id} className="py-2 border-b border-slate-100 text-sm flex justify-between">
                  <span>{b.periodYm} — {b.accountName}</span>
                  <span>Budget: {formatPaise(b.amount)} | Actual: {formatPaise(b.actual)} | Variance: {formatPaise(b.variance)}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'recurring' && (
          <div className="space-y-4">
            <form onSubmit={addRecurring} className="bg-white p-4 rounded-xl border border-slate-200 flex gap-3">
              <input value={tplName} onChange={(e) => setTplName(e.target.value)} placeholder="Schedule Name (Office Rent)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1" required />
              <input type="number" step="0.01" value={tplAmt} onChange={(e) => setTplAmt(e.target.value)} placeholder="Amount (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
              <button type="submit" className="bg-amber-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Save Schedule</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {templates.map((t) => (
                <div key={t.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                  <span>{t.name} (Next: {t.nextRunDate})</span>
                  <button onClick={() => runRecurring(t.id)} className="px-3 py-1 bg-slate-900 text-white rounded text-xs">Execute Now</button>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'expenses' && (
          <div className="space-y-4">
            <form onSubmit={addClaim} className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-3 items-center">
              <input type="date" value={expDate} onChange={(e) => setExpDate(e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" title="Expense Date" required />
              <input value={expCat} onChange={(e) => setExpCat(e.target.value)} placeholder="Category" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" required />
              <input value={expDesc} onChange={(e) => setExpDesc(e.target.value)} placeholder="Description" className="border border-slate-300 rounded-lg px-3 py-2 text-sm flex-1" required />
              <input type="number" step="0.01" value={expAmt} onChange={(e) => setExpAmt(e.target.value)} placeholder="Amount (Rs)" className="border border-slate-300 rounded-lg px-3 py-2 text-sm w-32" required />
              <button type="submit" className="bg-amber-600 text-white rounded-lg px-4 py-2 text-sm font-medium">Submit Claim</button>
            </form>
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              {claims.map((c) => (
                <div key={c.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                  <span>{c.claimDate} • {c.claimantName} • {c.category}: {c.description}</span>
                  <div className="flex items-center gap-3">
                    <span className="font-semibold">{formatPaise(c.amount)}</span>
                    {c.status === 'pending' ? (
                      <button onClick={() => approveClaim(c.id)} className="px-2.5 py-1 bg-emerald-600 text-white rounded text-xs flex items-center gap-1"><CheckCircle2 className="w-3 h-3" /> Approve</button>
                    ) : (
                      <span className="text-xs px-2 py-0.5 rounded bg-emerald-50 text-emerald-700">{c.status}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
