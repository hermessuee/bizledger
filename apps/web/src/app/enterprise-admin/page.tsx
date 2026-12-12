'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { formatPaise } from '@bizledger/shared';
import { Network, ShieldCheck, CheckCircle, XCircle, KeyRound, Activity } from 'lucide-react';

export default function EnterpriseAdminPage() {
  const { business } = useAuth();
  const [branches, setBranches] = useState<any[]>([]);
  const [rules, setRules] = useState<any[]>([]);
  const [requests, setRequests] = useState<any[]>([]);
  const [tfaStatus, setTfaStatus] = useState<{ totpEnabled: boolean; recoveryCodesRemaining: number }>({ totpEnabled: false, recoveryCodesRemaining: 0 });
  const [tfaSetup, setTfaSetup] = useState<any>(null);
  const [tfaPassword, setTfaPassword] = useState('');
  const [totpVerifyCode, setTotpVerifyCode] = useState('');
  const [newRecoveryCodes, setNewRecoveryCodes] = useState<string[] | null>(null);
  const [drStatus, setDrStatus] = useState<any>(null);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [brCode, setBrCode] = useState('');
  const [brName, setBrName] = useState('');
  const [brAddress, setBrAddress] = useState('');

  const [ruleModule, setRuleModule] = useState('purchase_order');
  const [ruleMinAmt, setRuleMinAmt] = useState('50000');
  const [ruleLevel, setRuleLevel] = useState('1');

  const loadAll = async () => {
    try {
      const [bRes, rRes, qRes, tRes, dRes] = await Promise.all([
        api.get('/api/v1/enterprise/branches'),
        api.get('/api/v1/enterprise/approval-rules'),
        api.get('/api/v1/enterprise/approval-requests'),
        api.get('/api/v1/enterprise/2fa/status'),
        api.get('/api/v1/enterprise/disaster-recovery/verify'),
      ]);
      setBranches(bRes.branches || []);
      setRules(rRes.rules || []);
      setRequests(qRes.requests || []);
      setTfaStatus(tRes);
      setDrStatus(dRes);
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to load enterprise governance' });
    }
  };

  useEffect(() => { loadAll(); }, [business?.id]);

  const addBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/enterprise/branches', { code: brCode, name: brName, address: brAddress });
      setBrCode(''); setBrName(''); setBrAddress('');
      setMsg({ type: 'ok', text: 'Branch added to hierarchy.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Failed' }); }
  };

  const addRule = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.post('/api/v1/enterprise/approval-rules', {
        module: ruleModule,
        minAmount: Math.round(Number(ruleMinAmt || 0) * 100),
        level: Number(ruleLevel || 1),
      });
      setMsg({ type: 'ok', text: 'Approval hierarchy rule created.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Failed' }); }
  };

  const decideRequest = async (id: string, decision: 'approved' | 'rejected') => {
    try {
      await api.post(`/api/v1/enterprise/approval-requests/${id}/decide`, { decision });
      setMsg({ type: 'ok', text: `Request ${decision}.` });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Decision blocked by maker-checker policy' }); }
  };

  const start2faSetup = async () => {
    try {
      const res = await api.post('/api/v1/enterprise/2fa/setup', { currentPassword: tfaPassword });
      setTfaSetup(res);
      setNewRecoveryCodes(null);
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || '2FA setup error' }); }
  };

  const enable2fa = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await api.post('/api/v1/enterprise/2fa/enable', { code: totpVerifyCode });
      setTfaSetup(null); setTotpVerifyCode(''); setTfaPassword('');
      setNewRecoveryCodes(res.recoveryCodes || []);
      setMsg({ type: 'ok', text: 'Two-Factor Authentication enabled! Save your recovery codes.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Invalid TOTP code' }); }
  };

  const disable2fa = async () => {
    try {
      await api.post('/api/v1/enterprise/2fa/disable', { currentPassword: tfaPassword, code: totpVerifyCode });
      setTfaPassword(''); setTotpVerifyCode(''); setNewRecoveryCodes(null);
      setMsg({ type: 'ok', text: '2FA disabled.' });
      await loadAll();
    } catch (e: any) { setMsg({ type: 'err', text: e?.message || 'Error disabling 2FA' }); }
  };

  return (
    <AppShell currentMenu="enterprise_admin">
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2"><Network className="w-6 h-6 text-purple-600" /> Enterprise Governance, Branches, Approvals & 2FA</h1>
          <p className="text-sm text-slate-500">Multi-branch consolidation, maker-checker rules, 2FA authenticator setup & DR verification</p>
        </div>

        {msg && <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>{msg.text}</div>}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-white p-4 rounded-xl border border-slate-200 space-y-3">
            <h2 className="font-semibold text-slate-800">Multi-Branch Hierarchy</h2>
            <form onSubmit={addBranch} className="grid grid-cols-3 gap-2">
              <input value={brCode} onChange={(e) => setBrCode(e.target.value)} placeholder="Code" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <input value={brName} onChange={(e) => setBrName(e.target.value)} placeholder="Branch Name" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" required />
              <button type="submit" className="bg-purple-600 text-white rounded-lg px-3 py-2 text-sm font-medium">Add Branch</button>
            </form>
            <div className="divide-y divide-slate-100">
              {branches.map((b) => (
                <div key={b.id} className="py-2 flex justify-between text-sm">
                  <span className="font-medium">{b.code} — {b.name}</span>
                  <span className="text-slate-600">Orders: {formatPaise(b.orderVolume || 0)}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="bg-white p-4 rounded-xl border border-slate-200 space-y-3">
            <h2 className="font-semibold text-slate-800 flex items-center gap-2"><KeyRound className="w-4 h-4 text-purple-600" /> Two-Factor Authentication (TOTP 2FA)</h2>
            <p className="text-sm text-slate-600">Status: <strong>{tfaStatus.totpEnabled ? 'ENABLED' : 'DISABLED'}</strong> • Recovery Codes Remaining: {tfaStatus.recoveryCodesRemaining}</p>
            {!tfaStatus.totpEnabled ? (
              <div className="flex flex-wrap gap-2">
                <input type="password" value={tfaPassword} onChange={(e) => setTfaPassword(e.target.value)} placeholder="Current Password" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm flex-1 min-w-[160px]" />
                <button onClick={start2faSetup} className="bg-slate-900 text-white px-4 py-2 rounded-lg text-sm font-medium">Configure 2FA Authenticator</button>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                <input type="password" value={tfaPassword} onChange={(e) => setTfaPassword(e.target.value)} placeholder="Current Password" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" />
                <input value={totpVerifyCode} onChange={(e) => setTotpVerifyCode(e.target.value)} placeholder="6-digit OTP / Recovery" className="border border-slate-300 rounded-lg px-2.5 py-2 text-sm" />
                <button onClick={disable2fa} className="bg-red-600 text-white px-4 py-2 rounded-lg text-sm font-medium">Disable 2FA</button>
              </div>
            )}
            {tfaSetup && (
              <form onSubmit={enable2fa} className="p-3 bg-slate-50 rounded-lg border border-slate-200 space-y-2 text-xs">
                <div>Secret Key: <code className="font-mono font-bold text-slate-900">{tfaSetup.secret}</code></div>
                <div className="flex gap-2">
                  <input value={totpVerifyCode} onChange={(e) => setTotpVerifyCode(e.target.value)} placeholder="6-digit OTP from Authenticator" className="border border-slate-300 rounded px-2.5 py-1.5 flex-1" required />
                  <button type="submit" className="bg-emerald-600 text-white px-3 py-1.5 rounded font-medium">Verify & Enable</button>
                </div>
              </form>
            )}
            {newRecoveryCodes && newRecoveryCodes.length > 0 && (
              <div className="p-3 bg-amber-50 rounded-lg border border-amber-200 text-xs space-y-1">
                <div className="font-semibold text-amber-900">Save Recovery Codes Now (Shown Once):</div>
                <code className="font-mono block text-amber-950">{newRecoveryCodes.join(', ')}</code>
              </div>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-white p-4 rounded-xl border border-slate-200 space-y-3">
            <h2 className="font-semibold text-slate-800 flex items-center gap-2"><ShieldCheck className="w-4 h-4 text-purple-600" /> Approval Threshold Rules</h2>
            <form onSubmit={addRule} className="grid grid-cols-4 gap-2">
              <select value={ruleModule} onChange={(e) => setRuleModule(e.target.value)} className="border border-slate-300 rounded-lg px-2 py-2 text-xs">
                <option value="purchase_order">Purchase Order</option>
                <option value="sales_order">Sales Order</option>
                <option value="expense_claim">Expense Claim</option>
              </select>
              <input type="number" value={ruleMinAmt} onChange={(e) => setRuleMinAmt(e.target.value)} placeholder="Min INR" className="border border-slate-300 rounded-lg px-2 py-2 text-xs" />
              <input type="number" value={ruleLevel} onChange={(e) => setRuleLevel(e.target.value)} placeholder="Level" className="border border-slate-300 rounded-lg px-2 py-2 text-xs" />
              <button type="submit" className="bg-purple-600 text-white rounded-lg px-2 py-2 text-xs font-medium">Add Rule</button>
            </form>
            {rules.map((r) => (
              <div key={r.id} className="text-xs py-1.5 border-b border-slate-100 flex justify-between">
                <span className="uppercase font-medium">{r.module} (Level {r.level})</span>
                <span>Threshold ≥ {formatPaise(r.minAmount)}</span>
              </div>
            ))}
          </div>

          <div className="bg-white p-4 rounded-xl border border-slate-200 space-y-3">
            <h2 className="font-semibold text-slate-800">Maker-Checker Approval Queue</h2>
            {requests.map((q) => (
              <div key={q.id} className="py-2 border-b border-slate-100 text-sm flex justify-between items-center">
                <div>
                  <span className="uppercase font-medium">{q.entityType}</span> • {formatPaise(q.amount)}
                  <div className="text-xs text-slate-500">By {q.requesterName} • Status: {q.status} (Lvl {q.currentLevel})</div>
                </div>
                {q.status === 'pending' && (
                  <div className="flex gap-1.5">
                    <button onClick={() => decideRequest(q.id, 'approved')} className="px-2 py-1 bg-emerald-600 text-white rounded text-xs flex items-center gap-1"><CheckCircle className="w-3 h-3" /> Approve</button>
                    <button onClick={() => decideRequest(q.id, 'rejected')} className="px-2 py-1 bg-red-600 text-white rounded text-xs flex items-center gap-1"><XCircle className="w-3 h-3" /> Reject</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        {drStatus && (
          <div className={`bg-white p-4 rounded-xl border text-sm space-y-1 ${drStatus.status === 'passed' ? 'border-emerald-200' : 'border-red-200'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-2 font-medium text-slate-800">
                <Activity className={`w-4 h-4 ${drStatus.status === 'passed' ? 'text-emerald-600' : 'text-red-600'}`} />
                DR & Ledger Integrity Verification: <strong>{drStatus.status?.toUpperCase()}</strong> ({drStatus.schemaVersion || 'unknown'})
              </span>
              <span className="text-slate-600">
                Rev {drStatus.revision} • {drStatus.durationMs}ms • DB: {drStatus.checks?.dbConnected ? 'OK' : 'DOWN'} • TB Balanced: {drStatus.checks?.trialBalanceBalanced ? 'YES' : 'NO'}
              </span>
            </div>
            {Array.isArray(drStatus.errors) && drStatus.errors.length > 0 && (
              <div className="text-xs text-red-700">{drStatus.errors.join(' | ')}</div>
            )}
          </div>
        )}
      </div>
    </AppShell>
  );
}
