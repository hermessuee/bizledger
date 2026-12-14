'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { generatePayslipPdf } from '@/lib/pdf';
import { formatPaise } from '@bizledger/shared';
import {
  UserCheck,
  Bell,
  FileText,
  CalendarDays,
  Wallet,
  Clock,
  CheckCircle2,
  Download,
} from 'lucide-react';

export default function EssPage() {
  const { business } = useAuth();
  const [tab, setTab] = useState<'overview' | 'payslips' | 'attendance' | 'requests'>('overview');
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Tax declaration form
  const [taxFy, setTaxFy] = useState('2026-27');
  const [taxRegime, setTaxRegime] = useState<'new' | 'old'>('new');
  const [sec80c, setSec80c] = useState('0');
  const [sec80d, setSec80d] = useState('0');
  const [hraRent, setHraRent] = useState('0');

  // Attendance / Leave request form
  const [attDate, setAttDate] = useState(new Date().toISOString().split('T')[0]);
  const [attType, setAttType] = useState<'regularization' | 'overtime' | 'comp_off'>('regularization');
  const [attReason, setAttReason] = useState('');
  const [leaveFrom, setLeaveFrom] = useState(new Date().toISOString().split('T')[0]);
  const [leaveTo, setLeaveTo] = useState(new Date().toISOString().split('T')[0]);
  const [leaveHalf, setLeaveHalf] = useState(false);
  const [leaveReason, setLeaveReason] = useState('');

  // General ESS Request (Reimbursement, Travel, Document, Profile Update, Bank Change)
  const [reqCat, setReqCat] = useState<'reimbursement' | 'travel' | 'document' | 'profile_update' | 'bank_change'>('reimbursement');
  const [reqTitle, setReqTitle] = useState('');
  const [reqAmount, setReqAmount] = useState('');
  const [reqDocType, setReqDocType] = useState('salary_certificate');
  const [profPhone, setProfPhone] = useState('');
  const [profAddress, setProfAddress] = useState('');
  const [bankName, setBankName] = useState('');
  const [bankIfsc, setBankIfsc] = useState('');
  const [bankAcc, setBankAcc] = useState('');

  const loadEss = async () => {
    setErr(null);
    try {
      const res = await api.get('/api/v1/hr/ess/me');
      setData(res);
      setProfPhone(res.employee?.phone || '');
      setProfAddress(res.employee?.address || '');
    } catch (e: any) {
      setErr(e?.message || 'ESS profile not linked to your user');
    }
  };

  useEffect(() => {
    setData(null);
    loadEss();
  }, [business?.id]);

  const submitTaxDecl = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api.post('/api/v1/hr/ess/tax-declarations', {
        financialYear: taxFy,
        regime: taxRegime,
        sec80c: Math.round(Number(sec80c || 0) * 100),
        sec80d: Math.round(Number(sec80d || 0) * 100),
        hraRentAnnual: Math.round(Number(hraRent || 0) * 100),
      });
      setMsg({ type: 'ok', text: `Tax declaration submitted for FY ${taxFy}.` });
      await loadEss();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Failed to submit tax declaration' });
    } finally {
      setBusy(false);
    }
  };

  const submitAttCorrection = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api.post('/api/v1/hr/ess/attendance-requests', {
        requestType: attType,
        attendanceDate: attDate,
        reason: attReason,
      });
      setAttReason('');
      setMsg({ type: 'ok', text: 'Attendance request submitted for manager approval.' });
      await loadEss();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Attendance request failed' });
    } finally {
      setBusy(false);
    }
  };

  const submitLeave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data?.employee?.id) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.post('/api/v1/hr/leave/requests', {
        employeeId: data.employee.id,
        fromDate: leaveFrom,
        toDate: leaveHalf ? leaveFrom : leaveTo,
        isHalfDay: leaveHalf,
        reason: leaveReason || 'ESS leave application',
      });
      setLeaveReason('');
      setMsg({ type: 'ok', text: 'Leave request submitted.' });
      await loadEss();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Leave submission failed' });
    } finally {
      setBusy(false);
    }
  };

  const submitEssRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const payload: any = {};
      if (reqCat === 'document') payload.docType = reqDocType;
      if (reqCat === 'profile_update') {
        payload.phone = profPhone;
        payload.address = profAddress;
      }
      if (reqCat === 'bank_change') {
        payload.bankName = bankName;
        payload.bankIfsc = bankIfsc.toUpperCase();
        payload.accountNumber = bankAcc;
      }
      await api.post('/api/v1/hr/ess/requests', {
        requestCategory: reqCat,
        title: reqTitle || reqCat.replace('_', ' ').toUpperCase(),
        amount: ['reimbursement', 'travel'].includes(reqCat) ? Math.round(Number(reqAmount || 0) * 100) : 0,
        payload,
      });
      setReqTitle('');
      setReqAmount('');
      setBankAcc('');
      setMsg({ type: 'ok', text: 'Request submitted cleanly for approval.' });
      await loadEss();
    } catch (e: any) {
      setMsg({ type: 'err', text: e?.message || 'Request failed' });
    } finally {
      setBusy(false);
    }
  };

  const markNotifRead = async (id: string) => {
    try {
      await api.post(`/api/v1/hr/ess/notifications/${id}/read`, {});
      await loadEss();
    } catch {
      // ignore
    }
  };

  const downloadSlip = (p: any) => {
    if (!data?.employee) return;
    generatePayslipPdf({
      business: { name: business?.name || 'Employer', address: business?.address || '', gstin: business?.gstin || '' },
      periodYm: p.periodYm,
      runDate: p.periodYm + '-28',
      employee: data.employee,
      payslip: p.slip,
    });
  };

  return (
    <AppShell currentMenu="hr_ess">
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
              <UserCheck className="w-6 h-6 text-indigo-600" /> Employee Self-Service (ESS)
            </h1>
            <p className="text-sm text-slate-500">Payslips, Tax Declarations, Attendance & Leave Calendar, Claims & Profile Requests</p>
          </div>
          {data && (
            <div className="flex flex-wrap gap-1.5">
              {[
                ['overview', `Overview (${data.unreadCount || 0})`],
                ['payslips', 'Payslips & Tax'],
                ['attendance', 'Attendance & Leave'],
                ['requests', 'Claims, Bank & Loans'],
              ].map(([k, label]) => (
                <button
                  key={k}
                  onClick={() => setTab(k as any)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium ${tab === k ? 'bg-indigo-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        {err && <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-800">{err}</div>}
        {msg && <div className={`p-3 rounded-lg text-sm border ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>{msg.text}</div>}

        {data && tab === 'overview' && (
          <div className="space-y-4">
            <div className="bg-white p-5 rounded-xl border border-slate-200 text-sm grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <div className="text-xs uppercase text-slate-500">Employee</div>
                <div className="font-bold text-slate-900 mt-0.5">{data.employee?.empCode} — {data.employee?.name}</div>
                <div className="text-xs text-slate-600 mt-1">{data.employee?.department || '-'} • {data.employee?.designation || '-'}</div>
              </div>
              <div>
                <div className="text-xs uppercase text-slate-500">Leave & Status</div>
                <div className="font-bold text-indigo-700 mt-0.5">{data.employee?.leaveBalance ?? 0} Days Available</div>
                <div className="text-xs text-slate-600 mt-1">Status: {data.employee?.employmentStatus || 'active'} • Regime: {String(data.employee?.taxRegime || 'new').toUpperCase()}</div>
              </div>
              <div>
                <div className="text-xs uppercase text-slate-500">Masked KYC / Bank</div>
                <div className="text-xs text-slate-700 mt-0.5">PAN: {data.employee?.panMasked || '-'} | UAN: {data.employee?.uan || '-'}</div>
                <div className="text-xs text-slate-600 mt-1">Bank: {data.employee?.bankAccountMasked || 'Unset'} ({data.employee?.bankVerifiedStatus || 'unverified'})</div>
              </div>
            </div>

            <div className="bg-white p-4 rounded-xl border border-slate-200 space-y-2">
              <h2 className="text-sm font-semibold flex items-center gap-1.5"><Bell className="w-4 h-4 text-amber-600" /> Approval & Rejection Notifications</h2>
              {(data.notifications || []).map((n: any) => (
                <div key={n.id} className={`py-2 px-3 rounded-lg border text-xs flex justify-between items-center ${n.isRead ? 'bg-slate-50 border-slate-200 text-slate-600' : 'bg-indigo-50 border-indigo-200 text-slate-900 font-medium'}`}>
                  <div>
                    <div>{n.title}</div>
                    <div className="text-[11px] opacity-80">{n.message}</div>
                  </div>
                  {!n.isRead && (
                    <button onClick={() => markNotifRead(n.id)} className="px-2 py-1 rounded bg-white border border-slate-300 text-[11px]">Mark Read</button>
                  )}
                </div>
              ))}
              {(data.notifications || []).length === 0 && <p className="text-xs text-slate-500">No notifications yet.</p>}
            </div>
          </div>
        )}

        {data && tab === 'payslips' && (
          <div className="space-y-4">
            <div className="bg-white p-4 rounded-xl border border-slate-200 text-sm">
              <h2 className="font-semibold mb-3 flex items-center gap-1.5"><FileText className="w-4 h-4 text-indigo-600" /> Posted Payslips</h2>
              {(data.payslips || []).map((p: any) => (
                <div key={p.runId} className="py-2 border-b border-slate-100 flex flex-wrap justify-between items-center gap-2">
                  <span><strong>{p.periodYm}</strong> • Payable Days: {p.slip?.payableDays ?? '-'}</span>
                  <div className="flex items-center gap-3">
                    <span>Gross: {formatPaise(p.slip?.gross || 0)} | Net: <strong>{formatPaise(p.slip?.net || 0)}</strong></span>
                    <button onClick={() => downloadSlip(p)} className="px-2.5 py-1 bg-slate-900 text-white rounded text-xs inline-flex items-center gap-1"><Download className="w-3 h-3" /> PDF</button>
                  </div>
                </div>
              ))}
              {(data.payslips || []).length === 0 && <p className="text-xs text-slate-500">No posted payslips yet.</p>}
            </div>

            <form onSubmit={submitTaxDecl} className="bg-white p-4 rounded-xl border border-slate-200 space-y-3 text-sm">
              <h2 className="font-semibold">Income Tax Declaration (FY {taxFy})</h2>
              <div className="grid grid-cols-1 sm:grid-cols-5 gap-2.5">
                <input value={taxFy} onChange={(e) => setTaxFy(e.target.value)} placeholder="2026-27" className="border border-slate-300 rounded px-2.5 py-1.5 text-xs" />
                <select value={taxRegime} onChange={(e) => setTaxRegime(e.target.value as any)} className="border border-slate-300 rounded px-2.5 py-1.5 text-xs">
                  <option value="new">New Regime (115BAC)</option>
                  <option value="old">Old Regime</option>
                </select>
                <input type="number" value={sec80c} onChange={(e) => setSec80c(e.target.value)} placeholder="80C (Rs)" className="border border-slate-300 rounded px-2.5 py-1.5 text-xs" />
                <input type="number" value={sec80d} onChange={(e) => setSec80d(e.target.value)} placeholder="80D (Rs)" className="border border-slate-300 rounded px-2.5 py-1.5 text-xs" />
                <input type="number" value={hraRent} onChange={(e) => setHraRent(e.target.value)} placeholder="Annual Rent (Rs)" className="border border-slate-300 rounded px-2.5 py-1.5 text-xs" />
              </div>
              <button type="submit" disabled={busy} className="px-3 py-1.5 bg-indigo-600 text-white rounded text-xs font-medium">Submit Declaration</button>
              <div className="pt-2 space-y-1">
                {(data.taxDeclarations || []).map((t: any) => (
                  <div key={t.id} className="text-xs text-slate-600">FY {t.financialYear} • {String(t.regime).toUpperCase()} • 80C: {formatPaise(t.sec80c)} • Status: <strong>{t.status}</strong></div>
                ))}
              </div>
            </form>
          </div>
        )}

        {data && tab === 'attendance' && (
          <div className="space-y-4">
            <form onSubmit={submitAttCorrection} className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-2.5 items-center text-xs">
              <span className="font-semibold flex items-center gap-1"><Clock className="w-3.5 h-3.5" /> Correction Request:</span>
              <select value={attType} onChange={(e) => setAttType(e.target.value as any)} className="border border-slate-300 rounded px-2 py-1.5">
                <option value="regularization">Regularization</option>
                <option value="overtime">Overtime</option>
                <option value="comp_off">Comp-Off</option>
              </select>
              <input type="date" value={attDate} onChange={(e) => setAttDate(e.target.value)} className="border border-slate-300 rounded px-2 py-1.5" required />
              <input value={attReason} onChange={(e) => setAttReason(e.target.value)} placeholder="Reason..." className="border border-slate-300 rounded px-2 py-1.5 flex-1" required />
              <button type="submit" disabled={busy} className="px-3 py-1.5 bg-emerald-600 text-white rounded font-medium">Submit</button>
            </form>

            <form onSubmit={submitLeave} className="bg-white p-4 rounded-xl border border-slate-200 flex flex-wrap gap-2.5 items-center text-xs">
              <span className="font-semibold flex items-center gap-1"><CalendarDays className="w-3.5 h-3.5" /> Apply Leave:</span>
              <input type="date" value={leaveFrom} onChange={(e) => setLeaveFrom(e.target.value)} className="border border-slate-300 rounded px-2 py-1.5" required />
              {!leaveHalf && <input type="date" value={leaveTo} onChange={(e) => setLeaveTo(e.target.value)} className="border border-slate-300 rounded px-2 py-1.5" required />}
              <label className="flex items-center gap-1"><input type="checkbox" checked={leaveHalf} onChange={(e) => setLeaveHalf(e.target.checked)} /> Half Day</label>
              <input value={leaveReason} onChange={(e) => setLeaveReason(e.target.value)} placeholder="Reason..." className="border border-slate-300 rounded px-2 py-1.5 flex-1" />
              <button type="submit" disabled={busy} className="px-3 py-1.5 bg-indigo-600 text-white rounded font-medium">Apply</button>
            </form>

            <div className="bg-white p-4 rounded-xl border border-slate-200 space-y-2 text-xs">
              <h3 className="font-semibold text-sm">Team Leave Calendar & Holidays</h3>
              {(data.leaveCalendar || []).slice(0, 10).map((lc: any) => (
                <div key={lc.id} className="py-1 border-b border-slate-100 flex justify-between">
                  <span>{lc.employeeName} ({lc.leaveTypeCode})</span>
                  <span>{lc.fromDate} → {lc.toDate} ({lc.days}d)</span>
                </div>
              ))}
              {(data.holidays || []).slice(0, 8).map((h: any) => (
                <div key={h.id} className="py-1 border-b border-slate-100 flex justify-between text-emerald-700">
                  <span>Holiday: {h.name}</span>
                  <span>{h.holidayDate}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {data && tab === 'requests' && (
          <div className="space-y-4">
            <form onSubmit={submitEssRequest} className="bg-white p-4 rounded-xl border border-slate-200 space-y-3 text-xs">
              <h2 className="text-sm font-semibold">Submit Claim / Document / Profile / Bank Change Request</h2>
              <p className="text-[11px] text-slate-500">Note: Salary, statutory, and approved bank records require HR/Finance maker-checker approval.</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <select value={reqCat} onChange={(e) => setReqCat(e.target.value as any)} className="border border-slate-300 rounded px-2.5 py-2">
                  <option value="reimbursement">Reimbursement Claim</option>
                  <option value="travel">Travel Expense Claim</option>
                  <option value="document">Document Request (Salary/Bonafide)</option>
                  <option value="profile_update">Profile Contact Update</option>
                  <option value="bank_change">Bank Detail Change (Maker-Checker)</option>
                </select>
                <input value={reqTitle} onChange={(e) => setReqTitle(e.target.value)} placeholder="Title / Summary" className="border border-slate-300 rounded px-2.5 py-2" />
                {['reimbursement', 'travel'].includes(reqCat) && (
                  <input type="number" value={reqAmount} onChange={(e) => setReqAmount(e.target.value)} placeholder="Amount (Rs)" className="border border-slate-300 rounded px-2.5 py-2" required />
                )}
                {reqCat === 'document' && (
                  <select value={reqDocType} onChange={(e) => setReqDocType(e.target.value)} className="border border-slate-300 rounded px-2.5 py-2">
                    <option value="salary_certificate">Salary Certificate</option>
                    <option value="address_proof">Address Proof Letter</option>
                    <option value="employment_letter">Employment Verification</option>
                  </select>
                )}
              </div>
              {reqCat === 'profile_update' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input value={profPhone} onChange={(e) => setProfPhone(e.target.value)} placeholder="New Phone" className="border border-slate-300 rounded px-2.5 py-2" />
                  <input value={profAddress} onChange={(e) => setProfAddress(e.target.value)} placeholder="New Address" className="border border-slate-300 rounded px-2.5 py-2" />
                </div>
              )}
              {reqCat === 'bank_change' && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <input value={bankName} onChange={(e) => setBankName(e.target.value)} placeholder="Bank Name" className="border border-slate-300 rounded px-2.5 py-2" required />
                  <input value={bankIfsc} onChange={(e) => setBankIfsc(e.target.value)} placeholder="IFSC (e.g. HDFC0001234)" className="border border-slate-300 rounded px-2.5 py-2 uppercase" required />
                  <input value={bankAcc} onChange={(e) => setBankAcc(e.target.value)} placeholder="Account Number" className="border border-slate-300 rounded px-2.5 py-2" required />
                </div>
              )}
              <button type="submit" disabled={busy} className="px-4 py-2 bg-indigo-600 text-white rounded font-medium inline-flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5" /> Submit Request</button>
            </form>

            <div className="bg-white p-4 rounded-xl border border-slate-200 space-y-2 text-xs">
              <h3 className="text-sm font-semibold">My Request Tracker</h3>
              {(data.essRequests || []).map((r: any) => (
                <div key={r.id} className="py-1.5 border-b border-slate-100 flex justify-between">
                  <span><strong>{r.requestCategory}</strong> • {r.title} ({r.requestDate})</span>
                  <span>{r.amount > 0 ? `${formatPaise(r.amount)} • ` : ''}<strong>{r.status}</strong></span>
                </div>
              ))}
              {(data.essRequests || []).length === 0 && <p className="text-slate-500">No requests submitted.</p>}
            </div>

            <div className="bg-white p-4 rounded-xl border border-slate-200 space-y-2 text-xs">
              <h3 className="text-sm font-semibold flex items-center gap-1"><Wallet className="w-4 h-4 text-emerald-600" /> My Loans & Advances</h3>
              {(data.loans || []).map((ln: any) => (
                <div key={ln.id} className="py-1.5 border-b border-slate-100 flex justify-between">
                  <span>{ln.loanType.toUpperCase()} ({ln.disburseDate}) • EMI: {formatPaise(ln.emiAmount)}</span>
                  <span>Balance: <strong>{formatPaise(ln.remainingBalance)}</strong> / {formatPaise(ln.principalAmount)} ({ln.status})</span>
                </div>
              ))}
              {(data.loans || []).length === 0 && <p className="text-slate-500">No active loans or advances.</p>}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
